import {
  getAutomaticGoalEligibility,
  type AutomaticGoalIneligibilityReason,
} from "./automaticGoalEligibility";
import { onboardingMinimumSubscriberCount } from "./onboardingConfig";

// "subreddit_not_sfw" is legacy only: older versions stored it, and onboarding
// now creates goals in NSFW subreddits on purpose (maintainer decision on audit
// record R-W5-06, 2026-12-05). It is never produced, but it stays in the type
// and the parser so stored state from those versions still reads, and upgrade
// reconciliation can re-arm it.
export type OnboardingIneligibilityReason =
  "subscriber_count" | "subreddit_not_sfw" | AutomaticGoalIneligibilityReason;

export type OnboardingEligibility = {
  eligible: boolean;
  subscriberCount: number;
  subredditType: string;
  isSfw: boolean;
  safetyStatus: "sfw" | "nsfw" | "unknown";
  reason?: OnboardingIneligibilityReason;
  /**
   * False when Reddit returned no usable subscriber count. The result is then
   * ineligible with reason "subscriber_count" for older callers, but it is not
   * evidence: automated work defers instead of recording it (03A, D12).
   */
  subscriberCountKnown: boolean;
};

export function isKnownSubscriberCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function getOnboardingEligibility(subreddit: {
  numberOfSubscribers: number;
  type?: unknown;
  nsfw?: unknown;
}): OnboardingEligibility {
  const automaticEligibility = getAutomaticGoalEligibility(subreddit);
  const subscriberCountKnown = isKnownSubscriberCount(
    subreddit.numberOfSubscribers,
  );
  if (
    !subscriberCountKnown ||
    !(subreddit.numberOfSubscribers >= onboardingMinimumSubscriberCount)
  ) {
    return {
      subscriberCountKnown,
      eligible: false,
      subscriberCount: subreddit.numberOfSubscribers,
      subredditType: automaticEligibility.subredditType,
      isSfw: automaticEligibility.isSfw,
      safetyStatus: automaticEligibility.safetyStatus,
      reason: "subscriber_count",
    };
  }
  if (!automaticEligibility.eligible) {
    return {
      subscriberCountKnown,
      eligible: false,
      subscriberCount: subreddit.numberOfSubscribers,
      subredditType: automaticEligibility.subredditType,
      isSfw: automaticEligibility.isSfw,
      safetyStatus: automaticEligibility.safetyStatus,
      reason: automaticEligibility.reason,
    };
  }
  return {
    subscriberCountKnown,
    eligible: true,
    subscriberCount: subreddit.numberOfSubscribers,
    subredditType: automaticEligibility.subredditType,
    isSfw: automaticEligibility.isSfw,
    safetyStatus: automaticEligibility.safetyStatus,
  };
}

export function isOnboardingIneligibilityReason(
  value: string | undefined,
): value is OnboardingIneligibilityReason {
  return (
    value === "subscriber_count" ||
    value === "subreddit_not_public" ||
    value === "subreddit_not_sfw"
  );
}
