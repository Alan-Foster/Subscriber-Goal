import { afterEach, describe, expect, it, vi } from "vitest";
import {
  logOnboardingLockBusy,
  logOnboardingPaused,
  logOnboardingPrerequisiteDecision,
} from "./onboardingDecisionLogs";

afterEach(() => vi.restoreAllMocks());

function parsed(line: unknown): Record<string, unknown> {
  return JSON.parse(String(line).replace("[diagnostic] ", "")) as Record<
    string,
    unknown
  >;
}

describe("onboarding decision logs", () => {
  it("logs a deferral at info with its reason and next run", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logOnboardingPrerequisiteDecision(
      "onboarding_subscriber_goal",
      "app_account_unknown",
      "onboarding:op",
      { attempts: 2, retryAt: Date.UTC(2026, 11, 5) },
    );
    expect(parsed(info.mock.calls[0]?.[0])).toEqual({
      event: "onboarding_goal_prerequisite_deferred",
      workflow: "onboarding_subscriber_goal",
      phase: "prerequisite",
      reason: "app_account_unknown",
      operationId: "onboarding:op",
      attempts: 2,
      nextRunAt: Date.UTC(2026, 11, 5),
      nextRunAtIso: "2026-12-05T00:00:00.000Z",
    });
  });

  it.each([
    ["onboarding_subscriber_goal", "onboarding_goal_prerequisites_exhausted"],
    ["onboarding_reminder", "onboarding_reminder_prerequisites_exhausted"],
  ] as const)("logs %s exhaustion at error as %s", (workflow, event) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logOnboardingPrerequisiteDecision(
      workflow,
      "eligibility_subreddit_type",
      "onboarding:op",
      { attempts: 9, retryAt: null },
    );
    expect(parsed(error.mock.calls[0]?.[0])).toMatchObject({
      event,
      workflow,
      reason: "eligibility_subreddit_type",
      attempts: 9,
      nextRunAt: "none",
    });
  });

  it("logs pauses and lock-busy skips at info with a reason", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logOnboardingPaused("onboarding_reminder", "dispatch_check");
    logOnboardingLockBusy("onboarding_subscriber_goal", "community_lease");
    expect(info.mock.calls.map(([line]) => parsed(line))).toEqual([
      {
        event: "onboarding_paused",
        workflow: "onboarding_reminder",
        phase: "dispatch_check",
        reason: "automation_disabled",
      },
      {
        event: "onboarding_skipped",
        workflow: "onboarding_subscriber_goal",
        phase: "lock",
        reason: "lock_busy",
        lock: "community_lease",
      },
    ]);
  });
});
