import { readOnboardingWarningFields } from "./onboardingState";
import {
  logOnboardingPrerequisiteDecision,
  subscriberCountUnknownReason,
} from "./onboardingDecisionLogs";
import { logGoalScheduledAfterUnknownWarning } from "./onboardingUnknownWarning";
import {
  PostTemporarilyUnavailableError,
  temporarilyRemovedPostRecheckDelayMs,
} from "../utils/postStatus";
import {
  nextAutomaticGoalPrerequisiteRetry,
  resetAutomaticGoalPrerequisiteRetry,
  notifyAutomaticGoalExhausted,
} from "./automaticGoalRetry";
import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import {
  logOnboardingGoalScheduled,
  getOnboardingSubscriberGoalState,
  markOnboardingSubscriberGoalExisting,
  markOnboardingSubscriberGoalExistingNotHighlighted,
  markOnboardingSubscriberGoalCompleted,
  markOnboardingSubscriberGoalIneligible,
  markOnboardingSubscriberGoalCancelled,
  onboardingMaxAttempts,
  scheduleOnboardingSubscriberGoalAfterWarning,
  saveOnboardingState,
  selectOnboardingRetryDelayMs,
} from "./onboardingSubscriberGoal";
import {
  getDetectionDiagnosticsFromError,
  type OnboardingDetectionDiagnostics,
  type OnboardingLifecycleSource,
} from "./goalDiscovery";
import type { CompletedGoalReconciliationOutcome } from "./completedGoalReconciliation";
import {
  onboardingGoalBaseDelayMs,
  onboardingGoalStaggerMaxMinutes,
} from "./onboardingConfig";
import { findLiveHighlightedSubscriberGoalCandidates } from "../data/liveSubscriberGoalHighlights";
import {
  parseOnboardingReminderState,
  saveOnboardingReminderState,
  serializeOnboardingReminderState,
  type OnboardingReminderMessage,
  type OnboardingReminderResult,
  type OnboardingReminderState,
  type OnboardingReminderSummary,
} from "./onboardingReminderState";
import type {
  WarningWork,
  WarningProgress,
  WarningAttempt,
  WarningGoalState,
} from "./onboardingWarningRun";

export function buildOnboardingReminderMessage(
  subredditName: string,
  lifecycleSource: OnboardingLifecycleSource = "install",
  language?: unknown,
  intent: "missing_goal" | "orphaned_completed_goal" = "missing_goal",
): OnboardingReminderMessage {
  const isUpgrade = lifecycleSource === "upgrade";
  const automaticCreationNotice = translate(
    language,
    intent === "orphaned_completed_goal"
      ? "outbound.onboarding.orphanedAutomation"
      : "outbound.onboarding.automation",
    {
      delay: formatDelay(onboardingGoalBaseDelayMs),
      maxMinutes: onboardingGoalStaggerMaxMinutes.toLocaleString("en-US"),
    },
  );
  return {
    subject: isUpgrade
      ? translate(language, "outbound.onboarding.upgradeSubject", {
          subredditName,
        })
      : translate(language, "outbound.onboarding.installSubject", {
          subredditName,
        }),
    bodyMarkdown:
      (isUpgrade
        ? translate(language, "outbound.onboarding.upgradeIntro", {
            subredditName,
          })
        : translate(language, "outbound.onboarding.installIntro", {
            subredditName,
          })) +
      `\n\n${translate(language, "outbound.onboarding.info")}\n\n` +
      `${translate(language, "outbound.onboarding.support")}\n\n` +
      automaticCreationNotice,
  };
}

function formatDelay(delayMs: number): string {
  const minutes = delayMs / (60 * 1000);
  if (Number.isInteger(minutes / 60)) {
    const hours = minutes / 60;
    return `${hours.toLocaleString("en-US")}-hour`;
  }
  return `${minutes.toLocaleString("en-US")}-minute`;
}

