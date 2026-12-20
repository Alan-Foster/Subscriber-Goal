import { saveLiveGoalSuccessor } from "../data/postRetirementState";
import {
  getOnboardingEligibility,
  type OnboardingEligibility,
} from "./onboardingEligibility";
import {
  readOnboardingGoalState,
  type OnboardingSubscriberGoalState,
  type OnboardingSubscriberGoalSummary,
  saveOnboardingState,
  isExpectedCompletedReplacement,
} from "./onboardingGoalState";
import { resetAutomaticGoalPrerequisiteRetry } from "./automaticGoalRetry";
import {
  createDefaultAfterSubscribeAction,
  defaultAfterSubscribeColorTheme,
  getDefaultAfterSubscribePreset,
} from "../../shared/afterSubscribeAction";
import {
  getAfterSubscribePresetMessages,
  getSubGoalPostMessages,
  resolveSubGoalLanguage,
} from "../../shared/subGoalPostI18n";
import { logDiagnostic } from "../../shared/diagnostics";
import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import { getDefaultSubscriberGoal } from "../utils/numberUtils";
import { isCrosspostEligible, isNsfwOrUnknown } from "../utils/subredditSafety";
import {
  clearHighlightFailureIncident,
  getPostUrl,
  notifyHighlightFailureIncident,
} from "../utils/highlightFailureNotifications";
import { cancelAutoCreateNextGoal } from "../data/subGoalData";
import { createSubscriberGoal } from "./createSubscriberGoal";
import { checkAppAccountHealth } from "./appAccountHealth";
import { reconcileCompletedGoal } from "./completedGoalReconciliation";
import { isAutomaticGoalEligibilityUncertain } from "./automaticGoalEligibility";
import { onboardingMinimumSubscriberCount } from "./onboardingConfig";
import type { CommunityGoalMutationLease } from "./communityGoalMutation";
import {
  type OnboardingDetectionDiagnostics,
  formatDetectionDiagnostics,
} from "./goalDiscovery";
import {
  emptyHighlightEnsuranceResult,
  ensureExistingSubscriberGoalHighlighted,
} from "./highlightReconciliation";
import { deferOnUnknownGoalIdentity } from "./legacyGoalIdentity";
import {
  logOnboardingPaused,
  unknownSubscriberCountReason,
} from "./onboardingDecisionLogs";
import { deferOnboardingCreationPrerequisite } from "./onboardingGoalFailure";

export const onboardingTinySubscriberThreshold = 1_000_000;

export type OnboardingCreationWork = {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  nowMs: number;
  automationEnabled: boolean;
  canStart: (() => boolean) | undefined;
  mutationLease: CommunityGoalMutationLease;
};

export type OnboardingCreationProgress = {
  inspected: OnboardingDetectionDiagnostics;
  activeState: OnboardingSubscriberGoalState;
  creationAttempted: boolean;
  creationFinished: boolean;
  notificationLanguage: unknown;
  /** R-W5-11: the eligible count this run read, for the ending log only. */
  observedSubscriberCount?: number;
};

type OnboardingCreationSubreddit = Awaited<
  ReturnType<RedditClient["getCurrentSubreddit"]>
>;

function deferUnreadableCreationState(
  progress: OnboardingCreationProgress,
  reason: NonNullable<OnboardingSubscriberGoalSummary["stateFailureReason"]>,
  error?: unknown,
): OnboardingSubscriberGoalSummary {
  logDiagnostic(
    "warn",
    "onboarding_goal_creation_deferred",
    {
      workflow: "onboarding_subscriber_goal",
      phase: "creation_reload",
      reason,
      operationId: progress.activeState.operationId,
    },
    error,
  );
  return {
    status: "failed",
    stateFailureReason: reason,
    ...progress.inspected,
  };
}

