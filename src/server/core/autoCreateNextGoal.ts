import {
  getUnretiredGoalSuccessor,
  saveLiveGoalSuccessor,
} from "../data/postRetirementState";
import { hasUnreadableStoredGoal } from "../data/storedGoalReadability";
import {
  resetAutomaticGoalPrerequisiteRetry,
  AutomaticGoalPrerequisiteError,
} from "./automaticGoalRetry";
import { isKnownSubscriberCount } from "../utils/subscriberCount";
import type { ServerAppSettings } from "../settings";
import type { LinkId, RedditClient, RedisClient } from "../types";
import {
  cancelAutoCreateNextGoal,
  getAutoCreateNextGoalRunAt,
  getDueAutoCreateNextGoalPostIds,
  getSubGoalData,
  scheduleAutoCreateNextGoalReconciliation,
} from "../data/subGoalData";
import type { HighlightResult } from "../utils/communityHighlights";
import { getDefaultSubscriberGoal } from "../utils/numberUtils";
import {
  createSubscriberGoal,
  SubscriberGoalCreationInProgressError,
  SubscriberGoalCreationOutcomeUnknownError,
} from "./createSubscriberGoal";
import { getSubGoalPostMessages } from "../../shared/subGoalPostI18n";
import { PostTemporarilyUnavailableError } from "../utils/postStatus";
import { isLinkId } from "../types";
import {
  getPostUrl,
  notifyHighlightFailure,
  notifyHighlightFailureIncident,
} from "../utils/highlightFailureNotifications";
import { logDiagnostic } from "../../shared/diagnostics";
import { isCrosspostEligible } from "../utils/subredditSafety";
import {
  acquireCommunityGoalMutationLease,
  releaseCommunityGoalMutationLease,
  type CommunityGoalMutationLease,
} from "./communityGoalMutation";
import { leaseHolderFields } from "./communityGoalLeaseDiagnostics";
import {
  type AutoCreateNextGoalSummary,
  type AutoGoalRun,
  type AutoGoalAttempt,
  type SourceGoalData,
  type CurrentSubreddit,
  type GoalCreation,
  type BatchOutcome,
} from "./autoCreateNextGoalContext";
import {
  pauseRemovedSource,
  rescheduleExpectedWait,
  retryAfterAutoGoalFailure,
  recordUnresolvedSubmission,
} from "./autoCreateNextGoalRetry";
import {
  checkAutoGoalPrerequisites,
  checkSourcePostAvailability,
  checkSuccessorInventory,
} from "./autoCreateNextGoalPrerequisites";

export type { AutoCreateNextGoalSummary } from "./autoCreateNextGoalContext";

export const autoCreateNextGoalLockKeyPrefix = "auto_create_next_goal_v1_lock";
export { autoCreateNextGoalSuccessorsKey } from "../data/subGoalData";
const terminalRecoveryInventoryDelayMs = 60 * 1000;
const creationContentionRecheckDelayMs = 5 * 60 * 1000;
const onboardingSubscriberGoalStateKey = "onboarding_subscriber_goal_v4_state";

export async function processDueAutoCreateNextGoals({
  reddit,
  redis,
  appSettings,
  nowMs = Date.now(),
  mutationLease: existingMutationLease,
  canStart,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  nowMs?: number;
  mutationLease?: CommunityGoalMutationLease;
  canStart?: () => boolean;
}): Promise<AutoCreateNextGoalSummary> {
  const duePostIds = await getDueAutoCreateNextGoalPostIds(redis, nowMs);
  const summary: AutoCreateNextGoalSummary = {
    due: duePostIds.length,
    created: 0,
    skipped: 0,
    failed: 0,
    rescheduled: 0,
    exhausted: 0,
  };

  const run = { reddit, redis, appSettings, nowMs, summary, canStart };
  for (const sourcePostId of duePostIds) {
    if (canStart && !canStart()) break;
    const outcome = await processDueSource(
      run,
      sourcePostId,
      existingMutationLease,
    );
    if (outcome === "stop") break;
  }
  return summary;
}