export async function deferWarningPrerequisite(
  { reddit, redis, nowMs }: WarningWork,
  progress: WarningProgress,
  { reloaded, activeGoalState, subreddit, operationId }: WarningAttempt,
  reason: string,
): Promise<OnboardingReminderSummary> {
  const retry = await nextAutomaticGoalPrerequisiteRetry(
    redis,
    operationId,
    nowMs,
    undefined,
    reason,
  );
  logOnboardingPrerequisiteDecision(
    "onboarding_reminder",
    reason,
    operationId,
    retry,
  );
  // A count that was 0 for the whole window is treated as an empty community,
  // so onboarding ends as ineligible, without the failure notice (#541).
  const emptyCommunity =
    reason === subscriberCountUnknownReason && retry.singleCause;
  const ending = emptyCommunity
    ? {
        result: "ineligible" as const,
        ineligibilityReason: "subscriber_count" as const,
      }
    : { result: "retry_exhausted" as const };
  const warning: OnboardingReminderState = {
    ...reloaded,
    status: retry.retryAt === null ? "complete" : "pending",
    ...(retry.retryAt === null
      ? { completedAt: nowMs, ...ending }
      : { nextRunAt: retry.retryAt }),
  };
  if (activeGoalState && activeGoalState.status !== "complete") {
    await saveOnboardingState(
      redis,
      retry.retryAt === null
        ? {
            ...activeGoalState,
            status: "complete",
            completedAt: nowMs,
            resultStatus: ending.result,
            ...(emptyCommunity
              ? { ineligibilityReason: "subscriber_count" as const }
              : {}),
          }
        : activeGoalState,
      serializeOnboardingReminderState(warning),
    );
  } else {
    await saveOnboardingReminderState(redis, warning);
  }
  if (retry.retryAt === null) {
    if (!emptyCommunity)
      await notifyAutomaticGoalExhausted({
        reddit,
        redis,
        operationId,
        unresolved: false,
        language: subreddit.language,
      });
    await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
  }
  return {
    status: retry.retryAt === null ? "complete" : "not_due",
    ...progress.inspected,
  };
}

export async function dispatchOnboardingWarning(
  { reddit, redis, nowMs, canStart }: WarningWork,
  progress: WarningProgress,
  { reloaded, subreddit, activeGoalState, operationId }: WarningAttempt,
): Promise<OnboardingReminderSummary> {
  // The full reconciliation above establishes the workflow decision. Read
  // Community Highlights once more at the dispatch boundary so a goal that
  // appeared during permission/state work cannot make this warning stale.
  // Any lookup failure is handled by the existing pre-dispatch retry path.
  const finalHighlightedCandidates =
    await findLiveHighlightedSubscriberGoalCandidates({
      reddit,
      redis,
      subreddit,
      nowMs,
    });
  const expectedCompletedSourcePostId =
    activeGoalState?.intent === "orphaned_completed_goal"
      ? activeGoalState.replacementSourcePostId
      : undefined;
  const unexpectedHighlightedCandidate = finalHighlightedCandidates.find(
    (candidate) => candidate.postId !== expectedCompletedSourcePostId,
  );
  if (unexpectedHighlightedCandidate) {
    logDiagnostic("info", "onboarding_modmail_suppressed", {
      workflow: "onboarding_reminder",
      phase: "final_highlight_check",
      lifecycleSource: reloaded.lifecycleSource,
      reason: "live_highlight_appeared",
      postId: unexpectedHighlightedCandidate.postId,
      classification: unexpectedHighlightedCandidate.classification,
    });
    throw new Error(
      `A highlighted Subscriber Goal appeared before warning dispatch: ${unexpectedHighlightedCandidate.postId}.`,
    );
  }

  const message = buildOnboardingReminderMessage(
    subreddit.name,
    reloaded.lifecycleSource,
    subreddit.language,
    activeGoalState?.intent,
  );
  if (canStart && !canStart())
    return { status: "not_due", ...progress.inspected };
  const dispatchToken = `${nowMs}:${Math.random().toString(36).slice(2)}`;
  await saveOnboardingReminderState(redis, {
    ...reloaded,
    status: "dispatching",
    dispatchToken,
  });
  progress.dispatchStarted = true;
  logDiagnostic("info", "onboarding_modmail_dispatch_started", {
    workflow: "onboarding_reminder",
    phase: "modmail_dispatch",
    lifecycleSource: reloaded.lifecycleSource,
    scheduledRunAt: reloaded.nextRunAt,
    startedAt: nowMs,
    startedAtIso: new Date(nowMs).toISOString(),
  });
  await reddit.modMail.createModNotification({
    subredditId: subreddit.id,
    subject: message.subject,
    bodyMarkdown: message.bodyMarkdown,
  });
  const sentWarning = serializeOnboardingReminderState({
    ...reloaded,
    status: "complete",
    completedAt: nowMs,
    result: "sent",
    sentAt: nowMs,
  });
  const scheduledGoal = await scheduleOnboardingSubscriberGoalAfterWarning(
    redis,
    nowMs,
    true,
    sentWarning,
  );
  await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
  logDiagnostic("info", "onboarding_modmail_sent", {
    workflow: "onboarding_reminder",
    phase: "modmail_sent",
    lifecycleSource: reloaded.lifecycleSource,
    sentAt: nowMs,
    sentAtIso: new Date(nowMs).toISOString(),
  });
  if (scheduledGoal) logOnboardingGoalScheduled(scheduledGoal, nowMs);
  console.info(
    `[onboardingReminder] complete: status=sent subscriberCount=${subreddit.numberOfSubscribers} source=${reloaded.lifecycleSource} ${formatReminderDiagnostics(progress.inspected)}`,
  );
  return { status: "sent", ...progress.inspected };
}

