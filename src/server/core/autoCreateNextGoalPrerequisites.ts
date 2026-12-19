import { getUnretiredGoalSuccessor } from "../data/postRetirementState";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import { resetAutomaticGoalPrerequisiteRetry } from "./automaticGoalRetry";
import type { LinkId } from "../types";
import { cancelAutoCreateNextGoal } from "../data/subGoalData";
import { getStoredTerminalSubscriberGoalCreation } from "./createSubscriberGoal";
import {
  getPostAvailability,
  PostTemporarilyUnavailableError,
} from "../utils/postStatus";
import {
  confirmPostDeleted,
  isPostAbsenceCandidate,
} from "./postDeletionConfirmation";
import { logDiagnostic } from "../../shared/diagnostics";
import { type CommunityGoalMutationLease } from "./communityGoalMutation";
import { retireSubscriberGoalPost } from "./postRetirement";
import {
  getAutomaticGoalEligibility,
  isAutomaticGoalEligibilityUncertain,
} from "./automaticGoalEligibility";
import { checkAppAccountHealth } from "./appAccountHealth";
import {
  type AutoGoalAttempt,
  type CurrentSubreddit,
} from "./autoCreateNextGoalContext";
import {
  rescheduleExpectedWait,
  deferPrerequisite,
} from "./autoCreateNextGoalRetry";

const protectedSurfaceRecheckDelayMs = 60 * 60 * 1000;
const closedSubredditRecheckDelayMs = 12 * 60 * 60 * 1000;

export async function checkAutoGoalPrerequisites(
  attempt: AutoGoalAttempt,
): Promise<CurrentSubreddit | undefined> {
  const { reddit, redis, sourcePostId, nowMs, summary } = attempt;
  const subreddit = await reddit.getCurrentSubreddit();
  const automaticEligibility = getAutomaticGoalEligibility(subreddit);
  if (!automaticEligibility.eligible) {
    let disposition: "cancelled" | "rescheduled" | "exhausted";
    if (isAutomaticGoalEligibilityUncertain(automaticEligibility)) {
      disposition = await deferPrerequisite(attempt);
    } else if (automaticEligibility.subredditType === "user") {
      // A profile surface cannot reopen as a public subreddit.
      await cancelAutoCreateNextGoal(redis, sourcePostId);
      disposition = "cancelled";
    } else {
      await rescheduleExpectedWait(attempt, closedSubredditRecheckDelayMs);
      disposition = "rescheduled";
    }
    summary.skipped += 1;
    logDiagnostic("info", "auto_create_goal_suppressed", {
      workflow: "auto_create_next_goal",
      phase: "eligibility",
      postId: sourcePostId,
      reason: automaticEligibility.reason,
      subredditType: automaticEligibility.subredditType,
      disposition,
    });
    return;
  }
  const accountHealth = await checkAppAccountHealth({
    reddit,
    redis,
    subredditName: subreddit.name,
    subredditId: subreddit.id,
    language: subreddit.language,
    notify: false,
    scheduleUnknownRetry: true,
    nowMs,
  });
  if (!accountHealth.healthy || accountHealth.status !== "healthy") {
    await deferPrerequisite(attempt);
    summary.skipped += 1;
    logDiagnostic("info", "auto_create_goal_suppressed", {
      workflow: "auto_create_next_goal",
      phase: "permission_preflight",
      postId: sourcePostId,
      reason: "account_recovery_required",
    });
    return;
  }
  return subreddit;
}

export async function checkSourcePostAvailability(
  attempt: AutoGoalAttempt,
  sourcePostId: LinkId,
): Promise<boolean> {
  const { reddit, redis, nowMs, summary } = attempt;
  try {
    const sourcePost = await reddit.getPostById(sourcePostId);
    const availability = getPostAvailability(sourcePost);
    if (availability.status === "temporarily_removed") {
      throw new PostTemporarilyUnavailableError(
        sourcePostId,
        availability.category,
      );
    }
    if (availability.status === "terminal") {
      const removedByCategory = availability.category;
      summary.skipped += 1;
      await retireSubscriberGoalPost(
        redis,
        sourcePostId,
        `removedByCategory:${removedByCategory}`,
        nowMs,
      );
      console.info(
        `[autoCreateNextGoal] skipping inactive source post: sourcePostId=${sourcePostId} reason=removedByCategory:${removedByCategory}`,
      );
      return false;
    }
  } catch (sourcePostError) {
    if (!isPostAbsenceCandidate(sourcePostError, sourcePostId)) {
      throw sourcePostError;
    }
    // D13/D26: a candidate miss pauses the source; no successor, no retirement
    // until a fresh read shows author deletion.
    const confirmation = await confirmPostDeleted(reddit, sourcePostId);
    if (!confirmation.confirmed) {
      // pauseRemovedSource logs the reason as the category.
      throw new PostTemporarilyUnavailableError(
        sourcePostId,
        confirmation.reason,
      );
    }
    summary.skipped += 1;
    await retireSubscriberGoalPost(
      redis,
      sourcePostId,
      `removedByCategory:${confirmation.category}`,
      nowMs,
    );
    console.info(
      `[autoCreateNextGoal] skipping inactive source post: sourcePostId=${sourcePostId} reason=removedByCategory:${confirmation.category}`,
    );
    return false;
  }
  return true;
}