async function processDueSource(
  run: AutoGoalRun,
  sourcePostId: string,
  existingMutationLease: CommunityGoalMutationLease | undefined,
): Promise<BatchOutcome> {
  const { redis, nowMs, summary } = run;
  const lockKey = `${autoCreateNextGoalLockKeyPrefix}:${sourcePostId}`;
  const attempt: AutoGoalAttempt = {
    ...run,
    sourcePostId,
    operationId: `auto-next:${sourcePostId}`,
    creationAttempted: false,
    creationFinished: false,
  };
  let mutationLease: CommunityGoalMutationLease | undefined;
  let acquiredMutationLease = false;
  try {
    if (!isLinkId(sourcePostId)) {
      summary.skipped += 1;
      await cancelAutoCreateNextGoal(redis, sourcePostId);
      console.info(
        `[autoCreateNextGoal] skipping inactive source post: sourcePostId=${sourcePostId} reason=invalid_post_id`,
      );
      return "continue";
    }

    mutationLease =
      existingMutationLease ??
      (await acquireCommunityGoalMutationLease(
        redis,
        nowMs,
        "auto_create_next_goal",
        (holder) =>
          logAutoGoalSkipped(
            sourcePostId,
            "community_lease_busy",
            leaseHolderFields(holder),
          ),
      ));
    if (!mutationLease) {
      // Leave scheduler state untouched so the same due work is retried.
      summary.skipped += 1;
      return "continue";
    }
    acquiredMutationLease = existingMutationLease === undefined;

    const currentRunAt = await getAutoCreateNextGoalRunAt(redis, sourcePostId);
    if (currentRunAt === undefined || currentRunAt > nowMs) {
      // The initial due list is only a snapshot. Another serialized worker
      // may have removed the source or moved it into retry backoff.
      summary.skipped += 1;
      logAutoGoalSkipped(sourcePostId, "not_due");
      return "continue";
    }
    attempt.scheduledAt = currentRunAt;

    // A pre-upgrade worker may still own the old source lock. New workers
    // serialize through the community lease and the creation operation lock.
    if (await redis.get(lockKey)) {
      summary.skipped += 1;
      logAutoGoalSkipped(sourcePostId, "legacy_source_lock");
      return "continue";
    }
    return await processLeasedSource(attempt, sourcePostId, mutationLease);
  } catch (error) {
    if (error instanceof PostTemporarilyUnavailableError) {
      await pauseRemovedSource(attempt, error);
    } else if (error instanceof SubscriberGoalCreationOutcomeUnknownError) {
      await recordUnresolvedSubmission(attempt, error);
    } else if (
      error instanceof SubscriberGoalCreationInProgressError ||
      (error instanceof Error &&
        error.cause instanceof SubscriberGoalCreationInProgressError)
    ) {
      await rescheduleExpectedWait(attempt, creationContentionRecheckDelayMs);
      summary.skipped += 1;
    } else {
      logDiagnostic(
        "error",
        "auto_create_goal_failed",
        {
          workflow: "auto_create_next_goal",
          phase: "create",
          postId: sourcePostId,
        },
        error,
      );
      await retryAfterAutoGoalFailure(attempt, error);
    }
    return "continue";
  } finally {
    if (mutationLease && acquiredMutationLease) {
      await releaseCommunityGoalMutationLease(redis, mutationLease);
    }
  }
}

// A skipped source stays due (R-W5-08); the line says why.
function logAutoGoalSkipped(
  sourcePostId: string,
  reason: "community_lease_busy" | "not_due" | "legacy_source_lock",
  holderFields?: ReturnType<typeof leaseHolderFields>,
): void {
  logDiagnostic("info", "auto_create_goal_skipped", {
    workflow: "auto_create_next_goal",
    phase: "due_check",
    postId: sourcePostId,
    reason,
    ...holderFields,
  });
}

async function processLeasedSource(
  attempt: AutoGoalAttempt,
  sourcePostId: LinkId,
  mutationLease: CommunityGoalMutationLease,
): Promise<BatchOutcome> {
  const sourceGoalData = await loadCompletedSourceGoal(attempt);
  if (!sourceGoalData) return "continue";
  const subreddit = await checkAutoGoalPrerequisites(attempt);
  if (!subreddit) return "continue";
  if (!(await checkSourcePostAvailability(attempt, sourcePostId)))
    return "continue";
  if (!(await checkSuccessorInventory(attempt, mutationLease)))
    return "continue";

  const creation = await createSuccessor(
    attempt,
    mutationLease,
    sourceGoalData,
    subreddit,
  );
  await persistSuccessor(attempt, sourceGoalData, subreddit, creation);
  return "stop";
}

