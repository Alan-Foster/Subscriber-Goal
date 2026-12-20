import { getExponentialJobBackoffCap } from "../jobs/backoff";
import {
  OnboardingWorkflowLockBusyError,
  onboardingWarningFields,
  onboardingSubscriberGoalStateKey,
  onboardingSubscriberGoalLockKey,
  onboardingSubscriberGoalLockTtlMs,
} from "./onboardingState";
import {
  nextAutomaticGoalPrerequisiteRetry,
  isAutomaticGoalPrerequisiteError,
  notifyAutomaticGoalExhausted,
} from "./automaticGoalRetry";
import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import {
  PostTemporarilyUnavailableError,
  temporarilyRemovedPostRecheckDelayMs,
} from "../utils/postStatus";
import { SubscriberGoalCreationOutcomeUnknownError } from "./createSubscriberGoal";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { getDetectionDiagnosticsFromError } from "./goalDiscovery";
import {
  logOnboardingPrerequisiteDecision,
  subscriberCountUnknownReason,
} from "./onboardingDecisionLogs";
import type {
  OnboardingCreationWork,
  OnboardingCreationProgress,
} from "./onboardingGoalCreation";
import {
  saveOnboardingState,
  type OnboardingSubscriberGoalSummary,
  type OnboardingSubscriberGoalState,
  getOnboardingSubscriberGoalState,
  logSavedReminderEnding,
} from "./onboardingGoalState";

export const onboardingMaxAttempts = 3;

const onboardingRetryBaseMs = 5 * 60 * 1000;

const onboardingRetryMaxMs = 60 * 60 * 1000;

export async function deferOnboardingCreationPrerequisite(
  { reddit, redis, nowMs }: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
  errorMessage?: string,
  reason?: string,
): Promise<boolean> {
  const retry = await nextAutomaticGoalPrerequisiteRetry(
    redis,
    progress.activeState.operationId,
    nowMs,
    undefined,
    reason ?? "unspecified",
  );
  if (reason) {
    const { operationId } = progress.activeState;
    logOnboardingPrerequisiteDecision(
      "onboarding_subscriber_goal",
      reason,
      operationId,
      retry,
    );
  }
  // A count that was 0 for the whole window is treated as an empty community,
  // so onboarding ends as ineligible, without the failure notice (#541).
  const emptyCommunity =
    reason === subscriberCountUnknownReason && retry.singleCause;
  await saveOnboardingState(redis, {
    ...progress.activeState,
    status: retry.retryAt === null ? "complete" : "pending",
    ...(retry.retryAt !== null
      ? { nextRunAt: retry.retryAt }
      : emptyCommunity
        ? {
            completedAt: nowMs,
            resultStatus: "ineligible" as const,
            ineligibilityReason: "subscriber_count" as const,
          }
        : { completedAt: nowMs, resultStatus: "retry_exhausted" as const }),
    ...(errorMessage ? { errorMessage } : {}),
  });
  if (retry.retryAt === null && !emptyCommunity)
    await notifyAutomaticGoalExhausted({
      reddit,
      redis,
      operationId: progress.activeState.operationId,
      unresolved: false,
      language: progress.notificationLanguage,
    });
  return retry.retryAt === null;
}

export async function handleOnboardingCreationFailure(
  work: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
  error: unknown,
): Promise<OnboardingSubscriberGoalSummary> {
  const { reddit, redis, nowMs } = work;
  progress.inspected =
    getDetectionDiagnosticsFromError(error) ?? progress.inspected;
  const errorMessage = String(error);
  if (error instanceof PostTemporarilyUnavailableError) {
    await saveOnboardingState(redis, {
      ...progress.activeState,
      status: "pending",
      nextRunAt: nowMs + temporarilyRemovedPostRecheckDelayMs,
      errorMessage,
    });
    logDiagnostic("info", "onboarding_goal_post_paused", {
      workflow: "onboarding_subscriber_goal",
      phase: "post_availability",
      operationId: progress.activeState.operationId,
      postId: error.postId,
      category: error.category ?? "unknown",
    });
    return { status: "failed", errorMessage, ...progress.inspected };
  }
  if (error instanceof SubscriberGoalCreationOutcomeUnknownError)
    return recordUnknownOnboardingCreation(work, progress, error, errorMessage);
  try {
    if (
      !progress.creationAttempted ||
      progress.creationFinished ||
      isAutomaticGoalPrerequisiteError(error)
    ) {
      const exhausted = await deferOnboardingCreationPrerequisite(
        work,
        progress,
        errorMessage,
      );
      logDiagnostic(
        exhausted ? "error" : "warn",
        exhausted
          ? "onboarding_goal_prerequisites_exhausted"
          : "onboarding_prerequisite_retry_scheduled",
        {
          workflow: "onboarding_subscriber_goal",
          phase: "prerequisite",
          operationId: progress.activeState.operationId,
        },
        error,
      );
      return {
        status: exhausted ? "complete" : "failed",
        errorMessage,
        ...progress.inspected,
      };
    }
    const attempts = (progress.activeState.attempts ?? 0) + 1;
    const terminal =
      attempts >= onboardingMaxAttempts || isPermanentOnboardingError(error);
    const retryDelayMs = selectOnboardingRetryDelayMs(attempts);
    await saveOnboardingState(redis, {
      ...progress.activeState,
      status: terminal ? "complete" : "pending",
      ...(terminal
        ? { completedAt: nowMs }
        : { nextRunAt: nowMs + retryDelayMs }),
      attempts,
      resultStatus: terminal ? "retry_exhausted" : "failed",
      errorMessage,
    });
    if (terminal)
      await notifyAutomaticGoalExhausted({
        reddit,
        redis,
        operationId: progress.activeState.operationId,
        unresolved: false,
        language: progress.notificationLanguage,
      });
    if (!terminal)
      logDiagnostic(
        "warn",
        "onboarding_goal_retry_scheduled",
        {
          workflow: "onboarding_subscriber_goal",
          phase: "retry",
          lifecycleSource: progress.activeState.lifecycleSource,
          creationStaggerMinutes: progress.activeState.creationStaggerMinutes,
          attempts,
          nextRunAt: nowMs + retryDelayMs,
        },
        error,
      );
  } catch (stateError) {
    logDiagnostic(
      "error",
      "onboarding_goal_failed",
      {
        workflow: "onboarding_subscriber_goal",
        phase: "failure_persistence",
      },
      stateError,
    );
  }
  logDiagnostic(
    "error",
    "onboarding_goal_failed",
    {
      workflow: "onboarding_subscriber_goal",
      phase: "execution",
      lifecycleSource: progress.activeState.lifecycleSource,
      creationStaggerMinutes: progress.activeState.creationStaggerMinutes,
    },
    error,
  );
  return {
    status: "failed",
    errorMessage,
    lifecycleSource: progress.activeState.lifecycleSource,
    ...progress.inspected,
  };
}

