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
  readSourcePostDeletionIntent,
  saveSourcePostDeletionIntent,
  sourcePostDeletionIntentId,
  sourcePostDeletionDueKey,
  sourceDeletionEvidenceValues,
  type SourceDeletionEvidence,
  type SourcePostDeletionIntent,
} from "../data/sourcePostDeletion";
import {
  classifyPostLookupError,
  retireSubscriberGoalPost,
} from "./postRetirement";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "./communityGoalMutation";
import {
  logDiagnostic,
  type DiagnosticContext,
} from "../../shared/diagnostics";
import { describePostRemovalEvidence } from "../utils/postStatus";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";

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
    /** The updater has read this source post and confirmed author deletion. */
    confirmedDeleted?: true;
  },
): Promise<SourcePostDeletionIntent> {
  const nowMs = input.nowMs ?? Date.now();
  const id = sourcePostDeletionIntentId(input.subredditId, input.postId);
  const { raw, intent } = await readSourcePostDeletionIntent(redis, id);
  if (intent) return intent;
  if (raw !== undefined && !input.confirmedDeleted) {
    // The delete form cannot tell whether an earlier delete reached Reddit.
    throw new Error("Stored source deletion intent could not be read.");
  }
  const base: SourcePostDeletionIntent = {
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
  };
  if (raw === undefined) return saveSourcePostDeletionIntent(redis, base);

  // Persist the updater's positive evidence before enabling recovery. A
  // replacement must never pass through a durable ready-to-delete state.
  const recovered = await recordSourceDeletionConfirmed(
    redis,
    base,
    "reddit_deleted",
    nowMs,
  );
  logDiagnostic("warn", "source_post_deletion_unreadable_intent_recovered", {
    workflow: "source_post_deletion",
    phase: "confirmed_cleanup",
    postId: input.postId,
    intentId: id,
    confirmedBy: "reddit_deleted",
  });
  return recovered;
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

/** Only a known evidence value saved on the record counts (#389). */
export function hasDispatchEvidence(intent: SourcePostDeletionIntent): boolean {
  const value: unknown = intent.confirmedBy;
  return (sourceDeletionEvidenceValues as readonly unknown[]).includes(value);
}

export class SourceDeletionEvidenceMissingError extends Error {
  constructor(postId: string) {
    super(`Source deletion for ${postId} has no saved deletion evidence.`);
    this.name = "SourceDeletionEvidenceMissingError";
  }
}

export async function recordSourceDeletionConfirmed(
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  confirmedBy: SourceDeletionEvidence,
  nowMs = Date.now(),
): Promise<SourcePostDeletionIntent> {
  return saveSourcePostDeletionIntent(redis, {
    ...intent,
    status: "dispatch_pending",
    confirmedBy,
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
  // #389: every dispatch path passes through here, so a record without saved
  // evidence (one written before #380) can never reach the hub action.
  if (!hasDispatchEvidence(intent)) {
    throw new SourceDeletionEvidenceMissingError(intent.postId);
  }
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
        confirmedDeleted: true,
      });
      if (intent.status === "dispatched") return "dispatched";
      // Callers act only on a fresh removedByCategory "deleted" read, so that
      // evidence is saved even on a pending record that lacks it (#389).
      if (
        intent.status !== "dispatch_pending" ||
        !hasDispatchEvidence(intent)
      ) {
        intent = await recordSourceDeletionConfirmed(
          redis,
          intent,
          "reddit_deleted",
          nowMs,
        );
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
    ...(retry.exhausted && intent.status !== "terminal_failed"
      ? { exhaustedFromStatus: intent.status }
      : {}),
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

type SourceLookup =
  | { found: true; post: Awaited<ReturnType<RedditClient["getPostById"]>> }
  | { found: false; error: unknown };

// Only the Reddit call is caught here, so a failed Redis write later in the
// check can never be mistaken for a missing post (#379 review).
async function lookUpSourcePost(
  reddit: RedditClient,
  postId: LinkId,
): Promise<SourceLookup> {
  try {
    return { found: true, post: await reddit.getPostById(postId) };
  } catch (error) {
    // diagnostic-allow-silent: the caller classifies the error and logs every non-dispatch outcome through reschedule.
    return { found: false, error };
  }
}

/** Only a finite timestamp written after post.delete() resolved counts (#379). */
export function hasDeleteAcknowledgement(
  intent: SourcePostDeletionIntent,
): boolean {
  const value: unknown = intent.deleteAcknowledgedAtMs;
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Returns true only on positive deletion evidence: a post Reddit marks
 * deleted, or a missing post after an acknowledged delete. Every other
 * outcome reschedules (and logs) instead. Recovery is verification-only; a
 * scheduler tick never repeats the destructive Reddit call.
 */
async function confirmSourceDeleted(
  reddit: RedditClient,
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  nowMs: number,
): Promise<SourceDeletionEvidence | undefined> {
  const lookup = await lookUpSourcePost(reddit, intent.postId);
  if (lookup.found) {
    const { post } = lookup;
    if (
      (post as { removedByCategory?: unknown }).removedByCategory === "deleted"
    ) {
      return "reddit_deleted";
    }
    await reschedule(redis, intent, "source_still_live", nowMs, {
      context: describePostRemovalEvidence(post),
    });
    return undefined;
  }
  const outcome = classifyPostLookupError(lookup.error, intent.postId);
  if (outcome.status !== "missing") {
    await reschedule(
      redis,
      intent,
      outcome.status === "retryable"
        ? outcome.reason
        : "source_lookup_inconclusive",
      nowMs,
      { cause: lookup.error, context: { lookupOutcome: outcome.status } },
    );
    return undefined;
  }
  if (!hasDeleteAcknowledgement(intent)) {
    // The attempt may never have reached Reddit, and a removed or filtered
    // post might also read as missing. Defer, never dispatch.
    await reschedule(redis, intent, "source_missing_unacknowledged", nowMs, {
      cause: lookup.error,
      context: {
        lookupOutcome: outcome.status,
        acknowledgement:
          intent.deleteAcknowledgedAtMs === undefined ? "absent" : "invalid",
      },
    });
    return undefined;
  }
  return "acknowledged";
}

/**
 * #389: recovery for these records is lookup-only, never another delete. A
 * pending record without evidence may predate #380 and rest on a bare 404
 * after a delete that reached Reddit. An exhausted record keeps that risk when
 * it exhausted from dispatch_pending, even with no recorded delete attempt:
 * the pre-#380 worker could save dispatch_pending from ready_to_delete without
 * counting one. A record that exhausted before exhaustedFromStatus existed has
 * an unknown origin, so it is lookup-only too. Otherwise a record with a
 * recorded attempt stays lookup-only unless it exhausted from verify_source.
 */
export function requiresLookupOnlyRecovery(
  intent: SourcePostDeletionIntent,
): boolean {
  if (intent.status === "dispatch_pending") return !hasDispatchEvidence(intent);
  if (intent.status !== "terminal_failed") return false;
  const from = intent.exhaustedFromStatus;
  if (from === undefined || from === "dispatch_pending") return true;
  return intent.deleteAttemptCount > 0 && from !== "verify_source";
}

/**
 * Verification only, never another Reddit delete (#389). A fresh lookup must
 * show positive deletion evidence, which is saved before any dispatch so a
 * later dispatch failure keeps it. Any other outcome reschedules (and logs)
 * under the retry cap and returns undefined. Call it under the mutation lease.
 */
export async function reverifySourceDeletion(
  reddit: RedditClient,
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  nowMs = Date.now(),
): Promise<SourcePostDeletionIntent | undefined> {
  const evidence = await confirmSourceDeleted(reddit, redis, intent, nowMs);
  if (!evidence) return undefined;
  return recordSourceDeletionConfirmed(redis, intent, evidence, nowMs);
}

export type FailedDeleteCheck =
  | { status: "deleted"; intent: SourcePostDeletionIntent }
  | { status: "still_live" }
  | { status: "unknown"; cause?: unknown };

/**
 * After post.delete() threw, a fresh lookup tells the moderator what
 * happened. Never another delete. Only Reddit's own "deleted" marker counts
 * as proof, and it is saved as evidence. A live or inconclusive result writes
 * nothing (#546 F1): the intent stays as recordSourceDeleteAttempt left it,
 * due for the updater, and its retry budget is untouched.
 */
export async function checkSourceAfterFailedDelete(
  reddit: RedditClient,
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
  nowMs = Date.now(),
): Promise<FailedDeleteCheck> {
  const lookup = await lookUpSourcePost(reddit, intent.postId);
  if (!lookup.found) return { status: "unknown", cause: lookup.error };
  const removedBy: unknown = (lookup.post as { removedByCategory?: unknown })
    .removedByCategory;
  if (removedBy !== "deleted") return { status: "still_live" };
  return {
    status: "deleted",
    intent: await recordSourceDeletionConfirmed(
      redis,
      intent,
      "reddit_deleted",
      nowMs,
    ),
  };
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
      let confirmed = intent;
      if (
        intent.status !== "dispatch_pending" ||
        !hasDispatchEvidence(intent)
      ) {
        const verified = await reverifySourceDeletion(
          reddit,
          redis,
          intent,
          nowMs,
        );
        if (!verified) return;
        confirmed = verified;
      }
      try {
        await retireSubscriberGoalPost(
          redis,
          confirmed.postId,
          "source_post_deleted",
          nowMs,
        );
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
  fail: CronFailureReporter = ignoreCronFailure,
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
        fail,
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
  fail: CronFailureReporter,
): Promise<void> {
  const due = await listDueSourcePostDeletionIntents(redis, {
    nowMs,
    limit,
    fail,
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