export async function runOnboardingCreation(
  work: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
): Promise<OnboardingSubscriberGoalSummary> {
  const { reddit, redis, nowMs, automationEnabled } = work;
  const base = progress.inspected;
  let loaded: Awaited<ReturnType<typeof readOnboardingGoalState>>;
  try {
    loaded = await readOnboardingGoalState(redis);
  } catch (error) {
    // diagnostic-allow-silent: deferUnreadableCreationState logs the read error.
    // Without a confirmed reload, the earlier snapshot cannot be used to write retry state.
    return deferUnreadableCreationState(progress, "state_read_failed", error);
  }
  const { state: reloaded, malformed } = loaded;
  if (!reloaded)
    return deferUnreadableCreationState(
      progress,
      malformed ? "state_unparseable" : "state_missing_on_reload",
    );
  if (reloaded.status === "complete") return { status: "complete", ...base };
  if (
    reloaded.status === "awaiting_warning" ||
    reloaded.nextRunAt === undefined ||
    nowMs < reloaded.nextRunAt
  ) {
    return { status: "not_due", ...base };
  }
  progress.activeState = reloaded;
  console.info(
    `[onboardingSubscriberGoal] starting check: source=${reloaded.lifecycleSource} nextRunAt=${reloaded.nextRunAt} creationStaggerMinutes=${reloaded.creationStaggerMinutes} operationId=${reloaded.operationId} status=${reloaded.status}`,
  );
  await saveOnboardingState(redis, {
    ...reloaded,
    status: "processing",
    startedAt: nowMs,
  });
  if (reloaded.status === "processing") {
    logDiagnostic("info", "onboarding_goal_processing_resumed", {
      workflow: "onboarding_subscriber_goal",
      phase: "creation_check",
      lifecycleSource: reloaded.lifecycleSource,
      operationId: reloaded.operationId,
      attempts: reloaded.attempts,
    });
  }

  if (!automationEnabled) {
    logOnboardingPaused("onboarding_subscriber_goal", "creation_check");
    await saveOnboardingState(redis, {
      ...reloaded,
      status: "pending",
      pausedAt: nowMs,
    });
    return { status: "paused", ...base };
  }

  let subreddit = await reddit.getCurrentSubreddit();
  progress.notificationLanguage = subreddit.language;
  const eligibility = await checkOnboardingCreationEligibility(
    work,
    progress,
    subreddit,
    "eligibility",
  );
  if (eligibility) return eligibility;
  const health = await checkAppAccountHealth({
    reddit,
    redis,
    subredditName: subreddit.name,
    subredditId: subreddit.id,
    language: subreddit.language,
    notify: false,
    scheduleUnknownRetry: false,
    nowMs,
  });
  if (!health.healthy || health.status !== "healthy") {
    const exhausted = await deferOnboardingCreationPrerequisite(
      work,
      progress,
      "Subscriber Goal lacks verified Manage Posts permission.",
      `app_account_${health.status}`,
    );
    return { status: exhausted ? "complete" : "failed", ...progress.inspected };
  }

  const existing = await checkOnboardingCreationHighlights(
    work,
    progress,
    false,
  );
  if (existing) return existing;
  if (!automationEnabled) {
    logOnboardingPaused("onboarding_subscriber_goal", "creation_check");
    await saveOnboardingState(redis, {
      ...reloaded,
      status: "pending",
      pausedAt: nowMs,
    });
    return { status: "paused", ...progress.inspected };
  }
  subreddit = await reddit.getCurrentSubreddit();
  const creationEligibility = await checkOnboardingCreationEligibility(
    work,
    progress,
    subreddit,
    "pre_create_eligibility",
  );
  if (creationEligibility) return creationEligibility;
  const finalExisting = await checkOnboardingCreationHighlights(
    work,
    progress,
    true,
  );
  if (finalExisting) return finalExisting;
  return createOnboardingGoal(work, progress, subreddit);
}

