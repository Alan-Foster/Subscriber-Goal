import {
  ignoreCronFailure,
  type CronActionOutcome,
  type CronFailureReporter,
} from "../utils/cronRun";
import { dueJobsOutcome } from "./dueJobsOutcome";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  processDueAutoCreateNextGoals,
  type AutoCreateNextGoalSummary,
} from "../core/autoCreateNextGoal";
import type { CommunityGoalMutationLease } from "../core/communityGoalMutation";
import { autoCreateNextGoalQueueKey } from "../data/subGoalData";
import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import { dueJobsKey, isDueJobRecord, updateJobRecord } from "./queue";
import { createJobCodec, jobRecordFields, timeField } from "./record";
import {
  defineDueJob,
  dispatchDueJobs,
  jobRunnerLockTtlMs,
  type RunResult,
} from "./runner";

const automaticGoalJob = {
  id: "automatic_goal_retry",
  stateKey: "automatic_goal_retry_job_v1_state",
  version: "1",
  codec: createJobCodec({ ...jobRecordFields, sourceDueAt: timeField }),
};

async function nextAutomaticGoalDeadline(redis: RedisClient) {
  const [head] = await redis.zRange(autoCreateNextGoalQueueKey, 0, 0);
  return head?.score;
}

async function indexAutomaticGoalJob(redis: RedisClient): Promise<void> {
  const sourceDueAt = await nextAutomaticGoalDeadline(redis);
  const indexedAt = await redis.zScore(dueJobsKey, automaticGoalJob.id);
  if (sourceDueAt === indexedAt) return;

  const previous = await updateJobRecord(redis, automaticGoalJob, (record) => {
    if (sourceDueAt !== undefined && record.sourceDueAt === sourceDueAt) {
      if (indexedAt != null) return;
      if (isDueJobRecord(record, automaticGoalJob.version, Infinity)) {
        // Restore the derived index with the saved backoff and attempt count.
        return {};
      }
    }
    if (record.status === "processing") return;
    if (sourceDueAt === undefined) return null;
    return {
      version: automaticGoalJob.version,
      status: "pending",
      nextRunAt: sourceDueAt,
      sourceDueAt,
      attempts: 0,
    };
  });
  if (
    indexedAt == null &&
    previous &&
    previous.sourceDueAt === sourceDueAt &&
    isDueJobRecord(previous, automaticGoalJob.version, Infinity)
  ) {
    logDiagnostic("info", "auto_goal_worker_index_restored", {
      workflow: "auto_create_next_goal",
      nextRunAt: previous.nextRunAt ?? undefined,
      attempts: previous.attempts,
    });
  }
}

type SuccessorQueueOptions = {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  nowMs?: number;
  mutationLease?: CommunityGoalMutationLease;
  deadlineMs?: number;
};

export async function runAutoGoalSuccessorQueue(
  options: SuccessorQueueOptions,
): Promise<AutoCreateNextGoalSummary | undefined> {
  return (await runSuccessorQueue(options)).summary;
}

async function runSuccessorQueue({
  reddit,
  redis,
  appSettings,
  nowMs,
  mutationLease,
  deadlineMs,
}: SuccessorQueueOptions): Promise<{
  summary: AutoCreateNextGoalSummary | undefined;
  results: Map<string, RunResult>;
}> {
  const invokedAt = Date.now();
  const now =
    nowMs === undefined
      ? Date.now
      : () => nowMs + Math.max(0, Date.now() - invokedAt);
  let summary: AutoCreateNextGoalSummary | undefined;
  const worker = defineDueJob({
    storage: automaticGoalJob,
    lockKey: "automatic_goal_retry_job_v1_lock",
    lockTtlMs: jobRunnerLockTtlMs,
    backoff: { baseMs: 60_000, maxMs: 60_000 },
    index: indexAutomaticGoalJob,
    handle: async (_record, startedAt, canStart) => {
      // Retries and first attempts share the same ordered source queue.
      summary = await processDueAutoCreateNextGoals({
        reddit,
        redis,
        appSettings,
        nowMs: nowMs ?? startedAt,
        ...(mutationLease ? { mutationLease } : {}),
        canStart,
      });
      const nextRunAt = await nextAutomaticGoalDeadline(redis);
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
  const results = await dispatchDueJobs(redis, [worker], {
    now,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  return { summary, results };
}

export async function dispatchAutomaticGoalRetryJob(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<CronActionOutcome> {
  try {
    const { summary, results } = await runSuccessorQueue({
      reddit,
      redis,
      appSettings,
      deadlineMs,
    });
    const jobOutcome = dueJobsOutcome(results, fail);
    if (!summary || summary.due === 0) return jobOutcome;
    const fields = Object.entries(summary)
      .map(([name, count]) => `${name}=${count}`)
      .join(" ");
    console.info(`[autoCreateNextGoal] scheduler summary: ${fields}`);
    // Sweep 06A: a successor attempt that failed this run counts toward the
    // action's repeat count. Its own retry state is unchanged.
    if (summary.failed > 0) fail("auto_create_next_goal:failed");
    return {
      status: "acted",
      detail: Object.entries(summary)
        .filter(([name, count]) => name === "due" || count > 0)
        .map(([name, count]) => `${name}=${count}`)
        .join(","),
    };
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "auto_create_next_goal" },
      error,
    );
    fail("auto_create_next_goal");
    return { status: "idle" };
  }
}
