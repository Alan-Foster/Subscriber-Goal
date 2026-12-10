import { getJobBackoffDelay, getJobRetry } from "../jobs/backoff";
import { createJobCodec, jobRecordFields } from "../jobs/record";
import { dueJobsKey, updateJobRecord } from "../jobs/queue";
import { defineDueJob, jobRunnerLockTtlMs } from "../jobs/runner";
import type { ServerAppSettings } from "../settings";
import type { LinkId, RedditClient, RedisClient, SubredditId } from "../types";
import { dispatchPostAction } from "../data/crosspostData";
import {
  getSourcePostDeletionIntent,
  listDueSourcePostDeletionIntents,
  saveSourcePostDeletionIntent,
  sourcePostDeletionIntentId,
  sourcePostDeletionDueKey,
  type SourcePostDeletionIntent,
} from "../data/sourcePostDeletion";
import { classifyPostLookupError } from "./postRetirement";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "./communityGoalMutation";
import {
  logDiagnostic,
  type DiagnosticContext,
} from "../../shared/diagnostics";
import { describePostRemovalEvidence } from "../utils/postStatus";

// Names this workflow in the shared lease's busy and timing logs (#353).
const sourceDeletionLeaseLabel = "source_post_deletion";
const retryPolicy = { baseMs: 60_000, maxMs: 30 * 60_000, maxAttempts: 20 };
const sourceDeletionJob = {
  id: "source_post_deletion",
  stateKey: "source_post_deletion_job_v1_state",
  version: "source_post_deletion_job_v1",
  codec: createJobCodec(jobRecordFields),
};

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function prepareSourcePostDeletionIntent(
  redis: RedisClient,
  input: {
    postId: LinkId;
    subredditId: SubredditId;
    subredditName: string;
    nowMs?: number;
  },
): Promise<SourcePostDeletionIntent> {
  const nowMs = input.nowMs ?? Date.now();
  const id = sourcePostDeletionIntentId(input.subredditId, input.postId);
  const existing = await getSourcePostDeletionIntent(redis, id);
  if (existing) return existing;
  return saveSourcePostDeletionIntent(redis, {
    id,
    postId: input.postId,
    subredditId: input.subredditId,
    subredditName: input.subredditName,
    status: "ready_to_delete",
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    nextAttemptMs: nowMs,
    attemptCount: 0,
    deleteAttemptCount: 0,
    lastError: null,
  });
}

export async function recordSourceDeleteAttempt(
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  {
    nowMs = Date.now(),
    leaseToken,
  }: { nowMs?: number; leaseToken?: string } = {},
): Promise<SourcePostDeletionIntent> {
  return saveSourcePostDeletionIntent(redis, {
    ...intent,
    status: "verify_source",
    updatedAtMs: nowMs,
    nextAttemptMs: nowMs + retryPolicy.baseMs,
    deleteAttemptCount: intent.deleteAttemptCount + 1,
    deleteLeaseToken: leaseToken,
    lastError: null,
  });
}

// #379: proof that Reddit accepted the delete, kept apart from the attempt so
// recovery can tell a lost response from a delete that never happened.
export async function recordSourceDeleteAcknowledged(
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  nowMs = Date.now(),
): Promise<SourcePostDeletionIntent> {
  return saveSourcePostDeletionIntent(redis, {
    ...intent,
    deleteAcknowledgedAtMs: nowMs,
    updatedAtMs: nowMs,
  });
}

export async function recordSourceDeletionConfirmed(
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  nowMs = Date.now(),
): Promise<SourcePostDeletionIntent> {
  return saveSourcePostDeletionIntent(redis, {
    ...intent,
    status: "dispatch_pending",
    deleteLeaseToken: undefined,
    updatedAtMs: nowMs,
    nextAttemptMs: nowMs,
    lastError: null,
  });
}

export async function dispatchConfirmedSourceDeletion(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  intent: SourcePostDeletionIntent,
  nowMs = Date.now(),
): Promise<SourcePostDeletionIntent> {
  if (intent.status === "dispatched") return intent;
  if (
    intent.subredditName.toLowerCase() !==
    appSettings.promoSubreddit.toLowerCase()
  ) {
    await dispatchPostAction(reddit, appSettings, intent.postId, "delete");
  }
  return saveSourcePostDeletionIntent(redis, {
    ...intent,
    status: "dispatched",
    updatedAtMs: nowMs,
    nextAttemptMs: nowMs,
    lastError: null,
    dispatchedAtMs: nowMs,
  });
}