async function loadCompletedSourceGoal(
  attempt: AutoGoalAttempt,
): Promise<SourceGoalData | undefined> {
  const { redis, sourcePostId, summary } = attempt;
  const [onboardingIntent, replacementSourcePostId, onboardingStatus] =
    await redis.hMGet(onboardingSubscriberGoalStateKey, [
      "intent",
      "replacementSourcePostId",
      "status",
    ]);
  if (
    onboardingIntent === "orphaned_completed_goal" &&
    replacementSourcePostId === sourcePostId &&
    onboardingStatus !== "complete"
  ) {
    await cancelAutoCreateNextGoal(redis, sourcePostId);
    summary.skipped += 1;
    logDiagnostic("info", "auto_create_goal_suppressed", {
      workflow: "auto_create_next_goal",
      phase: "onboarding_takeover",
      postId: sourcePostId,
      reason: "orphaned_goal_onboarding_active",
    });
    return;
  }

  const existingSuccessor = await getUnretiredGoalSuccessor(
    redis,
    sourcePostId,
  );
  if (existingSuccessor) {
    summary.skipped += 1;
    await cancelAutoCreateNextGoal(redis, sourcePostId);
    return;
  }

  const sourceGoalData = await getSubGoalData(redis, sourcePostId);
  attempt.language = sourceGoalData.language;
  if (!sourceGoalData.goal || !sourceGoalData.completedTime) {
    // A stored value that doesn't parse is unreadable, not absent: keep the
    // due item and defer through the prerequisite retry (03A, R-W5-07).
    await deferOnUnreadableSourceGoal(redis, sourcePostId, sourceGoalData);
    summary.skipped += 1;
    await cancelAutoCreateNextGoal(redis, sourcePostId);
    logDiagnostic("warn", "auto_create_goal_cancelled", {
      workflow: "auto_create_next_goal",
      phase: "source_goal",
      postId: sourcePostId,
      reason: !sourceGoalData.goal
        ? "source_goal_missing"
        : "completed_time_missing",
      record: "R-W5-07",
    });
    return;
  }
  return sourceGoalData;
}

async function deferOnUnreadableSourceGoal(
  redis: RedisClient,
  sourcePostId: string,
  sourceGoalData: SourceGoalData,
): Promise<void> {
  if (!(await hasUnreadableStoredGoal(redis, sourcePostId, sourceGoalData)))
    return;
  logDiagnostic("warn", "auto_create_goal_deferred", {
    workflow: "auto_create_next_goal",
    phase: "source_goal",
    postId: sourcePostId,
    reason: "source_goal_unreadable",
    record: "R-W5-07",
  });
  throw new AutomaticGoalPrerequisiteError(
    new Error("Stored source goal could not be read."),
  );
}

async function createSuccessor(
  attempt: AutoGoalAttempt,
  mutationLease: CommunityGoalMutationLease,
  sourceGoalData: SourceGoalData,
  subreddit: CurrentSubreddit,
): Promise<GoalCreation> {
  const { reddit, redis, appSettings, operationId, nowMs } = attempt;
  const subredditDisplayName =
    sourceGoalData.subredditDisplayName ?? subreddit.name;
  const messages = getSubGoalPostMessages(sourceGoalData.language);
  const crosspost = isCrosspostEligible(subreddit, appSettings.promoSubreddit);

  // Never persist a target computed from an unusable count (03A, D16). The
  // existing prerequisite retry defers the successor instead.
  if (!isKnownSubscriberCount(subreddit.numberOfSubscribers))
    throw new AutomaticGoalPrerequisiteError(
      new Error("Subscriber count is unavailable."),
    );
  attempt.creationAttempted = true;
  const creation = await createSubscriberGoal({
    reddit,
    redis,
    appSettings,
    options: {
      title: messages.defaultPostTitle({
        subredditName: subredditDisplayName,
      }),
      goal: getDefaultSubscriberGoal(subreddit.numberOfSubscribers),
      subredditDisplayName,
      crosspost,
      colorTheme: sourceGoalData.colorTheme,
      postHeight: sourceGoalData.postHeight,
      autoCreateNextGoal: true,
      language: sourceGoalData.language,
      afterSubscribeAction: sourceGoalData.afterSubscribeAction,
      ...(sourceGoalData.afterSubscribePreset
        ? { afterSubscribePreset: sourceGoalData.afterSubscribePreset }
        : {}),
      cancelPendingAutoCreateGoals: false,
      automaticPermissionCheck: true,
      operationId,
      reconciliationContext: "automatic_successor",
      mutationLease,
      reconciliationNowMs: nowMs,
      ...(attempt.canStart
        ? { canStartSubmissionReconciliation: attempt.canStart }
        : {}),
    },
  });
  attempt.creationFinished = true;
  return creation;
}