async function recordUnknownOnboardingCreation(
  { reddit, redis, nowMs }: OnboardingCreationWork,
  progress: OnboardingCreationProgress,
  error: SubscriberGoalCreationOutcomeUnknownError,
  errorMessage: string,
): Promise<OnboardingSubscriberGoalSummary> {
  const pending =
    error.reconciliationStatus === "pending" &&
    error.reconciliationNextAt !== undefined;
  await saveOnboardingState(redis, {
    ...progress.activeState,
    status: pending ? "pending" : "complete",
    ...(pending
      ? { nextRunAt: error.reconciliationNextAt }
      : { completedAt: nowMs }),
    resultStatus: pending
      ? "submission_reconciliation_pending"
      : "submission_reconciliation_exhausted",
    errorMessage,
  });
  if (!pending)
    await notifyAutomaticGoalExhausted({
      reddit,
      redis,
      operationId: progress.activeState.operationId,
      unresolved: true,
      language: progress.notificationLanguage,
    });
  logDiagnostic(
    pending ? "warn" : "error",
    "onboarding_goal_submission_unresolved",
    {
      workflow: "onboarding_subscriber_goal",
      phase: "submission_reconciliation",
      lifecycleSource: progress.activeState.lifecycleSource,
      operationId: progress.activeState.operationId,
      reconciliationStatus: error.reconciliationStatus,
      reconciliationAttempts: error.reconciliationAttempts,
      reconciliationNextAt: error.reconciliationNextAt ?? "none",
    },
    error,
  );
  return {
    status: pending ? "failed" : "complete",
    errorMessage,
    lifecycleSource: progress.activeState.lifecycleSource,
    ...progress.inspected,
  };
}

export function selectOnboardingRetryDelayMs(
  attempts: number,
  randomValue = Math.random(),
): number {
  const cap = getExponentialJobBackoffCap(
    { baseMs: onboardingRetryBaseMs, maxMs: onboardingRetryMaxMs },
    attempts,
  );
  const normalized = Math.min(Math.max(randomValue, 0), 1 - Number.EPSILON);
  return Math.floor(
    onboardingRetryBaseMs + normalized * (cap - onboardingRetryBaseMs + 1),
  );
}

function isPermanentOnboardingError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return name === "ProhibitedSubredditError";
}

export async function mutateGoalTerminalOrSchedule(
  redis: RedisClient,
  nowMs: number,
  mutate: (
    state: OnboardingSubscriberGoalState,
  ) => OnboardingSubscriberGoalState,
  workflowLockHeld = false,
  warning?: Record<string, string>,
): Promise<void> {
  const lockToken = workflowLockHeld
    ? undefined
    : await acquireRedisLock(
        redis,
        onboardingSubscriberGoalLockKey,
        onboardingSubscriberGoalLockTtlMs,
        { nowMs },
      );
  if (!workflowLockHeld && !lockToken) {
    throw new OnboardingWorkflowLockBusyError();
  }
  try {
    const state = await getOnboardingSubscriberGoalState(redis);
    if (!state || state.status === "complete") {
      if (warning) {
        await redis.hSet(
          onboardingSubscriberGoalStateKey,
          onboardingWarningFields(warning),
        );
        // The goal ended earlier and logged then; only the warning ends now.
        logSavedReminderEnding(warning, state?.operationId);
      }
      return;
    }
    await saveOnboardingState(redis, mutate(state), warning);
  } finally {
    if (lockToken)
      await releaseRedisLock(redis, onboardingSubscriberGoalLockKey, lockToken);
  }
}
