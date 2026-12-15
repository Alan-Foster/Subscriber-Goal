import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import { saveOnboardingState } from "./onboardingGoalState";
import { mutateGoalTerminalOrSchedule } from "./onboardingGoalFailure";
import {
  saveOnboardingReminderState,
  serializeOnboardingReminderState,
  type OnboardingReminderState,
} from "./onboardingReminderState";
import type { OnboardingSubscriberGoalState } from "./onboardingGoalState";

// R-W5-11: both save helpers print one warn line for a permanent ending
// other than the expected one, and nothing otherwise.

afterEach(() => vi.restoreAllMocks());

const goal: OnboardingSubscriberGoalState = {
  version: "onboarding_subscriber_goal_v4",
  status: "pending",
  armedAt: 1_000,
  lifecycleSource: "upgrade",
  creationStaggerMinutes: 5,
  operationId: "onboarding:op",
};

const reminder: OnboardingReminderState = {
  version: "onboarding_reminder_v3",
  status: "complete",
  nextRunAt: 2_000,
  armedAt: 1_000,
  lifecycleSource: "upgrade",
  reminderStaggerMinutes: 5,
  completedAt: 2_600,
  result: "delivery_unknown",
};

function endedLines(): Record<string, unknown>[] {
  const warn = vi.mocked(console.warn);
  return warn.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes('"event":"onboarding_ended"'))
    .map(
      (line) =>
        JSON.parse(line.replace("[diagnostic] ", "")) as Record<
          string,
          unknown
        >,
    );
}

describe("onboarding ending warnings (R-W5-11)", () => {
  it("warns when the warning alone ends without being sent", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await saveOnboardingReminderState(new FakeRedisImpl() as never, reminder);
    expect(endedLines()).toEqual([
      {
        event: "onboarding_ended",
        workflow: "onboarding_reminder",
        phase: "terminal",
        resultStatus: "delivery_unknown",
        reason: "delivery_unknown",
        subscriberCount: "unknown",
        postId: "none",
        operationId: "none",
        record: "R-W5-11",
      },
    ]);
  });

  it.each([
    ["a sent warning", { ...reminder, result: "sent" as const }],
    [
      "a pending retry",
      { ...reminder, status: "pending" as const, result: "failed" as const },
    ],
  ])("stays quiet for %s", async (_label, state) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await saveOnboardingReminderState(new FakeRedisImpl() as never, state);
    expect(endedLines()).toEqual([]);
  });

  it("names the warning when it ends inside a goal save that keeps the goal open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await saveOnboardingState(
      new FakeRedisImpl() as never,
      goal,
      serializeOnboardingReminderState(reminder),
    );
    expect(endedLines()).toEqual([
      expect.objectContaining({
        workflow: "onboarding_reminder",
        resultStatus: "delivery_unknown",
        operationId: "onboarding:op",
      }),
    ]);
  });

  it("prints one goal line when the goal and its warning end together", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await saveOnboardingState(
      new FakeRedisImpl() as never,
      {
        ...goal,
        status: "complete",
        completedAt: 3_000,
        resultStatus: "retry_exhausted",
      },
      serializeOnboardingReminderState({
        ...reminder,
        result: "retry_exhausted",
      }),
    );
    expect(endedLines()).toEqual([
      expect.objectContaining({
        workflow: "onboarding_subscriber_goal",
        resultStatus: "retry_exhausted",
        operationId: "onboarding:op",
      }),
    ]);
  });

  it("names only the warning when it ends after the goal already ended", async () => {
    const redis = new FakeRedisImpl();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await saveOnboardingState(redis as never, {
      ...goal,
      status: "complete",
      resultStatus: "created",
    });
    await mutateGoalTerminalOrSchedule(
      redis as never,
      3_000,
      (state) => state,
      true,
      serializeOnboardingReminderState({ ...reminder, result: "ineligible" }),
    );
    expect(endedLines()).toEqual([
      expect.objectContaining({
        workflow: "onboarding_reminder",
        resultStatus: "ineligible",
        operationId: "onboarding:op",
      }),
    ]);
  });

  it.each(["created", "replacement_created"] as const)(
    "stays quiet when the goal ends as %s",
    async (resultStatus) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await saveOnboardingState(new FakeRedisImpl() as never, {
        ...goal,
        status: "complete",
        resultStatus,
      });
      expect(endedLines()).toEqual([]);
    },
  );
});
