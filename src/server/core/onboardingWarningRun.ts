import type { markOnboardingReminderIneligible } from "./onboardingWarning";
import { deferOnUnknownGoalIdentity } from "./legacyGoalIdentity";
import { readOnboardingWarningFields } from "./onboardingState";
import type { CommunityGoalMutationLease } from "./communityGoalMutation";
import {
  logOnboardingPaused,
  unknownSubscriberCountReason,
} from "./onboardingDecisionLogs";
import { isAutomaticGoalEligibilityUncertain } from "./automaticGoalEligibility";
import type { RedditClient, RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  getOnboardingEligibility,
  isExpectedCompletedReplacement,
  getOnboardingSubscriberGoalState,
  onboardingMinimumSubscriberCount,
  saveOnboardingState,
  selectOnboardingGoalStaggerMinutes,
} from "./onboardingSubscriberGoal";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import type { OnboardingDetectionDiagnostics } from "./goalDiscovery";
import { reconcileCompletedGoal } from "./completedGoalReconciliation";
import { checkAppAccountHealth } from "./appAccountHealth";
import {
  onboardingReminderStaggerMaxMinutes,
  onboardingReminderStaggerMinMinutes,
} from "./onboardingConfig";
import {
  parseOnboardingReminderState,
  saveOnboardingReminderState,
  serializeOnboardingReminderState,
  type OnboardingReminderState,
  type OnboardingReminderSummary,
} from "./onboardingReminderState";
import {
  reconcileCompletedReminder,
  deferWarningPrerequisite,
  dispatchOnboardingWarning,
  formatReminderDiagnostics,
} from "./onboardingWarningFailure";

function isUpgradeOnboardingIntent(
  state:
    Awaited<ReturnType<typeof getOnboardingSubscriberGoalState>> | undefined,
): boolean {
  return Boolean(
    state?.lifecycleSource === "upgrade" &&
    (state.intent === "missing_goal" ||
      state.intent === "orphaned_completed_goal"),
  );
}

export function selectOnboardingReminderStaggerMinutes(
  randomValue = Math.random(),
): number {
  const normalized = Math.min(Math.max(randomValue, 0), 1 - Number.EPSILON);
  return (
    Math.floor(
      normalized *
        (onboardingReminderStaggerMaxMinutes -
          onboardingReminderStaggerMinMinutes +
          1),
    ) + onboardingReminderStaggerMinMinutes
  );
}

export type WarningWork = {
  reddit: RedditClient;
  redis: RedisClient;
  nowMs: number;
  automationEnabled: boolean;
  canStart: (() => boolean) | undefined;
  mutationLease: CommunityGoalMutationLease;
};

export type WarningProgress = {
  inspected: OnboardingDetectionDiagnostics;
  dispatchStarted: boolean;
};

type WarningSubreddit = Awaited<
  ReturnType<RedditClient["getCurrentSubreddit"]>
>;

export type WarningGoalState = Awaited<
  ReturnType<typeof getOnboardingSubscriberGoalState>
>;

export type WarningAttempt = {
  reloaded: OnboardingReminderState;
  subreddit: WarningSubreddit;
  activeGoalState: WarningGoalState;
  operationId: string;
};