export async function handleOnboardingWarningFailure(
  { redis, nowMs }: WarningWork,
  progress: WarningProgress,
  state: OnboardingReminderState,
  error: unknown,
): Promise<OnboardingReminderSummary> {
  progress.inspected =
    getDetectionDiagnosticsFromError(error) ?? progress.inspected;
  const errorMessage = String(error);
  try {
    const latest = parseOnboardingReminderState(
      await readOnboardingWarningFields(redis),
    );
    if (latest?.status === "complete") {
      return { status: "complete", ...progress.inspected };
    }
    if (
      !progress.dispatchStarted &&
      error instanceof PostTemporarilyUnavailableError
    ) {
      await saveOnboardingReminderState(redis, {
        ...(latest ?? state),
        status: "pending",
        nextRunAt: nowMs + temporarilyRemovedPostRecheckDelayMs,
        errorMessage,
      });
      logDiagnostic("info", "onboarding_reminder_post_paused", {
        workflow: "onboarding_reminder",
        phase: "post_availability",
        postId: error.postId,
        category: error.category ?? "unknown",
      });
      return { status: "not_due", ...progress.inspected };
    }
    if (progress.dispatchStarted || latest?.status === "dispatching") {
      await settleUnknownOnboardingWarning(
        redis,
        latest ?? state,
        nowMs,
        errorMessage,
        await getOnboardingSubscriberGoalState(redis),
      );
      logDiagnostic(
        "warn",
        "onboarding_modmail_delivery_unknown",
        {
          workflow: "onboarding_reminder",
          phase: "modmail_dispatch",
          lifecycleSource: (latest ?? state).lifecycleSource,
          reason: "dispatch_confirmation_failed",
        },
        error,
      );
      return { status: "cancelled", errorMessage, ...progress.inspected };
    }
    const attempts = (latest?.attempts ?? state.attempts ?? 0) + 1;
    const terminal = attempts >= onboardingMaxAttempts;
    const retryDelayMs = selectOnboardingRetryDelayMs(attempts);
    const warning: OnboardingReminderState = {
      ...(latest ?? state),
      status: terminal ? "complete" : "pending",
      ...(terminal
        ? { completedAt: nowMs }
        : { nextRunAt: nowMs + retryDelayMs }),
      attempts,
      result: terminal ? "retry_exhausted" : "failed",
      errorMessage,
    };
    if (terminal) {
      await recordWarningRetryExhaustion(redis, warning, nowMs);
    } else {
      await saveOnboardingReminderState(redis, warning);
    }
    if (!terminal)
      logDiagnostic(
        "warn",
        "onboarding_reminder_retry_scheduled",
        {
          workflow: "onboarding_reminder",
          phase: "retry",
          lifecycleSource: (latest ?? state).lifecycleSource,
          reminderStaggerMinutes: (latest ?? state).reminderStaggerMinutes,
          attempts,
          nextRunAt: nowMs + retryDelayMs,
        },
        error,
      );
  } catch (stateError) {
    logDiagnostic(
      "error",
      "onboarding_reminder_failed",
      { workflow: "onboarding_reminder", phase: "failure_persistence" },
      stateError,
    );
  }
  logDiagnostic(
    "error",
    "onboarding_reminder_failed",
    { workflow: "onboarding_reminder", phase: "execution" },
    error,
  );
  return { status: "failed", errorMessage, ...progress.inspected };
}