async function checkOnboardingCreationEligibility(
  work: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
  subreddit: OnboardingCreationSubreddit,
  phase: "eligibility" | "pre_create_eligibility",
): Promise<OnboardingSubscriberGoalSummary | undefined> {
  const { redis, nowMs } = work;
  const reloaded = progress.activeState;
  const report = (eligibility: OnboardingEligibility) => {
    logDiagnostic("info", "onboarding_eligibility_checked", {
      workflow: "onboarding_subscriber_goal",
      phase,
      lifecycleSource: reloaded.lifecycleSource,
      operationId: reloaded.operationId,
      subscriberCount: eligibility.subscriberCount,
      minimumSubscriberCount: onboardingMinimumSubscriberCount,
      subredditType: eligibility.subredditType,
      isSfw: eligibility.isSfw,
      safetyStatus: eligibility.safetyStatus,
      eligible: eligibility.eligible,
      reason: eligibility.reason ?? "none",
    });
  };
  const eligibility = getOnboardingEligibility(subreddit);
  if (phase === "eligibility") report(eligibility);
  if (!eligibility.eligible) {
    if (
      !eligibility.subscriberCountKnown ||
      (eligibility.reason !== "subscriber_count" &&
        isAutomaticGoalEligibilityUncertain(eligibility))
    ) {
      const exhausted = await deferOnboardingCreationPrerequisite(
        work,
        progress,
        undefined,
        eligibility.subscriberCountKnown
          ? `eligibility_${eligibility.reason ?? "uncertain"}`
          : unknownSubscriberCountReason(eligibility.subscriberCount),
      );
      return {
        status: exhausted ? "complete" : "failed",
        ...progress.inspected,
      };
    }
    await saveOnboardingState(redis, {
      ...reloaded,
      status: "complete",
      completedAt: nowMs,
      resultStatus: "ineligible",
      eligibilitySubscriberCount: eligibility.subscriberCount,
      ...(eligibility.reason
        ? { ineligibilityReason: eligibility.reason }
        : {}),
    });
    if (phase === "pre_create_eligibility") report(eligibility);
    return {
      status: "ineligible",
      lifecycleSource: reloaded.lifecycleSource,
      creationStaggerMinutes: reloaded.creationStaggerMinutes,
      eligibilitySubscriberCount: eligibility.subscriberCount,
      ...progress.inspected,
    };
  }

  progress.observedSubscriberCount = eligibility.subscriberCount;
  return undefined;
}

/** A creation-check ending, logged with the count this run already read. */
function saveCreationEnding(
  redis: RedisClient,
  progress: OnboardingCreationProgress,
  state: OnboardingSubscriberGoalState,
): Promise<void> {
  return saveOnboardingState(redis, state, undefined, {
    subscriberCount: progress.observedSubscriberCount,
  });
}

