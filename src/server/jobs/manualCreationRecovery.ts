import { logDiagnostic } from "../../shared/diagnostics";
import {
  createSubscriberGoal,
  SubscriberGoalCreationInProgressError,
  SubscriberGoalCreationOutcomeUnknownError,
  subscriberGoalCreationOperationRetentionSeconds,
} from "../core/createSubscriberGoal";
import {
  submissionReconciliationDelayMs,
  type CreateSubscriberGoalOptions,
} from "../core/subscriberGoalCreationModel";
import { deleteCreateGoalDraft } from "../data/createGoalDraft";
import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";
import { parseStoredJson } from "../utils/runtimeValidation";
import { getJobRetry } from "./backoff";
import { dueJobsKey, updateJobRecord } from "./queue";
import { createJobCodec, jobRecordFields } from "./record";
import { defineDueJob, jobRunnerLockTtlMs } from "./runner";

export const manualGoalCreationRecoveryDueKey =
  "manual_goal_creation_recovery_due_v1";
const manualGoalCreationRecoveryPayloadPrefix =
  "manual_goal_creation_recovery_v1:";
const creationOperationKeyPrefix = "subscriber_goal_creation_v1:";

const manualCreationRecoveryJob = {
  id: "manual_goal_creation_recovery",
  stateKey: "manual_goal_creation_recovery_job_v1_state",
  version: "manual_goal_creation_recovery_job_v1",
  codec: createJobCodec(jobRecordFields),
};

const transientErrorRetryPolicy = {
  baseMs: 60_000,
  maxMs: 30 * 60_000,
  maxAttempts: 6,
};

const recoverableStatuses = new Set([
  "submitting",
  "submission_unknown",
  "post_submitted",
]);
const finishedStatuses = new Set(["complete", "superseded", "retired"]);

export type RecoverableManualCreationOptions = Omit<
  CreateSubscriberGoalOptions,
  | "mutationLease"
  | "requestDeadlineMs"
  | "reconciliationNowMs"
  | "canStartSubmissionReconciliation"
>;

export type ManualCreationRecoveryPayload = {
  operationId: string;
  userId: string;
  creationAttemptId: string;
  options: RecoverableManualCreationOptions;
  errorAttempts?: number;
};

export function manualGoalCreationRecoveryPayloadKey(
  operationId: string,
): string {
  return `${manualGoalCreationRecoveryPayloadPrefix}${operationId}`;
}

function isRecoveryPayload(
  value: unknown,
): value is ManualCreationRecoveryPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ManualCreationRecoveryPayload>;
  return (
    typeof candidate.operationId === "string" &&
    typeof candidate.userId === "string" &&
    typeof candidate.creationAttemptId === "string" &&
    Boolean(candidate.options) &&
    typeof candidate.options === "object"
  );
}

function parseRecoveryPayload(
  raw: string | undefined,
  operationId: string,
): ManualCreationRecoveryPayload | undefined {
  if (!raw) return undefined;
  return parseStoredJson(raw, isRecoveryPayload, {
    workflow: "manual_goal_creation_recovery",
    phase: "payload_decode",
    operationId,
  });
}