export async function checkSuccessorInventory(
  attempt: AutoGoalAttempt,
  mutationLease: CommunityGoalMutationLease,
): Promise<boolean> {
  const { reddit, redis, nowMs, sourcePostId, summary } = attempt;
  // Reuse onboarding/highlight repair's complete, bounded inventory. It
  // reconciles classic goals at/above target, chooses a single app pin,
  // and maps completed sources to an existing active classic.
  // Unhighlighted posts still participate in this decision.
  let activeInventory: Awaited<
    ReturnType<typeof ensureExistingSubscriberGoalHighlighted>
  >;
  try {
    activeInventory = await ensureExistingSubscriberGoalHighlighted({
      reddit,
      redis,
      nowMs,
      reconciliationContext: "repair",
      mutationLease,
    });
  } catch (error) {
    // An uncertain inventory must never authorize a post or consume the
    // finite submission retry budget. Keep the original source pending.
    await deferPrerequisite(attempt);
    summary.failed += 1;
    logDiagnostic(
      "warn",
      "auto_create_inventory_retry_scheduled",
      {
        workflow: "auto_create_next_goal",
        phase: "active_inventory",
        postId: sourcePostId,
      },
      error,
    );
    return false;
  }
  if (await hasRecordedSuccessorOrTerminalCreation(attempt)) return false;
  if (
    (activeInventory.status === "missing" ||
      activeInventory.status === "completed") &&
    (activeInventory.unknownPostIds?.length ||
      activeInventory.discoveryIncomplete)
  ) {
    // A post whose goal identity couldn't be read, or a truncated discovery
    // scan (including when only the finished source goal was found), may hide
    // the live successor: never submit on that, keep the source pending
    // (03A, #225, #512).
    await deferPrerequisite(attempt);
    summary.failed += 1;
    logDiagnostic("warn", "auto_create_inventory_retry_scheduled", {
      workflow: "auto_create_next_goal",
      phase: "active_inventory",
      postId: sourcePostId,
      reason: activeInventory.unknownPostIds?.length
        ? "goal_identity_unknown"
        : "goal_discovery_incomplete",
      ...(activeInventory.unknownPostIds?.length
        ? { unknownPostIds: activeInventory.unknownPostIds.join(",") }
        : {}),
    });
    return false;
  }

  const unresolvedAmbiguousSurface =
    (activeInventory.status === "existing" ||
      activeInventory.status === "existing_not_highlighted") &&
    activeInventory.classification === "ambiguous" &&
    activeInventory.postId;
  if (
    activeInventory.eligiblePostIds.length > 0 ||
    unresolvedAmbiguousSurface
  ) {
    // Tiny/CTA surfaces do not become a classic successor mapping. Keep
    // the original completed source pending so removal/retirement of the
    // blocking surface resumes the already-overdue work.
    await rescheduleExpectedWait(attempt, protectedSurfaceRecheckDelayMs);
    summary.skipped += 1;
    logDiagnostic("info", "auto_create_goal_suppressed", {
      workflow: "auto_create_next_goal",
      phase: "active_inventory",
      postId: sourcePostId,
      protectedPostId:
        activeInventory.eligiblePostIds[0] ?? unresolvedAmbiguousSurface!,
      reason: unresolvedAmbiguousSurface
        ? "ambiguous_primary_present"
        : "protected_primary_present",
    });
    return false;
  }
  return true;
}

async function hasRecordedSuccessorOrTerminalCreation(
  attempt: AutoGoalAttempt,
): Promise<boolean> {
  const { redis, sourcePostId, operationId, summary } = attempt;
  const reconciledSuccessor = await getUnretiredGoalSuccessor(
    redis,
    sourcePostId,
  );
  if (reconciledSuccessor) {
    await cancelAutoCreateNextGoal(redis, sourcePostId);
    summary.skipped += 1;
    logDiagnostic("info", "auto_create_goal_suppressed", {
      workflow: "auto_create_next_goal",
      phase: "active_inventory",
      postId: sourcePostId,
      protectedPostId: reconciledSuccessor,
      reason: "active_classic_present",
    });
    return true;
  }
  const storedTerminal = await getStoredTerminalSubscriberGoalCreation(
    redis,
    operationId,
  );
  if (storedTerminal) {
    await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
    await cancelAutoCreateNextGoal(redis, sourcePostId);
    summary.skipped += 1;
    logDiagnostic("info", "auto_create_goal_recovery_stopped", {
      workflow: "auto_create_next_goal",
      phase: "creation_recovery",
      postId: storedTerminal.post.id,
      sourcePostId,
      outcome: storedTerminal.outcome,
      supersedingPostId: storedTerminal.supersedingPostId ?? "none",
      disposition: "source_cancelled",
    });
    return true;
  }
  return false;
}