export async function runOnboardingWarning(
  work: WarningWork,
  progress: WarningProgress,
  markReminderIneligible: typeof markOnboardingReminderIneligible,
): Promise<OnboardingReminderSummary> {
  const { reddit, redis, nowMs, automationEnabled } = work;
  const base = progress.inspected;
  const reloaded = parseOnboardingReminderState(
    await readOnboardingWarningFields(redis),
  );
  if (
    !reloaded ||
    reloaded.status === "complete" ||
    nowMs < reloaded.nextRunAt
  ) {
    if (reloaded?.status === "complete") {
      await reconcileCompletedReminder(redis, reloaded, nowMs);
    }
    return {
      status: reloaded?.status === "complete" ? "complete" : "not_due",
      ...base,
    };
  }

  console.info(
    `[onboardingReminder] starting check: source=${reloaded.lifecycleSource} nextRunAt=${reloaded.nextRunAt} status=${reloaded.status}`,
  );
  await saveOnboardingReminderState(redis, {
    ...reloaded,
    status: "processing",
    startedAt: nowMs,
  });

  const subreddit = await reddit.getCurrentSubreddit();
  const activeGoalState = await getOnboardingSubscriberGoalState(redis);
  const operationId =
    activeGoalState?.operationId ?? "onboarding-reminder:" + reloaded.armedAt;
  const attempt = { reloaded, subreddit, activeGoalState, operationId };
  const ineligible = await checkWarningEligibility(
    work,
    progress,
    attempt,
    markReminderIneligible,
  );
  if (ineligible) return ineligible;
  const upgradeOnboardingIntent = isUpgradeOnboardingIntent(activeGoalState);
  const recoveryPaused = Boolean(
    upgradeOnboardingIntent && activeGoalState?.pausedForAccountRecovery,
  );
  const accountPreflight = await checkWarningUpgradeAccount(
    work,
    attempt,
    upgradeOnboardingIntent,
  );
  if (accountPreflight === "paused") return { status: "paused", ...base };
  const existing = await reconcileWarningExistingGoal(
    work,
    progress,
    attempt,
    upgradeOnboardingIntent,
  );
  if (existing) return existing;
  if (recoveryPaused && activeGoalState)
    return resumeOnboardingWarning(work, progress, reloaded, activeGoalState);
  let accountHealthVerified = accountPreflight === "healthy";
  if (!accountHealthVerified) {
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
    if (health.healthy && health.status === "healthy") {
      accountHealthVerified = true;
    }
  }
  if (!accountHealthVerified)
    return await deferWarningPrerequisite(
      work,
      progress,
      attempt,
      "app_account_unverified",
    );

  if (!automationEnabled) {
    logOnboardingPaused("onboarding_reminder", "dispatch_check");
    await saveOnboardingReminderState(redis, {
      ...reloaded,
      status: "pending",
      pausedAt: nowMs,
    });
    return { status: "paused", ...progress.inspected };
  }
  return dispatchOnboardingWarning(work, progress, attempt);
}

async function checkWarningEligibility(
  work: WarningWork,
  progress: WarningProgress,
  attempt: WarningAttempt,
  markReminderIneligible: typeof markOnboardingReminderIneligible,
): Promise<OnboardingReminderSummary | undefined> {
  const { redis, nowMs } = work;
  const { reloaded, subreddit } = attempt;
  const eligibility = getOnboardingEligibility(subreddit);
  logDiagnostic("info", "onboarding_eligibility_checked", {
    workflow: "onboarding_reminder",
    phase: "eligibility",
    lifecycleSource: reloaded.lifecycleSource,
    subscriberCount: eligibility.subscriberCount,
    minimumSubscriberCount: onboardingMinimumSubscriberCount,
    subredditType: eligibility.subredditType,
    isSfw: eligibility.isSfw,
    safetyStatus: eligibility.safetyStatus,
    eligible: eligibility.eligible,
    reason: eligibility.reason ?? "none",
  });
  if (!eligibility.eligible) {
    if (!eligibility.subscriberCountKnown)
      return await deferWarningPrerequisite(
        work,
        progress,
        attempt,
        unknownSubscriberCountReason(eligibility.subscriberCount),
      );
    if (
      eligibility.reason !== "subscriber_count" &&
      isAutomaticGoalEligibilityUncertain(eligibility)
    )
      return await deferWarningPrerequisite(
        work,
        progress,
        attempt,
        `eligibility_${eligibility.reason ?? "uncertain"}`,
      );
    await markReminderIneligible(
      redis,
      eligibility.subscriberCount,
      nowMs,
      eligibility.reason,
      true,
    );
    console.info(
      `[onboardingReminder] complete: status=ineligible subscriberCount=${eligibility.subscriberCount} minimumSubscriberCount=${onboardingMinimumSubscriberCount} subredditType=${eligibility.subredditType} reason=${eligibility.reason} source=${reloaded.lifecycleSource}`,
    );
    return {
      status: "ineligible",
      eligibilitySubscriberCount: eligibility.subscriberCount,
      ...progress.inspected,
    };
  }

  return undefined;
}