export async function queueConfirmedSourceDeletionCleanup(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  input: {
    postId: LinkId;
    subredditId: SubredditId;
    subredditName: string;
    nowMs?: number;
  },
): Promise<"queued" | "dispatched"> {
  return withCommunityGoalMutationLease(
    redis,
    async () => {
      const nowMs = input.nowMs ?? Date.now();
      let intent = await prepareSourcePostDeletionIntent(redis, {
        ...input,
        nowMs,
      });
      if (intent.status === "dispatched") return "dispatched";
      if (intent.status !== "dispatch_pending") {
        intent = await recordSourceDeletionConfirmed(redis, intent, nowMs);
      }
      try {
        await dispatchConfirmedSourceDeletion(
          reddit,
          redis,
          appSettings,
          intent,
          nowMs,
        );
        return "dispatched";
      } catch (error) {
        // dispatch_pending is already durable. The normal due worker owns retry.
        logDiagnostic(
          "warn",
          "source_post_deletion_dispatch_pending",
          { workflow: "source_post_deletion", postId: input.postId },
          error,
        );
        return "queued";
      }
    },
    undefined,
    undefined,
    sourceDeletionLeaseLabel,
  );
}

/** What the run saw, attached to the retry log so the cause isn't lost. */
type RetryEvidence = { context?: DiagnosticContext; cause?: unknown };

async function reschedule(
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  error: unknown,
  nowMs: number,
  evidence: RetryEvidence = {},
): Promise<void> {
  const attemptCount = intent.attemptCount + 1;
  const retry = getJobRetry(retryPolicy, attemptCount);
  await saveSourcePostDeletionIntent(redis, {
    ...intent,
    status: retry.exhausted ? "terminal_failed" : intent.status,
    updatedAtMs: nowMs,
    nextAttemptMs:
      nowMs +
      (retry.exhausted
        ? getJobBackoffDelay(retryPolicy, attemptCount)
        : retry.delayMs),
    attemptCount,
    lastError: toErrorMessage(error),
  });
  logRescheduleOutcome(intent, error, attemptCount, retry.exhausted, evidence);
}

// Detection only (R-S9-01): one line per retry with the reason code, what the
// lookup returned, and the exception when there was one. Thrown dispatch errors
// are already logged by their callers, so only the exhausted case repeats them.
function logRescheduleOutcome(
  intent: SourcePostDeletionIntent,
  error: unknown,
  attemptCount: number,
  exhausted: boolean,
  evidence: RetryEvidence,
): void {
  const reason = typeof error === "string" ? error : undefined;
  if (!exhausted && reason === undefined) return;
  const cause = evidence.cause ?? (reason === undefined ? error : undefined);
  logDiagnostic(
    exhausted || cause !== undefined ? "warn" : "info",
    exhausted
      ? "source_post_deletion_attempts_exhausted"
      : "source_post_deletion_retry_scheduled",
    {
      workflow: "source_post_deletion",
      phase: intent.status,
      postId: intent.postId,
      reason: reason ?? "dispatch_failed",
      attemptCount,
      ...evidence.context,
      record: "R-S9-01",
    },
    cause,
  );
}

