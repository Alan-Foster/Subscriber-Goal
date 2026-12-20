import { logDiagnostic } from "../../shared/diagnostics";
import {
  createSubscriberGoal,
  SubscriberGoalCreationInProgressError,
  SubscriberGoalCreationOutcomeUnknownError,
  subscriberGoalCreationOperationRetentionSeconds,
} from "../core/createSubscriberGoal";
import { operationScopeMatches } from "../core/createSubscriberGoalRecovery";
import {
  goalCreationFinishReserveMs,
  submissionReconciliationDelayMs,
  type CreateSubscriberGoalOptions,
} from "../core/subscriberGoalCreationModel";
import { deleteCreateGoalDraft } from "../data/createGoalDraft";
import type { ServerAppSettings } from "../settings";
import { isLinkId, type RedditClient, type RedisClient } from "../types";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";
import {
  PostTemporarilyUnavailableError,
  temporarilyRemovedPostRecheckDelayMs,
} from "../utils/postStatus";
import { parseStoredJson } from "../utils/runtimeValidation";
import { getJobRetry } from "./backoff";
import { dueJobsKey, updateJobRecord } from "./queue";
import { createJobCodec, jobRecordFields } from "./record";
import { defineDueJob, jobRunnerLockTtlMs } from "./runner";

export const manualGoalCreationRecoveryDueKey =
  "manual_goal_creation_recovery_due_v1";
export const manualGoalCreationPendingByUserPrefix =
  "manual_goal_creation_pending_by_user_v1:";
const manualGoalCreationRecoveryPayloadPrefix =
  "manual_goal_creation_recovery_v1:";
const creationOperationKeyPrefix = "subscriber_goal_creation_v1:";
const maxPendingManualCreationsPerUserLookup = 10;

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
const maxDeferralAttempts = 20;

const recoverableStatuses = new Set([
  "submitting",
  "submission_unknown",
  "post_submitted",
]);
const postSubmitStatuses = new Set(["claimed", "registered"]);
const finishedStatuses = new Set(["complete", "superseded", "retired"]);

function isRecoverableOperation(
  status: string,
  postId: string | undefined,
): boolean {
  if (recoverableStatuses.has(status)) return true;
  return postSubmitStatuses.has(status) && Boolean(postId && isLinkId(postId));
}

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
  deferralCount?: number;
  firstDeferredAtMs?: number;
  pausedCount?: number;
  firstPausedAtMs?: number;
};

export function manualGoalCreationRecoveryPayloadKey(
  operationId: string,
): string {
  return `${manualGoalCreationRecoveryPayloadPrefix}${operationId}`;
}

