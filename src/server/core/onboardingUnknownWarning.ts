import { logDiagnostic } from "../../shared/diagnostics";
import { onboardingGoalBaseDelayMs } from "./onboardingConfig";
import type { OnboardingSubscriberGoalState } from "./onboardingSubscriberGoal";

// Maintainer decision on audit record R-W5-21 (2026-12-05): when the
// onboarding warning's delivery is unknown, the warning is never resent, but
// goal creation still goes ahead. The time the delivery became unknown stands
// in for the send time, so the goal keeps the usual delay after the warning.

/** When the goal should run, given the time the warning was (maybe) sent. */
export function nextRunAfterWarning(
  anchorMs: number,
  creationStaggerMinutes: number,
  nowMs: number,
): number {
  return (
    Math.max(nowMs, anchorMs + onboardingGoalBaseDelayMs) +
    creationStaggerMinutes * 60 * 1000
  );
}

/**
 * Turns a goal state that ended as `complete / delivery_unknown` (the
 * behavior before the R-W5-21 decision) back into a pending goal. Clears the
 * terminal fields; keeps the operation id so creation stays idempotent.
 */
export function goalStateAfterUnknownWarning(
  state: OnboardingSubscriberGoalState,
  anchorMs: number,
  nowMs: number,
): OnboardingSubscriberGoalState {
  const {
    completedAt: _completedAt,
    resultStatus: _resultStatus,
    errorMessage: _errorMessage,
    startedAt: _startedAt,
    ...rest
  } = state;
  return {
    ...rest,
    status: "pending",
    reminderSentAt: anchorMs,
    nextRunAt: nextRunAfterWarning(
      anchorMs,
      state.creationStaggerMinutes,
      nowMs,
    ),
  };
}

/** One info line whenever goal creation is kept or restored after an unknown warning. */
export function logGoalScheduledAfterUnknownWarning(
  phase: "warning_settled" | "lifecycle_rearm",
  state: Pick<
    OnboardingSubscriberGoalState,
    "operationId" | "lifecycleSource" | "nextRunAt"
  >,
  reason?: "delivery_unknown" | "retry_exhausted" | "untranslatable_result",
): void {
  logDiagnostic("info", "onboarding_goal_scheduled_after_unknown_warning", {
    workflow: "onboarding_subscriber_goal",
    phase,
    ...(reason ? { reason } : {}),
    lifecycleSource: state.lifecycleSource,
    operationId: state.operationId,
    nextRunAt: state.nextRunAt ?? "none",
    nextRunAtIso:
      state.nextRunAt === undefined
        ? "none"
        : new Date(state.nextRunAt).toISOString(),
    record: "R-W5-21",
  });
}