export async function enqueueManualCreationRecovery(
  redis: RedisClient,
  payload: ManualCreationRecoveryPayload,
  nextAtMs: number,
  nowMs = Date.now(),
  options: { preserveExisting?: boolean } = {},
): Promise<void> {
  try {
    if (options.preserveExisting) {
      const existingPayload = await redis.get(
        manualGoalCreationRecoveryPayloadKey(payload.operationId),
      );
      if (existingPayload !== undefined) return;
    }
    await redis.set(
      manualGoalCreationRecoveryPayloadKey(payload.operationId),
      JSON.stringify(payload),
      {
        expiration: new Date(
          nowMs + subscriberGoalCreationOperationRetentionSeconds * 1000,
        ),
      },
    );
    await redis.zAdd(manualGoalCreationRecoveryDueKey, {
      member: payload.operationId,
      score: nextAtMs,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "manual_creation_recovery_enqueue_failed",
      {
        workflow: "manual_goal_creation_recovery",
        phase: "enqueue",
        operationId: payload.operationId,
      },
      error,
    );
  }
}

export async function clearManualCreationRecovery(
  redis: RedisClient,
  operationId: string,
): Promise<void> {
  try {
    await redis.zRem(manualGoalCreationRecoveryDueKey, [operationId]);
    await redis.del(manualGoalCreationRecoveryPayloadKey(operationId));
  } catch (error) {
    logDiagnostic(
      "warn",
      "manual_creation_recovery_cleanup_failed",
      {
        workflow: "manual_goal_creation_recovery",
        phase: "cleanup",
        operationId,
      },
      error,
    );
  }
}

export async function clearManualCreationRecoveryIfNotSubmitted(
  redis: RedisClient,
  operationId: string,
): Promise<void> {
  try {
    const status = await redis.hGet(
      `${creationOperationKeyPrefix}${operationId}`,
      "status",
    );
    if (recoverableStatuses.has(status ?? "")) return;
    await clearManualCreationRecovery(redis, operationId);
  } catch (error) {
    logDiagnostic(
      "warn",
      "manual_creation_recovery_cleanup_failed",
      {
        workflow: "manual_goal_creation_recovery",
        phase: "cleanup_check",
        operationId,
      },
      error,
    );
  }
}

async function getFirstRecoveryDeadline(
  redis: RedisClient,
): Promise<number | undefined> {
  const [first] = await redis.zRange(manualGoalCreationRecoveryDueKey, 0, 0);
  return first?.score;
}

async function indexManualCreationRecoveryJob(
  redis: RedisClient,
): Promise<void> {
  const nextRunAt = await getFirstRecoveryDeadline(redis);
  const indexedAt = await redis.zScore(
    dueJobsKey,
    manualCreationRecoveryJob.id,
  );
  if ((indexedAt ?? undefined) === nextRunAt) return;
  await updateJobRecord(redis, manualCreationRecoveryJob, (current) => {
    if (current.status === "processing") return;
    if (nextRunAt === undefined) return null;
    return {
      version: manualCreationRecoveryJob.version,
      status: "pending",
      nextRunAt,
    };
  });
}

async function processOneRecovery(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  operationId: string,
  nowMs: number,
  deadlineMs: number,
  fail: CronFailureReporter,
): Promise<void> {
  const rawPayload = await redis.get(
    manualGoalCreationRecoveryPayloadKey(operationId),
  );
  const payload = parseRecoveryPayload(rawPayload, operationId);
  if (!payload) {
    logDiagnostic("warn", "manual_creation_recovery_payload_unreadable", {
      workflow: "manual_goal_creation_recovery",
      phase: "load",
      operationId,
    });
    await clearManualCreationRecovery(redis, operationId);
    return;
  }
  const operationKey = `${creationOperationKeyPrefix}${operationId}`;
  const rawStatus = await redis.hGet(operationKey, "status");
  const status = rawStatus ?? "";
  if (finishedStatuses.has(status)) {
    logDiagnostic("info", "manual_creation_recovery_already_finished", {
      workflow: "manual_goal_creation_recovery",
      phase: "preflight",
      operationId,
      operationStatus: status,
    });
    await clearManualCreationRecovery(redis, operationId);
    return;
  }
  if (!recoverableStatuses.has(status)) {
    // Background recovery never initiates a new Reddit submission.
    logDiagnostic("info", "manual_creation_recovery_skipped", {
      workflow: "manual_goal_creation_recovery",
      phase: "preflight",
      operationId,
      operationStatus: status || "missing",
      reason: "not_submitted",
    });
    await clearManualCreationRecovery(redis, operationId);
    return;
  }
  const reconciliationStatus = await redis.hGet(
    operationKey,
    "reconciliationStatus",
  );
  if (reconciliationStatus === "exhausted") {
    const reconciliationAttempts = await redis.hGet(
      operationKey,
      "reconciliationAttempts",
    );
    logDiagnostic("warn", "manual_creation_recovery_exhausted", {
      workflow: "manual_goal_creation_recovery",
      phase: "preflight",
      operationId,
      attempts: Number(reconciliationAttempts) || 0,
    });
    await clearManualCreationRecovery(redis, operationId);
    return;
  }
  await attemptManualCreationRecovery(
    reddit,
    redis,
    appSettings,
    payload,
    nowMs,
    deadlineMs,
    fail,
  );
}

async function attemptManualCreationRecovery(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  payload: ManualCreationRecoveryPayload,
  nowMs: number,
  deadlineMs: number,
  fail: CronFailureReporter,
): Promise<void> {
  try {
    const result = await createSubscriberGoal({
      reddit,
      redis,
      appSettings,
      options: {
        ...payload.options,
        operationId: payload.operationId,
        backgroundRecovery: true,
        reconciliationNowMs: nowMs,
        requestDeadlineMs: deadlineMs,
      },
    });
    await clearManualCreationRecovery(redis, payload.operationId);
    await safelyRemoveRecoveredDraft(redis, payload);
    logDiagnostic("info", "manual_creation_recovery_completed", {
      workflow: "manual_goal_creation_recovery",
      phase: "complete",
      operationId: payload.operationId,
      outcome: result.outcome,
      postId: result.post.id,
    });
  } catch (error) {
    // diagnostic-allow-silent: handleRecoveryError logs every outcome (exhausted, deferred, or failed).
    await handleRecoveryError(redis, payload, error, nowMs, fail);
  }
}

async function safelyRemoveRecoveredDraft(
  redis: RedisClient,
  payload: ManualCreationRecoveryPayload,
): Promise<void> {
  try {
    await deleteCreateGoalDraft(
      redis,
      payload.userId,
      payload.creationAttemptId,
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "manual_creation_recovery_draft_cleanup_failed",
      {
        workflow: "manual_goal_creation_recovery",
        phase: "cleanup",
        operationId: payload.operationId,
      },
      error,
    );
  }
}

async function handleRecoveryError(
  redis: RedisClient,
  payload: ManualCreationRecoveryPayload,
  error: unknown,
  nowMs: number,
  fail: CronFailureReporter,
): Promise<void> {
  if (error instanceof SubscriberGoalCreationOutcomeUnknownError) {
    if (error.reconciliationStatus === "exhausted") {
      logDiagnostic("warn", "manual_creation_recovery_exhausted", {
        workflow: "manual_goal_creation_recovery",
        phase: "reconcile",
        operationId: payload.operationId,
        attempts: error.reconciliationAttempts,
      });
      await clearManualCreationRecovery(redis, payload.operationId);
      return;
    }
    const rawNextAt = error.reconciliationNextAt;
    const nextAt =
      rawNextAt !== undefined && Number.isFinite(rawNextAt) && rawNextAt > nowMs
        ? rawNextAt
        : nowMs + submissionReconciliationDelayMs[0];
    await redis.zAdd(manualGoalCreationRecoveryDueKey, {
      member: payload.operationId,
      score: nextAt,
    });
    logDiagnostic("info", "manual_creation_recovery_deferred", {
      workflow: "manual_goal_creation_recovery",
      phase: "reconcile",
      operationId: payload.operationId,
      reason: "reconciliation_pending",
      attempts: error.reconciliationAttempts,
      nextAt: new Date(nextAt).toISOString(),
    });
    return;
  }
  if (error instanceof SubscriberGoalCreationInProgressError) {
    const nextAt = nowMs + transientErrorRetryPolicy.baseMs;
    await redis.zAdd(manualGoalCreationRecoveryDueKey, {
      member: payload.operationId,
      score: nextAt,
    });
    logDiagnostic("info", "manual_creation_recovery_deferred", {
      workflow: "manual_goal_creation_recovery",
      phase: "reconcile",
      operationId: payload.operationId,
      reason: "lock_busy",
      nextAt: new Date(nextAt).toISOString(),
    });
    return;
  }
  const errorAttempts = (payload.errorAttempts ?? 0) + 1;
  const retry = getJobRetry(transientErrorRetryPolicy, errorAttempts);
  if (retry.exhausted) {
    logDiagnostic(
      "error",
      "manual_creation_recovery_failed",
      {
        workflow: "manual_goal_creation_recovery",
        phase: "reconcile",
        operationId: payload.operationId,
        errorAttempts,
        exhausted: true,
      },
      error,
    );
    fail("manual_goal_creation_recovery");
    await clearManualCreationRecovery(redis, payload.operationId);
    return;
  }
  const nextAt = nowMs + retry.delayMs;
  await enqueueManualCreationRecovery(
    redis,
    { ...payload, errorAttempts },
    nextAt,
    nowMs,
  );
  logDiagnostic(
    "warn",
    "manual_creation_recovery_deferred",
    {
      workflow: "manual_goal_creation_recovery",
      phase: "reconcile",
      operationId: payload.operationId,
      reason: "transient_error",
      errorAttempts,
      nextAt: new Date(nextAt).toISOString(),
    },
    error,
  );
}

async function processManualCreationRecoveryBatch(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  nowMs: number,
  deadlineMs: number,
  limit: number,
  canStart: () => boolean,
  fail: CronFailureReporter,
): Promise<void> {
  const entries = await redis.zRange(
    manualGoalCreationRecoveryDueKey,
    0,
    Math.max(0, limit - 1),
  );
  for (const entry of entries) {
    if (entry.score > nowMs) break;
    if (!canStart()) {
      logDiagnostic("info", "job_runner_budget_deferred", {
        workflow: "job_runner",
        jobId: manualCreationRecoveryJob.id,
      });
      return;
    }
    try {
      await processOneRecovery(
        reddit,
        redis,
        appSettings,
        entry.member,
        nowMs,
        deadlineMs,
        fail,
      );
    } catch (error) {
      logDiagnostic(
        "error",
        "manual_creation_recovery_failed",
        {
          workflow: "manual_goal_creation_recovery",
          phase: "batch",
          operationId: entry.member,
        },
        error,
      );
      fail("manual_goal_creation_recovery");
    }
  }
}

export function createManualCreationRecoveryJob(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  deadlineMs: number,
  limit = 5,
  fail: CronFailureReporter = ignoreCronFailure,
) {
  return defineDueJob({
    storage: manualCreationRecoveryJob,
    lockKey: "manual_goal_creation_recovery_job_v1_lock",
    lockTtlMs: jobRunnerLockTtlMs,
    backoff: { baseMs: 60_000, maxMs: 60_000 },
    index: indexManualCreationRecoveryJob,
    handle: async (_record, startedAt, canStart) => {
      await processManualCreationRecoveryBatch(
        reddit,
        redis,
        appSettings,
        startedAt,
        deadlineMs,
        limit,
        canStart,
        fail,
      );
      const nextRunAt = await getFirstRecoveryDeadline(redis);
      return nextRunAt === undefined
        ? { status: "remove" }
        : { status: "complete", fields: { recurring: true, nextRunAt } };
    },
  });
}
