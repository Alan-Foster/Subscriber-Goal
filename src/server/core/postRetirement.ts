import { logDiagnostic } from "../../shared/diagnostics";
import {
  autoCreateNextGoalExhaustedKey,
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalRetryAttemptsKey,
  autoCreateNextGoalSuccessorsKey,
  subscriberGoalPostFieldSuffixes,
  subscriberGoalsKey,
} from "../data/subGoalData";
import { removeSubscriberGoalPost } from "../data/subscriberGoalPostRegistry";
import { cancelUpdates, untrackPost } from "../data/updaterData";
import {
  clearCanonicalGoalPointerForPost,
  getCanonicalGoalPointer,
} from "../data/highlightManagement";
import { scheduleHighlightRepair } from "../data/highlightRepair";
import { clearHighlightFailureIncident } from "../utils/highlightFailureNotifications";
import { clearHighlightContradictionIncident } from "../data/highlightContradiction";
import { clearPostOperationalState } from "../data/postOperationalState";
import { pruneRetiredRecentSubscriber } from "../data/recentSubscriberErasure";
import type { LinkId, RedisClient } from "../types";

export const retiredSubscriberGoalKeyPrefix = "retired_subscriber_goal_v1";
export const retiredSubscriberGoalTtlSeconds = 30 * 24 * 60 * 60;

export type PostLookupOutcome =
  | { status: "found" }
  | { status: "missing"; reason: string }
  // S1/S10 (audit/error-shapes.md): Reddit names this post but the answer may
  // be a filtered or removed post. Per D13 it is never proof of deletion.
  | { status: "unavailable"; reason: string }
  | { status: "retryable"; reason: string };

export function classifyPostLookupError(
  error: unknown,
  postId?: string,
): PostLookupOutcome {
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const status = Number(record?.status ?? record?.statusCode);
  const code =
    typeof record?.code === "string" ? record.code.toUpperCase() : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof record?.message === "string"
        ? record.message
        : String(error);
  if (
    status === 404 ||
    status === 410 ||
    code === "NOT_FOUND" ||
    code === "GONE"
  ) {
    return { status: "missing", reason: message };
  }
  const escapedPostId = postId?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (
    escapedPostId &&
    new RegExp(
      `(?:no post\\s+${escapedPostId}|${escapedPostId}\\s+(?:does not exist|was deleted))`,
      "i",
    ).test(message)
  ) {
    return { status: "missing", reason: message };
  }
  if (
    escapedPostId &&
    isPostSpecificUnavailableError(record?.code, message, escapedPostId)
  ) {
    return { status: "unavailable", reason: message };
  }
  return { status: "retryable", reason: message };
}

// S10: `5 NOT_FOUND: post t3_… has been deleted` with numeric gRPC code 5.
// S1: `13 INTERNAL: failed to fetch existing post t3_… from runtime db: post not found`.
// Both must name this post, so an unrelated lookup can't pause or retire it.
function isPostSpecificUnavailableError(
  code: unknown,
  message: string,
  escapedPostId: string,
): boolean {
  if (!new RegExp(`\\b${escapedPostId}\\b`, "i").test(message)) return false;
  return (
    code === 5 ||
    /^\s*5 NOT_FOUND\b/i.test(message) ||
    /\bhas been deleted\b/i.test(message) ||
    /\bpost not found\b/i.test(message)
  );
}

export async function isSubscriberGoalPostRetired(
  redis: RedisClient,
  postId: string,
): Promise<boolean> {
  return (
    (await redis.get(`${retiredSubscriberGoalKeyPrefix}:${postId}`)) !==
    undefined
  );
}

