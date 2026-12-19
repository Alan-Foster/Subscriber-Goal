import {
  ignoreCronFailure,
  type CronActionOutcome,
  type CronFailureReporter,
} from "../utils/cronRun";
import { dueJobsOutcome } from "./dueJobsOutcome";
import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import { processDueOnboarding } from "../core/onboarding";
import { parseOnboardingState } from "../core/onboardingGoalState";
import { AUTOMATIC_ONBOARDING_ENABLED } from "../core/onboardingSubscriberGoal";
import {
  hasEmbeddedOnboardingWarning,
  hasOnboardingGoalFields,
  onboardingSubscriberGoalStateKey,
  readOnboardingWarningFields,
} from "../core/onboardingState";
import { parseOnboardingReminderState } from "../core/onboardingWarning";
import type { RedisClient } from "../types";
import { dueJobsKey, updateJobRecord } from "./queue";
import { createJobCodec, jobRecordFields, timeField } from "./record";
import { defineDueJob, dispatchDueJobs, jobRunnerLockTtlMs } from "./runner";

const onboardingJob = {
  id: "onboarding",
  stateKey: "onboarding_job_v1_state",
  version: "1",
  codec: createJobCodec({ ...jobRecordFields, sourceDueAt: timeField }),
};

async function nextOnboardingDeadline(
  redis: RedisClient,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<number | undefined> {
  const workflow = await redis.hGetAll(onboardingSubscriberGoalStateKey);
  const warningFields = await readOnboardingWarningFields(redis, workflow);
  if (
    !hasEmbeddedOnboardingWarning(workflow) &&
    Object.keys(warningFields).length
  )
    return 0;

  const warning = parseOnboardingReminderState(warningFields);
  const goal = parseOnboardingState(workflow);
  if (warning?.status === "dispatching") return 0;
  if (!goal) {
    // #224: preserve malformed non-empty goal state without busy-polling.
    if (hasOnboardingGoalFields(workflow)) {
      logDiagnosticOnce(
        "onboarding_state:deadline_index",
        "error",
        "stored_state_conflict",
        {
          workflow: "onboarding_subscriber_goal",
          phase: "deadline_index",
          stateStatus: workflow.status ?? "missing",
          stateVersion: workflow.version ?? "missing",
          record: "R-W5-02",
        },
      );
      fail("onboarding_subscriber_goal:state_unparseable");
      return undefined;
    }
    return AUTOMATIC_ONBOARDING_ENABLED ? 0 : undefined;
  }
  if (goal.status === "complete") return;
  if ((goal.pausedAt !== undefined) === AUTOMATIC_ONBOARDING_ENABLED) return 0;
  if (goal.status !== "awaiting_warning") {
    return AUTOMATIC_ONBOARDING_ENABLED ? goal.nextRunAt : undefined;
  }
  if (warning?.status === "complete") return 0;
  if (!warning) {
    if (Object.keys(warningFields).length > 0) {
      logDiagnosticOnce(
        "onboarding_reminder_state:deadline_index",
        "error",
        "stored_state_conflict",
        {
          workflow: "onboarding_reminder",
          phase: "deadline_index",
          stateStatus: warningFields.status ?? "missing",
          stateVersion: warningFields.version ?? "missing",
          record: "R-W5-02",
        },
      );
      fail("onboarding_reminder:state_unparseable");
      return undefined;
    }
    return AUTOMATIC_ONBOARDING_ENABLED ? 0 : undefined;
  }
  if ((warning.pausedAt !== undefined) === AUTOMATIC_ONBOARDING_ENABLED)
    return 0;
  return AUTOMATIC_ONBOARDING_ENABLED ? warning.nextRunAt : undefined;
}

async function indexOnboardingJob(
  redis: RedisClient,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<void> {
  // The workflow hash remains authoritative for lifecycle writers and replay.
  const sourceDueAt = await nextOnboardingDeadline(redis, fail);
  const indexedAt = await redis.zScore(dueJobsKey, onboardingJob.id);
  if (indexedAt === sourceDueAt) return;
  await updateJobRecord(redis, onboardingJob, (record) => {
    if (record.status === "processing") return;
    if (sourceDueAt === undefined) return null;
    if (record.sourceDueAt === sourceDueAt && indexedAt != null) return;
    return {
      version: onboardingJob.version,
      status: "pending",
      nextRunAt: sourceDueAt,
      sourceDueAt,
      attempts: 0,
    };
  });
}

export async function dispatchOnboardingJob(
  options: Pick<
    Parameters<typeof processDueOnboarding>[0],
    "reddit" | "redis" | "appSettings" | "permissionWorkAllowed"
  > & { deadlineMs?: number; fail?: CronFailureReporter },
): Promise<CronActionOutcome> {
  const { redis, deadlineMs } = options;
  const fail = options.fail ?? ignoreCronFailure;
  const worker = defineDueJob({
    storage: onboardingJob,
    lockKey: "onboarding_job_v1_lock",
    lockTtlMs: jobRunnerLockTtlMs,
    backoff: { baseMs: 60_000, maxMs: 60_000 },
    index: (targetRedis) => indexOnboardingJob(targetRedis, fail),
    handle: async (_record, nowMs, canStart) => {
      await processDueOnboarding({ ...options, nowMs, canStart, fail });
      const nextRunAt = await nextOnboardingDeadline(redis);
      return nextRunAt === undefined
        ? { status: "remove" }
        : {
            status: "complete",
            fields: {
              recurring: true,
              nextRunAt,
              sourceDueAt: nextRunAt,
              attempts: 0,
            },
          };
    },
  });
  try {
    // R-S9-08 (sweep 06A): the runner's result reaches the run summary.
    let indexFailed = false;
    const results = await dispatchDueJobs(redis, [worker], {
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      onIndexFailure: (jobId) => {
        indexFailed = true;
        fail(`${jobId}:index`);
      },
    });
    const outcome = dueJobsOutcome(results, fail);
    return indexFailed && outcome.status === "idle"
      ? { status: "skipped", reason: "index_failed" }
      : outcome;
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "onboarding" },
      error,
    );
    fail("onboarding");
    return { status: "idle" };
  }
}