async function checkWarningUpgradeAccount(
  { reddit, redis, nowMs }: WarningWork,
  { activeGoalState, reloaded, subreddit }: WarningAttempt,
  upgradeOnboardingIntent: boolean,
): Promise<"paused" | "healthy" | "unchecked"> {
  if (upgradeOnboardingIntent && activeGoalState) {
    const preflightHealth = await checkAppAccountHealth({
      reddit,
      redis,
      subredditName: subreddit.name,
      subredditId: subreddit.id,
      language: subreddit.language,
      notify: false,
      scheduleUnknownRetry: false,
      nowMs,
    });
    if (!preflightHealth.healthy || preflightHealth.status !== "healthy") {
      const retryAt = nowMs + 5 * 60 * 1000;
      await saveOnboardingState(
        redis,
        {
          ...activeGoalState,
          status: "awaiting_warning",
          pausedForAccountRecovery: true,
        },
        serializeOnboardingReminderState({
          ...reloaded,
          status: "pending",
          nextRunAt: retryAt,
        }),
      );
      logDiagnostic("info", "onboarding_paused_for_account_recovery", {
        workflow: "onboarding_reminder",
        phase: "permission_preflight",
        lifecycleSource: reloaded.lifecycleSource,
        sourcePostId: activeGoalState.replacementSourcePostId ?? "none",
        nextRunAt: retryAt,
      });
      return "paused";
    }
    return "healthy";
  }

  return "unchecked";
}

async function reconcileWarningExistingGoal(
  work: WarningWork,
  progress: WarningProgress,
  attempt: WarningAttempt,
  upgradeOnboardingIntent: boolean,
): Promise<OnboardingReminderSummary | undefined> {
  const { reddit, redis, nowMs, mutationLease } = work;
  const { activeGoalState, reloaded } = attempt;
  const existing = await ensureExistingSubscriberGoalHighlighted({
    reddit,
    redis,
    nowMs,
    notifyOnFailure: true,
    mutationLease,
  });
  progress.inspected = {
    registeredInspected: existing.registeredInspected ?? 0,
    trackedInspected: existing.trackedInspected ?? 0,
    queuedInspected: existing.queuedInspected ?? 0,
    persistedInspected: existing.persistedInspected ?? 0,
    highlightedInspected: existing.highlightedInspected ?? 0,
    searchInspected: existing.searchInspected ?? 0,
    recentInspected: existing.recentInspected ?? 0,
    validated: existing.validated ?? 0,
    stalePruned: existing.stalePruned ?? 0,
    failed: existing.failed ?? 0,
  };
  // A post whose goal identity couldn't be read may be the live goal: never
  // warn that no goal exists on that (03B, #225).
  let deferred: OnboardingReminderSummary | undefined;
  await deferOnUnknownGoalIdentity(
    existing,
    attempt.operationId,
    async (reason) => {
      deferred = await deferWarningPrerequisite(
        work,
        progress,
        attempt,
        reason,
      );
      return deferred.status === "complete";
    },
    "onboarding_reminder",
  );
  if (deferred) return deferred;
  const completed = await reconcileWarningCompletedGoal(
    work,
    progress,
    attempt,
    upgradeOnboardingIntent,
    existing,
  );
  if (completed) return completed;
  if (
    existing.status !== "missing" &&
    existing.postId &&
    !isExpectedCompletedReplacement(activeGoalState, existing.postId)
  ) {
    const existingSource = existing.source ?? "tracked";
    await reconcileCompletedReminder(
      redis,
      {
        ...reloaded,
        status: "complete",
        completedAt: nowMs,
        result:
          existing.status === "existing"
            ? "existing"
            : "existing_not_highlighted",
        postId: existing.postId,
        existingSource,
        ...(existing.errorMessage
          ? { errorMessage: existing.errorMessage }
          : {}),
      },
      nowMs,
      true,
    );
    console.info(
      `[onboardingReminder] complete: status=${existing.status} existingSource=${existingSource} postId=${existing.postId} ${formatReminderDiagnostics(progress.inspected)}`,
    );
    return {
      status: "existing",
      postId: existing.postId,
      existingSource,
      ...progress.inspected,
    };
  }

  return undefined;
}