async function persistSuccessor(
  attempt: AutoGoalAttempt,
  sourceGoalData: SourceGoalData,
  subreddit: CurrentSubreddit,
  creation: GoalCreation,
): Promise<void> {
  const { redis, sourcePostId, operationId, nowMs, summary } = attempt;
  await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
  if (creation.outcome === "superseded" || creation.outcome === "retired") {
    // Give inventory one more chance to adopt an active successor.
    await scheduleAutoCreateNextGoalReconciliation(
      redis,
      sourcePostId,
      nowMs + terminalRecoveryInventoryDelayMs,
    );
    summary.skipped += 1;
    summary.rescheduled += 1;
    logDiagnostic("info", "auto_create_goal_recovery_stopped", {
      workflow: "auto_create_next_goal",
      phase: "creation_recovery",
      postId: creation.post.id,
      sourcePostId,
      outcome: creation.outcome,
      supersedingPostId: creation.supersedingPostId ?? "none",
      disposition: "inventory_recheck_scheduled",
    });
    return;
  }
  const { post, highlightResult } = creation;
  if (highlightResult.issues.length > 0) {
    await reportDegradedSuccessorHighlight(
      attempt,
      sourceGoalData,
      subreddit,
      post,
      highlightResult,
    );
  }
  if (!(await saveLiveGoalSuccessor(redis, sourcePostId, post.id))) {
    summary.skipped += 1;
    return;
  }
  try {
    await cancelAutoCreateNextGoal(redis, sourcePostId);
  } catch (cancelError) {
    logDiagnostic(
      "error",
      "auto_create_cleanup_failed",
      {
        workflow: "auto_create_next_goal",
        phase: "cancel_source",
        postId: sourcePostId,
      },
      cancelError,
    );
  }
  summary.created += 1;
  return;
}

async function reportDegradedSuccessorHighlight(
  attempt: AutoGoalAttempt,
  sourceGoalData: SourceGoalData,
  subreddit: CurrentSubreddit,
  post: GoalCreation["post"],
  highlightResult: HighlightResult,
): Promise<void> {
  const { reddit, redis, nowMs } = attempt;
  logDiagnostic("warn", "auto_create_goal_degraded", {
    workflow: "auto_create_next_goal",
    phase: "highlight",
    postId: post.id,
    failureCategories: highlightResult.issues
      .map(({ category }) => category)
      .join(","),
    capacityOutcome: highlightResult.capacityOutcome,
    cleanupOutcome: highlightResult.cleanupOutcome,
    rollbackOutcome: highlightResult.rollbackOutcome,
  });
  const notification = {
    reddit,
    subredditId: subreddit.id,
    subredditName: subreddit.name,
    postTitle: post.title,
    postUrl: getPostUrl(post),
    errorMessage: highlightResult.errorMessage,
    highlightResult,
    language: sourceGoalData.language,
  };
  if (
    highlightResult.issues.some(({ category }) => category === "permission")
  ) {
    // Creation already queued highlight repair. A busy notice stays due there.
    await notifyHighlightFailureIncident({
      ...notification,
      redis,
      postId: post.id,
      result: highlightResult,
      nowMs,
    });
  } else {
    await notifyHighlightFailure(notification);
  }
}
