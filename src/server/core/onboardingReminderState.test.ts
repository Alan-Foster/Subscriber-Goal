import { describe, expect, it } from "vitest";
import {
  parseOnboardingReminderState,
  serializeOnboardingReminderState,
  type OnboardingReminderState,
} from "./onboardingReminderState";

const state: OnboardingReminderState = {
  version: "onboarding_reminder_v3",
  status: "complete",
  nextRunAt: 2000,
  armedAt: 1000,
  lifecycleSource: "upgrade",
  reminderStaggerMinutes: 5,
  sentAt: 2500,
  migratedFromVersion: "onboarding_reminder_v2",
  legacyAttempts: 2,
  startedAt: 2100,
  completedAt: 2600,
  postId: "t3_abc",
  existingSource: "tracked",
  result: "ineligible",
  ineligibilityReason: "subreddit_not_sfw",
  eligibilitySubscriberCount: 1001,
  attempts: 3,
};

describe("onboarding reminder state", () => {
  it("round-trips legacy metadata and keeps the stored field names", () => {
    const serialized = serializeOnboardingReminderState(state);
    expect(serialized).toEqual({
      version: "onboarding_reminder_v3",
      status: "complete",
      nextRunAt: "2000",
      armedAt: "1000",
      lifecycleSource: "upgrade",
      reminderStaggerMinutes: "5",
      sentAt: "2500",
      migratedFromVersion: "onboarding_reminder_v2",
      legacyAttempts: "2",
      eligibilitySubscriberCount: "1001",
      ineligibilityReason: "subreddit_not_sfw",
      startedAt: "2100",
      completedAt: "2600",
      postId: "t3_abc",
      existingSource: "tracked",
      result: "ineligible",
      errorMessage: "",
      attempts: "3",
      pausedAt: "",
      dispatchToken: "",
    });
    expect(parseOnboardingReminderState(serialized)).toEqual(state);
  });

  it("retains the reminder when optional fields are unrecognized", () => {
    const parsed = parseOnboardingReminderState({
      ...serializeOnboardingReminderState(state),
      lifecycleSource: "old_source",
      sentAt: "NaN",
      existingSource: "old_inventory",
      result: "old_result",
    });
    expect(parsed?.lifecycleSource).toBe("unknown");
    expect(parsed).not.toHaveProperty("sentAt");
    expect(parsed).not.toHaveProperty("existingSource");
    expect(parsed).not.toHaveProperty("result");
  });

  it.each([
    { version: "other" },
    { status: "other" },
    { nextRunAt: "Infinity" },
    { armedAt: "NaN" },
    { reminderStaggerMinutes: "-1" },
    { reminderStaggerMinutes: "1.5" },
  ])("rejects an invalid required field %o", (fields) => {
    expect(
      parseOnboardingReminderState({
        ...serializeOnboardingReminderState(state),
        ...fields,
      }),
    ).toBeUndefined();
  });
});