async function recordWarningRetryExhaustion(
  redis: RedisClient,
  warning: OnboardingReminderState,
  nowMs: number,
): Promise<void> {
  const goal = await getOnboardingSubscriberGoalState(redis);
  if (goal?.status !== "awaiting_warning") {
    await saveOnboardingReminderState(redis, warning);
    return;
  }
  // #224: a failed modmail must not end onboarding. Keep the reminder's
  // retry_exhausted result so modmail is not retried, and schedule the goal.
  await keepGoalAfterUnknownWarning(
    redis,
    warning.completedAt,
    nowMs,
    serializeOnboardingReminderState(warning),
    "retry_exhausted",
  );
}

export async function settleUnknownOnboardingWarning(
  redis: RedisClient,
  state: OnboardingReminderState,
  nowMs: number,
  errorMessage: string,
  goal: WarningGoalState,
): Promise<void> {
  const warning: OnboardingReminderState = {
    ...state,
    status: "complete",
    completedAt: nowMs,
    result: "delivery_unknown",
    errorMessage,
  };
  if (goal?.status === "awaiting_warning") {
    // R-W5-21: never resend the warning, but keep goal creation scheduled.
    await keepGoalAfterUnknownWarning(
      redis,
      nowMs,
      nowMs,
      serializeOnboardingReminderState(warning),
    );
    return;
  }
  await saveOnboardingReminderState(redis, warning);
}

export function formatReminderDiagnostics(
  diagnostics: OnboardingDetectionDiagnostics,
): string {
  return `registeredInspected=${diagnostics.registeredInspected} trackedInspected=${diagnostics.trackedInspected} queuedInspected=${diagnostics.queuedInspected} persistedInspected=${diagnostics.persistedInspected} highlightedInspected=${diagnostics.highlightedInspected} searchInspected=${diagnostics.searchInspected} recentInspected=${diagnostics.recentInspected} validated=${diagnostics.validated} stalePruned=${diagnostics.stalePruned} failed=${diagnostics.failed}`;
}

/** Schedules the goal as if the warning were sent at `anchorMs` (R-W5-21, #224). */
async function keepGoalAfterUnknownWarning(
  redis: RedisClient,
  anchorMs: number | undefined,
  nowMs: number,
  warning: Record<string, string> | undefined,
  reason?: "delivery_unknown" | "retry_exhausted" | "untranslatable_result",
): Promise<void> {
  const effectiveAnchorMs = anchorMs && anchorMs > 0 ? anchorMs : nowMs;
  const scheduled = await scheduleOnboardingSubscriberGoalAfterWarning(
    redis,
    effectiveAnchorMs,
    true,
    warning,
    nowMs,
  );
  if (scheduled) {
    await resetAutomaticGoalPrerequisiteRetry(redis, scheduled.operationId);
    logGoalScheduledAfterUnknownWarning("warning_settled", scheduled, reason);
  }
}

