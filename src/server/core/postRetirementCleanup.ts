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
import { ensureTerminalCreationOperationExpiry } from "../data/sourcePostDeletionPrune";
import type { LinkId, RedisClient } from "../types";

type RetirementAttempt = (
  phase: string,
  operation: () => Promise<unknown>,
) => Promise<boolean>;

export function retirementAttempts(postId: LinkId) {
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

  return {
    attempt,
    assertComplete: () => {
      if (failures.length)
        throw new Error(`Post retirement incomplete: ${failures.join(", ")}`);
    },
  };
}

export async function startRetirementCleanup(
  redis: RedisClient,
  postId: LinkId,
  attempt: RetirementAttempt,
): Promise<void> {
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
  await attempt("successor_source", async () => {
    // #515: set expiry before deleting the mapping; throw on failure so the
    // retirement job retries both the expiry and the mapping removal.
    const expiry = await ensureTerminalCreationOperationExpiry(
      redis,
      `subscriber_goal_creation_v1:auto-next:${postId}`,
    );
    if (expiry.outcome === "failed") {
      throw expiry.error instanceof Error
        ? expiry.error
        : new Error("Failed to set creation operation expiry.");
    }
    await redis.hDel(autoCreateNextGoalSuccessorsKey, [postId]);
  });
}

export async function finishRetirementCleanup(
  redis: RedisClient,
  postId: LinkId,
  nowMs: number,
  attempt: RetirementAttempt,
  assertComplete: () => void,
): Promise<void> {
  const wasCanonical =
    (await getCanonicalGoalPointer(redis))?.canonicalPostId === postId;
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
  // succeeded (R-W5-19).
  assertComplete();
  await attempt("registry", () => removeSubscriberGoalPost(redis, postId));
  assertComplete();
}
