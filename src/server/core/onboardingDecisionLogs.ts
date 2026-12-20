import { logDiagnostic } from "../../shared/diagnostics";

// Command-line output for onboarding decisions that used to print nothing
// (audit records R-W5-03, R-W5-10, R-W5-15, R-S9-18). Logging only: nothing
// here changes what onboarding does.

export type OnboardingLogWorkflow =
  "onboarding_subscriber_goal" | "onboarding_reminder";

/**
 * A count of exactly 0 is what an empty community and a missing count both look
 * like. Only a whole window of it ends onboarding without the notice (#541).
 */
export const subscriberCountZeroReason = "eligibility_subscriber_count_zero";

/** The prerequisite reason when Reddit returned no usable subscriber count. */
export const unknownSubscriberCountReason = (count: unknown): string =>
  count === 0
    ? subscriberCountZeroReason
    : "eligibility_subscriber_count_unknown";

/** Event names per workflow. The goal exhaustion name already existed for the thrown-error path. */
const prerequisiteEvents: Record<
  OnboardingLogWorkflow,
  { deferred: string; exhausted: string }
> = {
  onboarding_subscriber_goal: {
    deferred: "onboarding_goal_prerequisite_deferred",
    exhausted: "onboarding_goal_prerequisites_exhausted",
  },
  onboarding_reminder: {
    deferred: "onboarding_reminder_prerequisite_deferred",
    exhausted: "onboarding_reminder_prerequisites_exhausted",
  },
};

/**
 * A prerequisite (app-account health, an uncertain subreddit type) was not
 * confirmed. Deferred within the 48 h window: info with the reason (a
 * deliberate wait). Window spent and onboarding ended: error.
 */
export function logOnboardingPrerequisiteDecision(
  workflow: OnboardingLogWorkflow,
  reason: string,
  operationId: string,
  retry: { attempts: number; retryAt: number | null },
): void {
  const exhausted = retry.retryAt === null;
  const events = prerequisiteEvents[workflow];
  logDiagnostic(
    exhausted ? "error" : "info",
    exhausted ? events.exhausted : events.deferred,
    {
      workflow,
      phase: "prerequisite",
      reason,
      operationId,
      attempts: retry.attempts,
      nextRunAt: retry.retryAt ?? "none",
      ...(retry.retryAt === null
        ? {}
        : { nextRunAtIso: new Date(retry.retryAt).toISOString() }),
    },
  );
}

/** Automation is turned off, so the workflow was paused. */
export function logOnboardingPaused(
  workflow: OnboardingLogWorkflow,
  phase: string,
): void {
  logDiagnostic("info", "onboarding_paused", {
    workflow,
    phase,
    reason: "automation_disabled",
  });
}

/** The run was skipped because another run holds a lock; state is unchanged. */
export function logOnboardingLockBusy(
  workflow: OnboardingLogWorkflow,
  lock: "onboarding_lock" | "community_lease",
): void {
  logDiagnostic("info", "onboarding_skipped", {
    workflow,
    phase: "lock",
    reason: "lock_busy",
    lock,
  });
}

/** Endings where onboarding did its job: no warning. */
const expectedOnboardingEndings = new Set([
  "created",
  "replacement_created",
  "sent",
]);

export type OnboardingEnding = {
  status: string;
  result?: string | undefined;
  ineligibilityReason?: string | undefined;
  existingSource?: string | undefined;
  eligibilitySubscriberCount?: number | undefined;
  postId?: string | undefined;
  operationId?: string | undefined;
};

/**
 * Onboarding ended for good without its expected outcome (R-W5-11). Warn, so
 * the ending shows under a warn/error filter. Returns whether it logged.
 */
export function logOnboardingEnded(
  workflow: OnboardingLogWorkflow,
  ending: OnboardingEnding,
): boolean {
  if (ending.status !== "complete" || !ending.result) return false;
  if (expectedOnboardingEndings.has(ending.result)) return false;
  logDiagnostic("warn", "onboarding_ended", {
    workflow,
    phase: "terminal",
    resultStatus: ending.result,
    reason:
      ending.ineligibilityReason ?? ending.existingSource ?? ending.result,
    subscriberCount: ending.eligibilitySubscriberCount ?? "unknown",
    postId: ending.postId ?? "none",
    operationId: ending.operationId ?? "none",
    record: "R-W5-11",
  });
  return true;
}