async function checkOnboardingCreationHighlights(
  work: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
  finalCheck: boolean,
): Promise<OnboardingSubscriberGoalSummary | undefined> {
  const { reddit, redis, appSettings, nowMs, mutationLease } = work;
  const reloaded = progress.activeState;
  const reconcilingSubmission =
    reloaded.resultStatus === "submission_reconciliation_pending";
  const existing = reconcilingSubmission
    ? emptyHighlightEnsuranceResult()
    : await ensureExistingSubscriberGoalHighlighted({
        reddit,
        redis,
        nowMs,
        notifyOnFailure: true,
        mutationLease,
        reconciliationContext: "onboarding",
      });
  progress.inspected = {
    registeredInspected: existing.registeredInspected,
    trackedInspected: existing.trackedInspected,
    queuedInspected: existing.queuedInspected,
    persistedInspected: existing.persistedInspected,
    highlightedInspected: existing.highlightedInspected,
    searchInspected: existing.searchInspected,
    recentInspected: existing.recentInspected,
    validated: existing.validated,
    stalePruned: existing.stalePruned,
    failed: existing.failed,
  };
  const exhausted = await deferOnUnknownGoalIdentity(
    existing,
    reloaded.operationId,
    (reason) =>
      deferOnboardingCreationPrerequisite(work, progress, undefined, reason),
  );
  if (exhausted !== undefined)
    return { status: exhausted ? "complete" : "failed", ...progress.inspected };
  if (
    existing.status === "completed" &&
    existing.postId &&
    existing.source &&
    reloaded.intent === "orphaned_completed_goal" &&
    !isExpectedCompletedReplacement(reloaded, existing.postId)
  ) {
    await saveCreationEnding(redis, progress, {
      ...reloaded,
      status: "complete",
      completedAt: nowMs,
      postId: existing.postId,
      existingSource: existing.source,
      resultStatus: "completed_no_recovery",
    });
    return {
      status: "existing",
      postId: existing.postId,
      existingSource: existing.source,
      lifecycleSource: reloaded.lifecycleSource,
      ...progress.inspected,
    };
  }
  if (
    existing.status === "completed" &&
    existing.postId &&
    existing.source &&
    existing.completedTime &&
    !isExpectedCompletedReplacement(reloaded, existing.postId)
  ) {
    const completed = await reconcileCompletedGoal({
      reddit,
      redis,
      appSettings,
      lifecycleSource: reloaded.lifecycleSource,
      sourcePostId: existing.postId,
      completedTime: existing.completedTime,
      autoCreateNextGoal: existing.autoCreateNextGoal ?? false,
      nowMs,
      mutationLease,
    });
    const terminalPostId = completed.successorPostId ?? existing.postId;
    await saveCreationEnding(redis, progress, {
      ...reloaded,
      status: "complete",
      completedAt: nowMs,
      postId: terminalPostId,
      existingSource: existing.source,
      resultStatus: completed.outcome,
    });
    return {
      status: "existing",
      postId: terminalPostId,
      existingSource: existing.source,
      lifecycleSource: reloaded.lifecycleSource,
      ...progress.inspected,
    };
  }
  if (
    existing.status !== "missing" &&
    existing.postId &&
    !isExpectedCompletedReplacement(reloaded, existing.postId)
  ) {
    await saveCreationEnding(redis, progress, {
      ...reloaded,
      status: "complete",
      completedAt: nowMs,
      postId: existing.postId,
      existingSource: existing.source!,
      resultStatus:
        existing.status === "existing"
          ? "existing"
          : "existing_not_highlighted",
      ...(existing.errorMessage ? { errorMessage: existing.errorMessage } : {}),
    });
    if (finalCheck) {
      logDiagnostic("info", "onboarding_goal_creation_suppressed", {
        workflow: "onboarding_subscriber_goal",
        phase: "pre_create_duplicate_check",
        lifecycleSource: reloaded.lifecycleSource,
        operationId: reloaded.operationId,
        postId: existing.postId,
        existingSource: existing.source!,
        isHighlighted: existing.selectedWasAlreadyHighlighted ?? false,
      });
    } else {
      console.info(
        `[onboardingSubscriberGoal] complete: status=${existing.status} existingSource=${existing.source} postId=${existing.postId} source=${reloaded.lifecycleSource} creationStaggerMinutes=${reloaded.creationStaggerMinutes} ${formatDetectionDiagnostics(progress.inspected)}`,
      );
    }
    return {
      status: "existing",
      postId: existing.postId,
      existingSource: existing.source!,
      lifecycleSource: reloaded.lifecycleSource,
      ...progress.inspected,
    };
  }

  return undefined;
}

async function createOnboardingGoal(
  work: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
  subreddit: OnboardingCreationSubreddit,
): Promise<OnboardingSubscriberGoalSummary> {
  const { reddit, redis, appSettings, nowMs, mutationLease, canStart } = work;
  if (canStart && !canStart())
    return { status: "not_due", ...progress.inspected };
  const reloaded = progress.activeState;
  const crosspost = isCrosspostEligible(subreddit, appSettings.promoSubreddit);
  const useTinyPost =
    subreddit.numberOfSubscribers > onboardingTinySubscriberThreshold;
  const language = resolveSubGoalLanguage(subreddit.language);
  const messages = getSubGoalPostMessages(language);
  const afterSubscribePreset = getDefaultAfterSubscribePreset(
    subreddit.type,
    isNsfwOrUnknown(subreddit.nsfw),
  );
  logDiagnostic("info", "onboarding_goal_creation_started", {
    workflow: "onboarding_subscriber_goal",
    phase: "post_creation",
    lifecycleSource: reloaded.lifecycleSource,
    operationId: reloaded.operationId,
    scheduledRunAt: reloaded.nextRunAt,
    startedAt: nowMs,
    startedAtIso: new Date(nowMs).toISOString(),
  });
  progress.creationAttempted = true;
  const creation = await createSubscriberGoal({
    reddit,
    redis,
    appSettings,
    options: {
      title: messages.defaultPostTitle({ subredditName: subreddit.name }),
      ...(useTinyPost
        ? {}
        : { goal: getDefaultSubscriberGoal(subreddit.numberOfSubscribers) }),
      subredditDisplayName: subreddit.name,
      crosspost,
      colorTheme: "red",
      postHeight: useTinyPost ? "tiny" : "regular",
      autoCreateNextGoal: !useTinyPost,
      language,
      afterSubscribeAction:
        afterSubscribePreset === "newest-post"
          ? {
              type: "newest-post",
              buttonText:
                getAfterSubscribePresetMessages(language)
                  .viewMostRecentPostToday,
              colorTheme: defaultAfterSubscribeColorTheme,
            }
          : createDefaultAfterSubscribeAction({
              language,
              subredditName: subreddit.name,
              subredditType: subreddit.type,
            }),
      afterSubscribePreset,
      operationId: reloaded.operationId,
      automaticPermissionCheck: true,
      reconciliationContext: "onboarding",
      mutationLease,
      reconciliationNowMs: nowMs,
      ...(canStart ? { canStartSubmissionReconciliation: canStart } : {}),
    },
  });
  progress.creationFinished = true;
  return recordOnboardingCreation(
    work,
    progress,
    creation,
    subreddit,
    language,
  );
}