async function reconcileWarningCompletedGoal(
  work: WarningWork,
  progress: WarningProgress,
  attempt: WarningAttempt,
  upgradeOnboardingIntent: boolean,
  existing: Awaited<ReturnType<typeof ensureExistingSubscriberGoalHighlighted>>,
): Promise<OnboardingReminderSummary | undefined> {
  const { reddit, redis, nowMs, mutationLease } = work;
  const { activeGoalState, reloaded } = attempt;
  if (
    existing.status === "completed" &&
    existing.postId &&
    existing.source &&
    upgradeOnboardingIntent &&
    !isExpectedCompletedReplacement(activeGoalState, existing.postId)
  ) {
    await reconcileCompletedReminder(
      redis,
      {
        ...reloaded,
        status: "complete",
        completedAt: nowMs,
        result: "completed_no_recovery",
        postId: existing.postId,
        existingSource: existing.source,
      },
      nowMs,
      true,
    );
    return {
      status: "existing",
      postId: existing.postId,
      existingSource: existing.source,
      ...progress.inspected,
    };
  }
  if (
    existing.status === "completed" &&
    existing.postId &&
    existing.source &&
    existing.completedTime &&
    !isExpectedCompletedReplacement(activeGoalState, existing.postId)
  ) {
    const completed = await reconcileCompletedGoal({
      reddit,
      redis,
      lifecycleSource: reloaded.lifecycleSource,
      sourcePostId: existing.postId,
      completedTime: existing.completedTime,
      autoCreateNextGoal: existing.autoCreateNextGoal ?? false,
      nowMs,
      mutationLease,
    });
    const terminalPostId = completed.successorPostId ?? existing.postId;
    await reconcileCompletedReminder(
      redis,
      {
        ...reloaded,
        status: "complete",
        completedAt: nowMs,
        result: completed.outcome,
        postId: terminalPostId,
        existingSource: existing.source,
      },
      nowMs,
      true,
    );
    return {
      status: "existing",
      postId: terminalPostId,
      existingSource: existing.source,
      ...progress.inspected,
    };
  }
  return undefined;
}

async function resumeOnboardingWarning(
  { redis, nowMs }: WarningWork,
  progress: WarningProgress,
  reloaded: OnboardingReminderState,
  activeGoalState: NonNullable<WarningGoalState>,
): Promise<OnboardingReminderSummary> {
  const { pausedForAccountRecovery: _paused, ...resumed } = activeGoalState;
  const creationStaggerMinutes = selectOnboardingGoalStaggerMinutes();
  const reminderStaggerMinutes = selectOnboardingReminderStaggerMinutes();
  const nextRunAt = nowMs + reminderStaggerMinutes * 60 * 1000;
  await saveOnboardingState(
    redis,
    {
      ...resumed,
      status: "awaiting_warning",
      armedAt: nowMs,
      creationStaggerMinutes,
    },
    serializeOnboardingReminderState({
      ...reloaded,
      status: "pending",
      armedAt: nowMs,
      nextRunAt,
      reminderStaggerMinutes,
    }),
  );
  logDiagnostic("info", "onboarding_resumed_after_account_recovery", {
    workflow: "onboarding_reminder",
    phase: "post_recovery_classification",
    lifecycleSource: reloaded.lifecycleSource,
    sourcePostId: activeGoalState.replacementSourcePostId ?? "none",
    nextRunAt,
    reminderStaggerMinutes,
    creationStaggerMinutes,
  });
  return { status: "not_due", ...progress.inspected };
}