export function manualGoalCreationPendingByUserKey(userId: string): string {
  return `${manualGoalCreationPendingByUserPrefix}${userId}`;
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
    const userIndexKey = manualGoalCreationPendingByUserKey(payload.userId);
    await redis.zAdd(userIndexKey, {
      member: payload.operationId,
      score: nowMs,
    });
    await redis.expire(
      userIndexKey,
      subscriberGoalCreationOperationRetentionSeconds,
    );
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
  userId?: string,
): Promise<void> {
  try {
    const ownerUserId =
      userId ?? (await resolveRecoveryOwnerUserId(redis, operationId));
    await redis.zRem(manualGoalCreationRecoveryDueKey, [operationId]);
    await redis.del(manualGoalCreationRecoveryPayloadKey(operationId));
    if (ownerUserId) {
      await redis.zRem(manualGoalCreationPendingByUserKey(ownerUserId), [
        operationId,
      ]);
    }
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
    const operationKey = `${creationOperationKeyPrefix}${operationId}`;
    const rawStatus = await redis.hGet(operationKey, "status");
    const status = rawStatus ?? "";
    const postId = postSubmitStatuses.has(status)
      ? await redis.hGet(operationKey, "postId")
      : undefined;
    if (isRecoverableOperation(status, postId)) return;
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
  const postId = postSubmitStatuses.has(status)
    ? await redis.hGet(operationKey, "postId")
    : undefined;
  if (!isRecoverableOperation(status, postId)) {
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
  const needsMarkerScan =
    status === "submitting" || status === "submission_unknown";
  if (needsMarkerScan) {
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
    if (nowMs >= deadlineMs - goalCreationFinishReserveMs) {
      await recordCappedDeferral(
        redis,
        payload,
        "budget_deferred",
        nowMs,
        fail,
      );
      return;
    }
  }
  const rawPriorAttempts = await redis.hGet(
    operationKey,
    "reconciliationAttempts",
  );
  const priorAttempts = Math.max(0, Number(rawPriorAttempts) || 0);
  await attemptManualCreationRecovery(
    reddit,
    redis,
    appSettings,
    payload,
    priorAttempts,
    nowMs,
    deadlineMs,
    fail,
  );
}

async function recordCappedDeferral(
  redis: RedisClient,
  payload: ManualCreationRecoveryPayload,
  reason: "budget_deferred" | "lock_busy",
  nowMs: number,
  fail: CronFailureReporter,
): Promise<void> {
  const repeatCount = (payload.deferralCount ?? 0) + 1;
  const firstDeferredAtMs = payload.firstDeferredAtMs ?? nowMs;
  const firstSeenAt = new Date(firstDeferredAtMs).toISOString();
  if (repeatCount >= maxDeferralAttempts) {
    logDiagnostic("warn", "manual_creation_recovery_exhausted", {
      workflow: "manual_goal_creation_recovery",
      phase: "reconcile",
      operationId: payload.operationId,
      reason: `${reason}_exhausted`,
      repeatCount,
      firstSeenAt,
    });
    fail("manual_goal_creation_recovery");
    await clearManualCreationRecovery(redis, payload.operationId);
    return;
  }
  const nextAt = nowMs + transientErrorRetryPolicy.baseMs;
  await enqueueManualCreationRecovery(
    redis,
    { ...payload, deferralCount: repeatCount, firstDeferredAtMs },
    nextAt,
    nowMs,
  );
  logDiagnostic("info", "manual_creation_recovery_deferred", {
    workflow: "manual_goal_creation_recovery",
    phase: "reconcile",
    operationId: payload.operationId,
    reason,
    repeatCount,
    firstSeenAt,
    nextAt: new Date(nextAt).toISOString(),
  });
}

async function attemptManualCreationRecovery(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  payload: ManualCreationRecoveryPayload,
  priorAttempts: number,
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
    await handleRecoveryError(
      redis,
      payload,
      priorAttempts,
      error,
      nowMs,
      fail,
    );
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
  priorAttempts: number,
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
    // If no reconciliation attempt ran and the due time already passed, the
    // request ran out of budget before the scan could start.
    if (
      error.reconciliationAttempts <= priorAttempts &&
      (rawNextAt === undefined || rawNextAt <= nowMs)
    ) {
      await recordCappedDeferral(
        redis,
        payload,
        "budget_deferred",
        nowMs,
        fail,
      );
      return;
    }
    const nextAt =
      rawNextAt !== undefined && Number.isFinite(rawNextAt) && rawNextAt > nowMs
        ? rawNextAt
        : nowMs + submissionReconciliationDelayMs[0];
    if (payload.deferralCount) {
      const {
        deferralCount: _d,
        firstDeferredAtMs: _f,
        ...resetPayload
      } = payload;
      await enqueueManualCreationRecovery(redis, resetPayload, nextAt, nowMs);
    } else {
      await redis.zAdd(manualGoalCreationRecoveryDueKey, {
        member: payload.operationId,
        score: nextAt,
      });
    }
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
    await recordCappedDeferral(redis, payload, "lock_busy", nowMs, fail);
    return;
  }
  if (error instanceof PostTemporarilyUnavailableError) {
    await recordPausedPostDeferral(redis, payload, error, nowMs);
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

async function recordPausedPostDeferral(
  redis: RedisClient,
  payload: ManualCreationRecoveryPayload,
  error: PostTemporarilyUnavailableError,
  nowMs: number,
): Promise<void> {
  const pausedCount = (payload.pausedCount ?? 0) + 1;
  const firstPausedAtMs = payload.firstPausedAtMs ?? nowMs;
  const firstSeenAt = new Date(firstPausedAtMs).toISOString();
  const maxPauseWindowMs =
    subscriberGoalCreationOperationRetentionSeconds * 1000;
  if (nowMs - firstPausedAtMs >= maxPauseWindowMs) {
    logDiagnostic("warn", "manual_creation_recovery_exhausted", {
      workflow: "manual_goal_creation_recovery",
      phase: "reconcile",
      operationId: payload.operationId,
      postId: error.postId,
      reason: "post_unavailable_window_expired",
      repeatCount: pausedCount,
      firstSeenAt,
    });
    await clearManualCreationRecovery(redis, payload.operationId);
    return;
  }
  const nextAt = nowMs + temporarilyRemovedPostRecheckDelayMs;
  await enqueueManualCreationRecovery(
    redis,
    { ...payload, pausedCount, firstPausedAtMs },
    nextAt,
    nowMs,
  );
  logDiagnostic("info", "manual_creation_recovery_post_paused", {
    workflow: "manual_goal_creation_recovery",
    phase: "reconcile",
    operationId: payload.operationId,
    postId: error.postId,
    category: error.category ?? "unknown",
    repeatCount: pausedCount,
    firstSeenAt,
    nextAt: new Date(nextAt).toISOString(),
  });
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

export type ActivePendingManualCreation = {
  operationId: string;
  userId: string;
  creationAttemptId: string;
  options: RecoverableManualCreationOptions;
};

export type PendingManualCreationScope = {
  userId: string;
  subredditId: string;
  subredditName: string;
};

export type PendingManualCreationLookupResult =
  | { status: "pending"; payload: ActivePendingManualCreation }
  | {
      status: "complete" | "superseded" | "retired" | "exhausted" | "missing";
    };

async function resolveRecoveryOwnerUserId(
  redis: RedisClient,
  operationId: string,
): Promise<string | undefined> {
  const rawPayload = await redis.get(
    manualGoalCreationRecoveryPayloadKey(operationId),
  );
  const parsed = parseRecoveryPayload(rawPayload, operationId);
  if (parsed?.userId) return parsed.userId;
  if (operationId.startsWith("manual-v2:")) {
    const parts = operationId.split(":");
    if (parts.length >= 4 && parts[2]) return parts[2];
  }
  return undefined;
}

async function readOperationFieldsForPendingCheck(
  redis: RedisClient,
  operationId: string,
): Promise<Record<string, string>> {
  const operationKey = `${creationOperationKeyPrefix}${operationId}`;
  const [
    status,
    postId,
    reconciliationStatus,
    actorUserId,
    subredditId,
    subredditName,
  ] = await Promise.all([
    redis.hGet(operationKey, "status"),
    redis.hGet(operationKey, "postId"),
    redis.hGet(operationKey, "reconciliationStatus"),
    redis.hGet(operationKey, "actorUserId"),
    redis.hGet(operationKey, "subredditId"),
    redis.hGet(operationKey, "subredditName"),
  ]);
  const fields: Record<string, string> = {};
  if (status) fields.status = status;
  if (postId) fields.postId = postId;
  if (reconciliationStatus) fields.reconciliationStatus = reconciliationStatus;
  if (actorUserId) fields.actorUserId = actorUserId;
  if (subredditId) fields.subredditId = subredditId;
  if (subredditName) fields.subredditName = subredditName;
  return fields;
}

export async function getActivePendingManualCreation(
  redis: RedisClient,
  {
    operationId,
    userId,
    subredditId,
    subredditName,
  }: PendingManualCreationScope & { operationId: string },
): Promise<PendingManualCreationLookupResult> {
  const fields = await readOperationFieldsForPendingCheck(redis, operationId);
  const status = fields.status ?? "";
  if (
    !status ||
    !operationScopeMatches(fields, {
      actorUserId: userId,
      subredditId,
      subredditName,
    })
  ) {
    return { status: "missing" };
  }
  if (status === "complete") return { status: "complete" };
  if (status === "superseded") return { status: "superseded" };
  if (status === "retired") return { status: "retired" };
  if (fields.reconciliationStatus === "exhausted") {
    return { status: "exhausted" };
  }
  if (!isRecoverableOperation(status, fields.postId)) {
    return { status: "missing" };
  }
  const rawPayload = await redis.get(
    manualGoalCreationRecoveryPayloadKey(operationId),
  );
  const payload = parseRecoveryPayload(rawPayload, operationId);
  if (!payload || payload.userId !== userId) {
    return { status: "missing" };
  }
  return {
    status: "pending",
    payload: {
      operationId: payload.operationId,
      userId: payload.userId,
      creationAttemptId: payload.creationAttemptId,
      options: payload.options,
    },
  };
}

export async function listActivePendingManualCreations(
  redis: RedisClient,
  scope: PendingManualCreationScope,
): Promise<ActivePendingManualCreation[]> {
  const userIndexKey = manualGoalCreationPendingByUserKey(scope.userId);
  const entries = await redis.zRange(
    userIndexKey,
    0,
    maxPendingManualCreationsPerUserLookup - 1,
    { by: "rank", reverse: true },
  );
  const active: ActivePendingManualCreation[] = [];
  const staleOperationIds: string[] = [];
  for (const entry of entries) {
    const result = await getActivePendingManualCreation(redis, {
      ...scope,
      operationId: entry.member,
    });
    if (result.status === "pending") {
      active.push(result.payload);
    } else if (
      result.status === "complete" ||
      result.status === "superseded" ||
      result.status === "retired" ||
      result.status === "exhausted"
    ) {
      staleOperationIds.push(entry.member);
    }
  }
  if (staleOperationIds.length > 0) {
    await redis.zRem(userIndexKey, staleOperationIds);
  }
  return active;
}

export async function hasActivePendingManualCreation(
  redis: RedisClient,
  scope: PendingManualCreationScope,
): Promise<boolean> {
  const active = await listActivePendingManualCreations(redis, scope);
  return active.length > 0;
}

export function manualCreationOptionsMatch(
  a: RecoverableManualCreationOptions,
  b: RecoverableManualCreationOptions,
): boolean {
  return (
    a.postHeight === b.postHeight &&
    a.title.trim() === b.title.trim() &&
    a.goal === b.goal &&
    a.subredditDisplayName.trim() === b.subredditDisplayName.trim() &&
    a.language === b.language
  );
}

export async function findMatchingPendingManualCreation(
  redis: RedisClient,
  params: PendingManualCreationScope & {
    options: RecoverableManualCreationOptions;
  },
): Promise<ActivePendingManualCreation | undefined> {
  const active = await listActivePendingManualCreations(redis, {
    userId: params.userId,
    subredditId: params.subredditId,
    subredditName: params.subredditName,
  });
  return active.find((entry) =>
    manualCreationOptionsMatch(entry.options, params.options),
  );
}