async function recordOnboardingCreation(
  { reddit, redis, nowMs }: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
  creation: Awaited<ReturnType<typeof createSubscriberGoal>>,
  subreddit: OnboardingCreationSubreddit,
  language: ReturnType<typeof resolveSubGoalLanguage>,
): Promise<OnboardingSubscriberGoalSummary> {
  const reloaded = progress.activeState;
  await resetAutomaticGoalPrerequisiteRetry(redis, reloaded.operationId);
  if (creation.outcome === "superseded" || creation.outcome === "retired") {
    const resolvedPostId = creation.supersedingPostId ?? creation.post.id;
    await saveOnboardingState(redis, {
      ...reloaded,
      status: "complete",
      completedAt: nowMs,
      postId: resolvedPostId,
      resultStatus: "existing",
    });
    logDiagnostic("info", "onboarding_goal_recovery_stopped", {
      workflow: "onboarding_subscriber_goal",
      phase: "creation_recovery",
      operationId: reloaded.operationId,
      postId: creation.post.id,
      outcome: creation.outcome,
      supersedingPostId: creation.supersedingPostId ?? "none",
    });
    return {
      status: "complete",
      postId: resolvedPostId,
      lifecycleSource: reloaded.lifecycleSource,
      ...progress.inspected,
    };
  }
  const { post, highlightResult } = creation;
  const sourcePostId = reloaded.replacementSourcePostId;
  if (
    sourcePostId &&
    (await saveLiveGoalSuccessor(redis, sourcePostId, post.id))
  )
    await cancelAutoCreateNextGoal(redis, sourcePostId);
  if (highlightResult.issues.length > 0) {
    try {
      // Creation already queued highlight repair for the outstanding issue.
      await notifyHighlightFailureIncident({
        reddit,
        redis,
        postId: post.id,
        result: highlightResult,
        subredditId: subreddit.id,
        subredditName: subreddit.name,
        postTitle: post.title,
        postUrl: getPostUrl(post),
        errorMessage: highlightResult.errorMessage,
        highlightResult,
        language,
      });
    } catch (notificationError) {
      logDiagnostic(
        "warn",
        "onboarding_goal_notification_failed",
        {
          workflow: "onboarding_subscriber_goal",
          phase: "highlight_notification",
          postId: post.id,
        },
        notificationError,
      );
    }
  } else {
    await clearHighlightFailureIncident(redis, post.id);
  }
  await saveOnboardingState(redis, {
    ...reloaded,
    status: "complete",
    completedAt: nowMs,
    postId: post.id,
    resultStatus:
      highlightResult.status === "highlighted"
        ? "created"
        : "created_not_highlighted",
  });
  logDiagnostic("info", "onboarding_goal_created", {
    workflow: "onboarding_subscriber_goal",
    phase: "complete",
    lifecycleSource: reloaded.lifecycleSource,
    operationId: reloaded.operationId,
    postId: post.id,
    highlightStatus: highlightResult.status,
    completedAt: nowMs,
    completedAtIso: new Date(nowMs).toISOString(),
  });
  console.info(
    `[onboardingSubscriberGoal] complete: status=created postId=${post.id} source=${reloaded.lifecycleSource} creationStaggerMinutes=${reloaded.creationStaggerMinutes} ${formatDetectionDiagnostics(progress.inspected)}`,
  );
  return {
    status: "created",
    postId: post.id,
    lifecycleSource: progress.activeState.lifecycleSource,
    ...progress.inspected,
  };
}