async function settleUntranslatableReminder(
  redis: RedisClient,
  state: OnboardingReminderState,
  nowMs: number,
  warning?: Record<string, string>,
): Promise<void> {
  // #224: log the raw reminder result and proceed with goal scheduling rather
  // than stalling in awaiting_warning or ending onboarding on a modmail failure.
  const rawWarning = await readOnboardingWarningFields(redis);
  const rawResult = rawWarning.result || state.result || "missing";
  logDiagnostic("error", "onboarding_reminder_untranslatable_result", {
    workflow: "onboarding_reminder",
    phase: "reconcile",
    lifecycleSource: state.lifecycleSource,
    reminderStatus: state.status,
    reminderResult: rawResult,
    hasSentAt: state.sentAt !== undefined,
    hasPostId: Boolean(state.postId),
    hasExistingSource: Boolean(state.existingSource),
    hasEligibilityCount: state.eligibilitySubscriberCount !== undefined,
  });
  await keepGoalAfterUnknownWarning(
    redis,
    state.sentAt ?? state.completedAt,
    nowMs,
    warning,
    "untranslatable_result",
  );
}

export async function reconcileCompletedReminder(
  redis: RedisClient,
  state: OnboardingReminderState,
  nowMs: number,
  persistWarning = false,
): Promise<void> {
  const warning = persistWarning
    ? serializeOnboardingReminderState(state)
    : undefined;
  if (state.result === "sent" && state.sentAt !== undefined) {
    await scheduleOnboardingSubscriberGoalAfterWarning(
      redis,
      state.sentAt,
      true,
      warning,
    );
  } else if (
    (state.result === "existing" ||
      state.result === "existing_not_highlighted") &&
    state.postId &&
    state.existingSource
  ) {
    if (state.result === "existing") {
      await markOnboardingSubscriberGoalExisting(
        redis,
        state.postId,
        state.existingSource,
        state.completedAt ?? nowMs,
        true,
        warning,
      );
    } else {
      await markOnboardingSubscriberGoalExistingNotHighlighted(
        redis,
        state.postId,
        state.existingSource,
        state.completedAt ?? nowMs,
        state.errorMessage,
        true,
        warning,
      );
    }
  } else if (
    state.result === "ineligible" &&
    state.eligibilitySubscriberCount !== undefined
  ) {
    await markOnboardingSubscriberGoalIneligible(
      redis,
      state.eligibilitySubscriberCount,
      state.completedAt ?? nowMs,
      state.ineligibilityReason,
      true,
      warning,
    );
  } else if (state.result === "delivery_unknown") {
    // R-W5-21: an unknown delivery keeps goal creation scheduled.
    await keepGoalAfterUnknownWarning(redis, state.completedAt, nowMs, warning);
  } else if (state.result === "cancelled_permission") {
    await markOnboardingSubscriberGoalCancelled(
      redis,
      state.result,
      state.completedAt ?? nowMs,
      state.errorMessage,
      true,
      warning,
    );
  } else if (
    isCompletedGoalDisposition(state.result) &&
    state.postId &&
    state.existingSource
  ) {
    await markOnboardingSubscriberGoalCompleted(
      redis,
      state.postId,
      state.existingSource,
      state.result,
      state.completedAt ?? nowMs,
      true,
      warning,
    );
  } else if (state.result === "retry_exhausted") {
    await recordWarningRetryExhaustion(redis, state, nowMs);
  } else {
    await settleUntranslatableReminder(redis, state, nowMs, warning);
  }
}

const completedGoalDispositions = new Set<OnboardingReminderResult>([
  "completed_no_recovery",
  "completed_auto_disabled",
  "replacement_scheduled",
  "replacement_created",
  "replacement_retrying",
  "replacement_exhausted",
]);

function isCompletedGoalDisposition(
  result: OnboardingReminderResult | undefined,
): result is CompletedGoalReconciliationOutcome {
  return result !== undefined && completedGoalDispositions.has(result);
}