async function processOneDueIntent(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  dueIntent: SourcePostDeletionIntent,
  nowMs: number,
): Promise<void> {
  await withCommunityGoalMutationLease(
    redis,
    async () => {
      const intent = await getSourcePostDeletionIntent(redis, dueIntent.id);
      if (!intent || intent.nextAttemptMs > nowMs) {
        return;
      }
      if (
        intent.status === "dispatched" ||
        intent.status === "terminal_failed"
      ) {
        return;
      }
      if (intent.status === "dispatch_pending") {
        try {
          await dispatchConfirmedSourceDeletion(
            reddit,
            redis,
            appSettings,
            intent,
            nowMs,
          );
        } catch (error) {
          logDiagnostic(
            "warn",
            "source_post_deletion_dispatch_retry_scheduled",
            { workflow: "source_post_deletion", postId: intent.postId },
            error,
          );
          await reschedule(redis, intent, error, nowMs);
        }
        return;
      }

      try {
        // Recovery is verification-only. A scheduler tick never repeats the
        // destructive Reddit call after a response may have been lost.
        const post = await reddit.getPostById(intent.postId);
        if (
          (post as { removedByCategory?: unknown }).removedByCategory !==
          "deleted"
        ) {
          await reschedule(redis, intent, "source_still_live", nowMs, {
            context: describePostRemovalEvidence(post),
          });
          return;
        }
      } catch (error) {
        // diagnostic-allow-silent: an acknowledged delete plus a missing post is deletion evidence; other outcomes log through reschedule.
        const outcome = classifyPostLookupError(error, intent.postId);
        if (outcome.status !== "missing") {
          await reschedule(
            redis,
            intent,
            outcome.status === "retryable"
              ? outcome.reason
              : "source_lookup_inconclusive",
            nowMs,
            { cause: error, context: { lookupOutcome: outcome.status } },
          );
          return;
        }
        if (intent.deleteAcknowledgedAtMs === undefined) {
          // #379: the attempt may never have reached Reddit, and a removed or
          // filtered post might also read as missing. Defer, never dispatch.
          await reschedule(
            redis,
            intent,
            "source_missing_unacknowledged",
            nowMs,
            {
              cause: error,
              context: { lookupOutcome: outcome.status },
            },
          );
          return;
        }
      }

      const confirmed = await recordSourceDeletionConfirmed(
        redis,
        intent,
        nowMs,
      );
      try {
        await dispatchConfirmedSourceDeletion(
          reddit,
          redis,
          appSettings,
          confirmed,
          nowMs,
        );
      } catch (error) {
        logDiagnostic(
          "warn",
          "source_post_deletion_dispatch_retry_scheduled",
          { workflow: "source_post_deletion", postId: confirmed.postId },
          error,
        );
        await reschedule(redis, confirmed, error, nowMs);
      }
    },
    undefined,
    undefined,
    sourceDeletionLeaseLabel,
  );
}

export function createSourcePostDeletionJob(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  limit = 10,
) {
  return defineDueJob({
    storage: sourceDeletionJob,
    lockKey: "source_post_deletion_job_v1_lock",
    lockTtlMs: jobRunnerLockTtlMs,
    backoff: { baseMs: 60_000, maxMs: 60_000 },
    index: indexSourceDeletionJob,
    handle: async (_record, startedAt, canStart) => {
      await processSourceDeletionBatch(
        reddit,
        redis,
        appSettings,
        startedAt,
        limit,
        canStart,
      );
      const nextRunAt = await getFirstSourceDeletionDeadline(redis);
      return nextRunAt === undefined
        ? { status: "remove" }
        : { status: "complete", fields: { recurring: true, nextRunAt } };
    },
  });
}

async function getFirstSourceDeletionDeadline(
  redis: RedisClient,
): Promise<number | undefined> {
  const [first] = await redis.zRange(sourcePostDeletionDueKey, 0, 0);
  return first?.score;
}

async function indexSourceDeletionJob(redis: RedisClient): Promise<void> {
  // The v1 index remains the per-intent queue. The runner record represents one bounded batch of that work.
  const nextRunAt = await getFirstSourceDeletionDeadline(redis);
  const indexedAt = await redis.zScore(dueJobsKey, sourceDeletionJob.id);
  if ((indexedAt ?? undefined) === nextRunAt) return;
  await updateJobRecord(redis, sourceDeletionJob, (current) => {
    if (current.status === "processing") return;
    if (nextRunAt === undefined) return null;
    return { version: sourceDeletionJob.version, status: "pending", nextRunAt };
  });
}

async function processSourceDeletionBatch(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  nowMs: number,
  limit: number,
  canStart: () => boolean,
): Promise<void> {
  const due = await listDueSourcePostDeletionIntents(redis, {
    nowMs,
    limit,
  });
  for (const intent of due) {
    if (!canStart()) {
      logDiagnostic("info", "job_runner_budget_deferred", {
        workflow: "job_runner",
        jobId: sourceDeletionJob.id,
      });
      return;
    }
    try {
      await processOneDueIntent(reddit, redis, appSettings, intent, nowMs);
    } catch (error) {
      if (!(error instanceof CommunityGoalMutationInProgressError)) {
        logDiagnostic(
          "error",
          "source_post_deletion_recovery_failed",
          { workflow: "source_post_deletion", postId: intent.postId },
          error,
        );
      }
    }
  }
}