export async function retireSubscriberGoalPost(
  redis: RedisClient,
  postId: LinkId,
  reason: string,
  nowMs = Date.now(),
): Promise<void> {
  const wasCanonical =
    (await getCanonicalGoalPointer(redis))?.canonicalPostId === postId;
  const failures: string[] = [];
  const attempt = async (phase: string, operation: () => Promise<unknown>) => {
    try {
      await operation();
      return true;
    } catch (error) {
      failures.push(phase);
      logDiagnostic(
        "warn",
        "subscriber_goal_retirement_phase_failed",
        { workflow: "post_retirement", phase, postId },
        error,
      );
      return false;
    }
  };

  // A replay keeps the first retirement's reason and time.
  const tombstoneKey = `${retiredSubscriberGoalKeyPrefix}:${postId}`;
  const existingTombstone = await redis.get(tombstoneKey);
  await redis.set(
    tombstoneKey,
    existingTombstone ?? JSON.stringify({ reason, retiredAt: nowMs }),
    { expiration: new Date(nowMs + retiredSubscriberGoalTtlSeconds * 1000) },
  );
  await attempt("updates", () => cancelUpdates(redis, postId));
  await attempt("tracking", () => untrackPost(redis, postId));
  await attempt("successor_queue", () =>
    redis.zRem(autoCreateNextGoalQueueKey, [postId]),
  );
  await attempt("successor_retry", () =>
    redis.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]),
  );
  await attempt("successor_exhausted", () =>
    redis.hDel(autoCreateNextGoalExhaustedKey, [postId]),
  );
  await attempt("successor_source", () =>
    redis.hDel(autoCreateNextGoalSuccessorsKey, [postId]),
  );
  await attempt("successor_reverse", async () => {
    let cursor = 0;
    do {
      const page = await redis.hScan(
        autoCreateNextGoalSuccessorsKey,
        cursor,
        undefined,
        500,
      );
      cursor = page.cursor;
      const reverseFields = page.fieldValues
        .filter(({ value }) => value === postId)
        .map(({ field }) => field);
      if (reverseFields.length > 0) {
        await redis.hDel(autoCreateNextGoalSuccessorsKey, reverseFields);
      }
    } while (cursor !== 0);
  });
  const recentIndexPruned = await attempt("recent_subscriber_index", () =>
    pruneRetiredRecentSubscriber(redis, postId),
  );
  if (recentIndexPruned) {
    await attempt("goal_data", () =>
      redis.hDel(
        subscriberGoalsKey,
        subscriberGoalPostFieldSuffixes.map((suffix) => `${postId}${suffix}`),
      ),
    );
  }
  await attempt("highlight_incident", () =>
    clearHighlightFailureIncident(redis, postId),
  );
  await attempt("highlight_contradiction", () =>
    clearHighlightContradictionIncident(redis, postId),
  );
  await attempt("post_operational_state", () =>
    clearPostOperationalState(redis, postId),
  );
  // #353: schedule the repair before clearing the pointer. A replay only
  // knows the post was canonical while the pointer still names it.
  const repairScheduled =
    !wasCanonical ||
    (await attempt("highlight_reconciliation", () =>
      scheduleHighlightRepair(redis, {
        nowMs,
        delayMs: 5 * 60 * 1000,
        force: true,
        reason: "canonical_post_retired",
      }),
    ));
  if (repairScheduled) {
    await attempt("highlight_pointer", () =>
      clearCanonicalGoalPointerForPost(redis, postId),
    );
  }
  // #353: the registry entry goes last, and only after every other phase
  // succeeded, so discovery can still find and finish an incomplete
  // retirement (R-W5-19).
  if (failures.length === 0) {
    await attempt("registry", () => removeSubscriberGoalPost(redis, postId));
  }
  if (failures.length > 0) {
    throw new Error(`Post retirement incomplete: ${failures.join(", ")}`);
  }
  logDiagnostic("info", "subscriber_goal_retired", {
    workflow: "post_retirement",
    postId,
    reason,
    replay: existingTombstone !== undefined,
  });
}

/**
 * Finishes a retirement that stopped partway (R-W5-19). The tombstone exists,
 * but the post is still listed somewhere, so nothing else would clean it up.
 * Every phase is idempotent. Failures are logged and left for the next run.
 */
export async function resumeIncompleteRetirement(
  redis: RedisClient,
  postId: LinkId,
  source: string,
  nowMs = Date.now(),
): Promise<void> {
  try {
    await retireSubscriberGoalPost(redis, postId, "retirement_replay", nowMs);
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_goal_retirement_replay_failed",
      { workflow: "post_retirement", postId, source, record: "R-W5-19" },
      error,
    );
  }
}
