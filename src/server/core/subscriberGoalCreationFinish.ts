import { saveLiveGoalSuccessor } from "../data/postRetirementState";
import type { RedisClient } from "../types";
import { isLinkId } from "../types";
import {
  cancelAutoCreateNextGoal,
  getSubredditDisplayNameForPost,
  setSubredditDisplayNameForPost,
} from "../data/subGoalData";
import { getQueuedUpdates, getTrackedPosts } from "../data/updaterData";
import {
  createFailedHighlightResult,
  isCapacityOnlyHighlightFailure,
  highlightAndVerifyPost,
  highlightVerificationIntervalMs,
  highlightVerificationMaxWaitMs,
  type HighlightResult,
} from "../utils/communityHighlights";
import { toErrorMessage } from "../utils/crosspostLogs";
import { logDiagnostic } from "../../shared/diagnostics";
import { checkAppAccountHealth } from "./appAccountHealth";
import { saveCanonicalGoalPointer } from "../data/highlightManagement";
import {
  recurringHighlightRepairIntervalMs,
  scheduleHighlightRepair,
} from "../data/highlightRepair";
import { clearHighlightContradictionIncident } from "../data/highlightContradiction";
import {
  type CreateSubscriberGoalOptions,
  type GoalPost,
  type CreationSubreddit,
  type GoalCreationInput,
  type GoalCreationRecoveryHooks,
  budgetedCreationStepBlocker,
  deferBudgetedCreationStep,
} from "./subscriberGoalCreationModel";

// The steps that finish a goal creation after its post is submitted and
// registered: update older goal posts, approve and highlight the new post,
// and record the highlight outcome. Moved from subscriberGoalCreationSteps.ts
// unchanged.

// Leaves most of the 30-second request for approval and highlighting, which
// run after this best-effort backfill.
export const displayNameBackfillBudgetMs = 5_000;

export async function updateOlderGoalPosts(
  { reddit, redis, options }: GoalCreationInput,
  subreddit: CreationSubreddit,
  post: GoalPost,
  existingClassicGoalPostIds: Array<GoalPost["id"]>,
  isCompactActionPost: boolean,
  recovery?: GoalCreationRecoveryHooks,
): Promise<void> {
  if (!isCompactActionPost) {
    for (const olderPostId of existingClassicGoalPostIds) {
      if (olderPostId === post.id) continue;
      if (await saveLiveGoalSuccessor(redis, olderPostId, post.id))
        await cancelAutoCreateNextGoal(redis, olderPostId);
    }
  }

  // #396: the inventory reads are optional work too; skip them when the
  // finishing reserve no longer fits.
  if (
    !recovery?.recoveredPost &&
    deferBudgetedCreationStep(options, "goal_backfill_deferred", {
      phase: "display_name_backfill",
      postId: post.id,
      attempted: 0,
    })
  )
    return;
  const trackedPosts = recovery?.recoveredPost
    ? []
    : await getTrackedPosts(redis);
  const queuedPosts = recovery?.recoveredPost
    ? []
    : await getQueuedUpdates(redis);
  const activePostIds = [...new Set([...trackedPosts, ...queuedPosts])];
  const backfillDeadlineMs = Date.now() + displayNameBackfillBudgetMs;
  for (const [index, activePostId] of activePostIds.entries()) {
    // #396: the request deadline can end the backfill before its own cap.
    const reason =
      Date.now() >= backfillDeadlineMs
        ? "budget_exhausted"
        : budgetedCreationStepBlocker(options);
    if (reason) {
      // The rest stay tracked and are backfilled by the next creation.
      logDiagnostic("info", "goal_backfill_deferred", {
        workflow: "create_subscriber_goal",
        phase: "display_name_backfill",
        postId: post.id,
        attempted: index,
        deferred: activePostIds.length - index,
        reason,
      });
      break;
    }
    if (!isLinkId(activePostId)) {
      continue;
    }
    try {
      // #357: a keyed read skips posts that already show this name, so only
      // posts that need the change cost a Reddit lookup.
      const storedName = await getSubredditDisplayNameForPost(
        redis,
        activePostId,
      );
      if (storedName === options.subredditDisplayName) continue;
      const activePost = await reddit.getPostById(activePostId);
      if (activePost.subredditId !== subreddit.id) {
        continue;
      }
      await setSubredditDisplayNameForPost(
        redis,
        activePostId,
        options.subredditDisplayName,
        new Date(),
      );
    } catch (backfillError) {
      logDiagnostic(
        "warn",
        "goal_backfill_failed",
        {
          workflow: "create_subscriber_goal",
          phase: "display_name_backfill",
          postId: activePostId,
        },
        backfillError,
      );
    }
  }
}

export async function approveAndHighlightGoal(
  { reddit, redis, options }: GoalCreationInput,
  subreddit: CreationSubreddit,
  post: GoalPost,
  existingClassicGoalPostIds: Array<GoalPost["id"]>,
  isCompactActionPost: boolean,
): Promise<HighlightResult> {
  await post.approve();
  let highlightResult: HighlightResult;
  try {
    const highlightHealth = await checkAppAccountHealth({
      reddit,
      redis,
      subredditName: subreddit.name,
      subredditId: subreddit.id,
      language: options.language,
      notify: false,
    });
    highlightResult =
      highlightHealth.healthy && highlightHealth.status === "healthy"
        ? await highlightAndVerifyPost(reddit, subreddit, post, {
            maxWaitMs:
              options.highlightVerification?.maxWaitMs ??
              highlightVerificationMaxWaitMs,
            intervalMs:
              options.highlightVerification?.intervalMs ??
              highlightVerificationIntervalMs,
            ...(!isCompactActionPost
              ? { removableManagedPostIds: existingClassicGoalPostIds }
              : {}),
          })
        : createFailedHighlightResult(
            post.id,
            "permission",
            "Manage Posts permission could not be verified, so no Community Highlight changes were attempted.",
          );
  } catch (error) {
    const errorMessage = toErrorMessage(error);
    logDiagnostic(
      "warn",
      "highlight_operation_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "replacement",
        postId: post.id,
      },
      error,
    );
    highlightResult = createFailedHighlightResult(
      post.id,
      "write",
      errorMessage,
    );
  }
  return highlightResult;
}

export async function recordCreationHighlightOutcome(
  redis: RedisClient,
  options: CreateSubscriberGoalOptions,
  post: GoalPost,
  highlightResult: HighlightResult,
  isCompactActionPost: boolean,
): Promise<void> {
  if (!isCompactActionPost && highlightResult.issues.length === 0) {
    await saveCanonicalGoalPointer(redis, {
      canonicalPostId: post.id,
      reconciledAt: Date.now(),
    });
    await clearHighlightContradictionIncident(redis);
  } else if (highlightResult.issues.length > 0) {
    const capacityOnly =
      options.automaticPermissionCheck &&
      isCapacityOnlyHighlightFailure(highlightResult);
    await scheduleHighlightRepair(redis, {
      delayMs: capacityOnly
        ? recurringHighlightRepairIntervalMs
        : 5 * 60 * 1000,
      force: !capacityOnly,
      reason: `${options.reconciliationContext ?? "manual_creation"}_highlight_degraded`,
      targetPostId: post.id,
    });
  }
}
