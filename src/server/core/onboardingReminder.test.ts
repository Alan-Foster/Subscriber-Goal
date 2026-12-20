import {
  onboardingSubscriberGoalLockKey as onboardingReminderLockKey,
  onboardingSubscriberGoalStateKey,
  onboardingWarningFields,
  readOnboardingWarningFields,
} from "./onboardingState";
import { watchTestString } from "../testing/testHashWatch";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  ensureExistingSubscriberGoalHighlighted: vi.fn(),
  getOnboardingSubscriberGoalState: vi.fn(),
  initializeOnboardingSubscriberGoal: vi.fn(),
  markOnboardingSubscriberGoalExisting: vi.fn(),
  markOnboardingSubscriberGoalIneligible: vi.fn(),
  markOnboardingSubscriberGoalCancelled: vi.fn(),
  markOnboardingSubscriberGoalCompleted: vi.fn(),
  scheduleOnboardingSubscriberGoalAfterWarning: vi.fn(),
  saveOnboardingState: vi.fn(),
  checkAppAccountHealth: vi.fn(),
  reconcileCompletedGoal: vi.fn(),
  findLiveHighlightedSubscriberGoalCandidates: vi.fn(),
}));

vi.mock("./highlightReconciliation", () => ({
  ensureExistingSubscriberGoalHighlighted:
    hoisted.ensureExistingSubscriberGoalHighlighted,
}));
vi.mock("./goalDiscovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./goalDiscovery")>()),
  getDetectionDiagnosticsFromError: () => undefined,
}));

vi.mock("./onboardingSubscriberGoal", async (importOriginal) => ({
  AUTOMATIC_ONBOARDING_ENABLED: true,
  getOnboardingEligibility: (
    await importOriginal<typeof import("./onboardingSubscriberGoal")>()
  ).getOnboardingEligibility,
  isExpectedCompletedReplacement: (
    await importOriginal<typeof import("./onboardingSubscriberGoal")>()
  ).isExpectedCompletedReplacement,
  logOnboardingGoalScheduled: vi.fn(),
  getOnboardingSubscriberGoalState: hoisted.getOnboardingSubscriberGoalState,
  initializeOnboardingSubscriberGoal:
    hoisted.initializeOnboardingSubscriberGoal,
  markOnboardingSubscriberGoalExisting:
    hoisted.markOnboardingSubscriberGoalExisting,
  markOnboardingSubscriberGoalExistingNotHighlighted: vi.fn(
    (store, _postId, _source, _nowMs, _error, _held, warning) =>
      persistMockWarning(store, warning),
  ),
  markOnboardingSubscriberGoalIneligible:
    hoisted.markOnboardingSubscriberGoalIneligible,
  markOnboardingSubscriberGoalCancelled:
    hoisted.markOnboardingSubscriberGoalCancelled,
  markOnboardingSubscriberGoalCompleted:
    hoisted.markOnboardingSubscriberGoalCompleted,
  onboardingMinimumSubscriberCount: 1_000,
  onboardingMaxAttempts: 3,
  selectOnboardingGoalStaggerMinutes: () => 1,
  selectOnboardingRetryDelayMs: () => 5 * 60 * 1000,
  scheduleOnboardingSubscriberGoalAfterWarning:
    hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
  saveOnboardingState: hoisted.saveOnboardingState,
}));

vi.mock("./completedGoalReconciliation", () => ({
  reconcileCompletedGoal: hoisted.reconcileCompletedGoal,
}));

vi.mock("./appAccountHealth", () => ({
  checkAppAccountHealth: hoisted.checkAppAccountHealth,
}));

vi.mock("../data/liveSubscriberGoalHighlights", () => ({
  findLiveHighlightedSubscriberGoalCandidates:
    hoisted.findLiveHighlightedSubscriberGoalCandidates,
}));

import {
  buildOnboardingReminderMessage,
  onboardingReminderDelayMs,
  onboardingReminderStaggerMaxMinutes,
  onboardingReminderStaggerMinMinutes,
  processDueOnboardingReminder,
  scheduleOnboardingReminder,
  selectOnboardingReminderStaggerMinutes,
} from "./onboardingWarning";
import {
  onboardingGoalBaseDelayMs,
  onboardingGoalStaggerMaxMinutes,
  onboardingGoalStaggerMinMinutes,
} from "./onboardingConfig";
import {
  CommunityGoalMutationInProgressError,
  communityGoalMutationLockKey,
} from "./communityGoalMutation";

async function persistMockWarning(
  store: InMemoryRedis,
  warning?: Record<string, string>,
): Promise<void> {
  if (warning)
    await store.hSet(
      onboardingSubscriberGoalStateKey,
      onboardingWarningFields(warning),
    );
}

class InMemoryRedis {
  watch(key: string) {
    return watchTestString(this, key);
  }

  hashes = new Map<string, Map<string, string>>();
  values = new Map<string, string>();

  async hGetAll(key: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }

  async hSet(key: string, values: Record<string, string>): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(values)) hash.set(field, value);
    this.hashes.set(key, hash);
  }

  async set(
    key: string,
    value: string,
    options?: { nx?: boolean },
  ): Promise<void> {
    if (options?.nx && this.values.has(key)) return;
    this.values.set(key, value);
  }

  async hGet(key: string, field: string): Promise<string | undefined> {
    return (await this.hGetAll(key))[field];
  }
  async hDel(key: string, fields: string[]): Promise<void> {
    for (const field of fields) this.hashes.get(key)?.delete(field);
  }

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
  }
}

const nowMs = Date.parse("2026-08-29T12:00:00.000Z");

function createReddit() {
  return {
    getCurrentSubreddit: vi.fn().mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_001,
      type: "public",
      nsfw: false,
    }),
    modMail: { createModNotification: vi.fn().mockResolvedValue(undefined) },
  };
}

describe("onboarding reminder", () => {
  let redis: InMemoryRedis;
  let reddit: ReturnType<typeof createReddit>;

  beforeEach(() => {
    vi.restoreAllMocks();
    redis = new InMemoryRedis();
    reddit = createReddit();
    vi.spyOn(Math, "random").mockReturnValue(0);
    hoisted.getOnboardingSubscriberGoalState.mockReset();
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
      version: 4,
      status: "awaiting_warning",
      lifecycleSource: "upgrade",
      armedAt: nowMs,
      creationStaggerMinutes: 1,
      attemptCount: 0,
      lastAttemptAt: "",
      lastRetryDelayMs: 0,
      completedAt: "",
      result: "",
      createdPostId: "",
      errorMessage: "",
    });
    hoisted.markOnboardingSubscriberGoalCancelled
      .mockReset()
      .mockImplementation(
        async (store, _result, _nowMs, _errorMessage, _lock, warning) => {
          if (warning)
            await store.hSet(
              onboardingSubscriberGoalStateKey,
              onboardingWarningFields(warning),
            );
        },
      );
    hoisted.initializeOnboardingSubscriberGoal.mockReset();
    hoisted.initializeOnboardingSubscriberGoal.mockResolvedValue(undefined);
    hoisted.markOnboardingSubscriberGoalExisting.mockReset();
    hoisted.markOnboardingSubscriberGoalExisting.mockImplementation(
      (store, _postId, _source, _nowMs, _held, warning) =>
        persistMockWarning(store, warning),
    );
    hoisted.scheduleOnboardingSubscriberGoalAfterWarning.mockReset();
    hoisted.scheduleOnboardingSubscriberGoalAfterWarning.mockImplementation(
      async (store, _sentAt, _lockHeld, warning) => {
        if (warning)
          await store.hSet(
            onboardingSubscriberGoalStateKey,
            onboardingWarningFields(warning),
          );
      },
    );
    hoisted.saveOnboardingState.mockReset();
    hoisted.saveOnboardingState.mockImplementation((store, _goal, warning) =>
      persistMockWarning(store, warning),
    );
    hoisted.ensureExistingSubscriberGoalHighlighted.mockReset();
    hoisted.markOnboardingSubscriberGoalIneligible.mockReset();
    hoisted.markOnboardingSubscriberGoalIneligible.mockImplementation(
      (store, _count, _nowMs, _reason, _held, warning) =>
        persistMockWarning(store, warning),
    );
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "missing",
      candidateCount: 0,
      highlightedClassicCount: 0,
      highlightedProtectedCount: 0,
      highlightedAmbiguousCount: 0,
      classicPostsUnhighlighted: [],
      protectedPinsPreserved: [],
      trackedInspected: 0,
      registeredInspected: 0,
      queuedInspected: 0,
      persistedInspected: 0,
      highlightedInspected: 0,
      searchInspected: 0,
      recentInspected: 0,
      validated: 0,
      stalePruned: 0,
      failed: 0,
    });
    hoisted.markOnboardingSubscriberGoalCompleted.mockReset();
    hoisted.markOnboardingSubscriberGoalCompleted.mockImplementation(
      (store, _postId, _source, _result, _nowMs, _held, warning) =>
        persistMockWarning(store, warning),
    );
    hoisted.reconcileCompletedGoal.mockReset();
    hoisted.reconcileCompletedGoal.mockResolvedValue({
      outcome: "replacement_scheduled",
      sourcePostId: "t3_completed",
    });
    hoisted.checkAppAccountHealth.mockReset();
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "healthy",
      healthy: true,
      appUsername: "subscriber-goal",
      permissions: ["posts"],
      notification: "not_needed",
    });
    hoisted.findLiveHighlightedSubscriberGoalCandidates.mockReset();
    hoisted.findLiveHighlightedSubscriberGoalCandidates.mockResolvedValue([]);
  });

  it("builds an accurate staggered upgrade warning", () => {
    const message = buildOnboardingReminderMessage("ExampleSub", "upgrade");

    expect(message.bodyMarkdown).toContain(
      "wait 24-hour, then try for up to 1,000 minutes",
    );
    expect(message.bodyMarkdown).toContain(
      "The community must remain eligible",
    );
    expect(message.bodyMarkdown).not.toContain("23 hours and 59 minutes");
    expect(onboardingGoalBaseDelayMs).toBe(1_440 * 60 * 1000);
    expect(onboardingGoalStaggerMaxMinutes).toBe(1_000);
  });

  it("explains completed-goal replacement without claiming no highlighted goal exists", () => {
    const message = buildOnboardingReminderMessage(
      "ExampleSub",
      "upgrade",
      "en",
      "orphaned_completed_goal",
    );

    expect(message.bodyMarkdown).toContain(
      "The previous milestone is complete.",
    );
    expect(message.bodyMarkdown).toContain(
      "no active Subscriber Goal or action post is found",
    );
    expect(message.bodyMarkdown).not.toContain(
      "If a highlighted Subscriber Goal does not already exist",
    );
  });

  it("selects inclusive reminder stagger boundaries", () => {
    expect(onboardingReminderStaggerMinMinutes).toBe(1);
    expect(onboardingReminderStaggerMaxMinutes).toBe(300);
    expect(selectOnboardingReminderStaggerMinutes(0)).toBe(
      onboardingReminderStaggerMinMinutes,
    );
    expect(selectOnboardingReminderStaggerMinutes(1)).toBe(
      onboardingReminderStaggerMaxMinutes,
    );
    expect(
      onboardingReminderStaggerMinMinutes +
        onboardingGoalBaseDelayMs / (60 * 1000) +
        onboardingGoalStaggerMinMinutes,
    ).toBe(1_442);
    expect(
      onboardingReminderStaggerMaxMinutes +
        onboardingGoalBaseDelayMs / (60 * 1000) +
        onboardingGoalStaggerMaxMinutes,
    ).toBe(2_740);
  });

  it("persists the configured maximum reminder delay", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });

    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      reminderStaggerMinutes: String(onboardingReminderStaggerMaxMinutes),
      nextRunAt: String(
        nowMs + onboardingReminderStaggerMaxMinutes * 60 * 1000,
      ),
    });
  });

  it("keeps one reminder offset under concurrent NX initialization", async () => {
    await Promise.all([
      scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      }),
      scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "upgrade",
        nowMs: nowMs + 1,
      }),
    ]);
    const first = await readOnboardingWarningFields(redis as never);
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs: nowMs + 2,
    });
    await expect(readOnboardingWarningFields(redis as never)).resolves.toEqual(
      first,
    );
  });

  it("defers the warning when an existing goal's identity is unknown (#225, #344)", async () => {
    vi.spyOn(console, "info");
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "missing",
      eligiblePostIds: [],
      unknownPostIds: ["t3_legacy"],
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const dueAt = nowMs + onboardingReminderDelayMs;

    await processDueOnboardingReminder({
      reddit: reddit as never,
      redis: redis as never,
      nowMs: dueAt,
    });

    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_warning_suppressed","workflow":"onboarding_reminder"',
      ),
    );
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    const fields = await readOnboardingWarningFields(redis as never);
    expect(fields.status).toBe("pending");
    expect(Number(fields.nextRunAt)).toBeGreaterThan(dueAt);
  });

  it("ends quietly as ineligible when the count is still 0 after the retry window (#541)", async () => {
    const { automaticGoalPrerequisiteMaxAgeMs } =
      await import("./automaticGoalRetry");
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
      version: "onboarding_subscriber_goal_v4",
      status: "awaiting_warning",
      lifecycleSource: "install",
      armedAt: nowMs,
      creationStaggerMinutes: 1,
      operationId: "onboarding:zero-count",
    });
    reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 0,
      type: "public",
    });
    await scheduleOnboardingReminder(redis as never, { nowMs });
    const start = nowMs + onboardingReminderDelayMs;
    for (const at of [start, start + automaticGoalPrerequisiteMaxAgeMs])
      await processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: at,
      });

    expect(await readOnboardingWarningFields(redis as never)).toMatchObject({
      status: "complete",
      result: "ineligible",
      ineligibilityReason: "subscriber_count",
    });
    expect(hoisted.saveOnboardingState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: "complete",
        resultStatus: "ineligible",
        ineligibilityReason: "subscriber_count",
      }),
      expect.objectContaining({ result: "ineligible" }),
    );
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it.each([
    ["uncertain type, then 0", [undefined, 5_000], ["public", 0]],
    ["NaN, then 0", ["public", NaN], ["public", 0]],
    ["0, then NaN", ["public", 0], ["public", NaN]],
    ["NaN throughout", ["public", NaN], ["public", NaN]],
  ] as const)(
    "sends the failure notice when the count was not 0 for the whole retry window: %s (#541)",
    async (_name, first, last) => {
      const { automaticGoalPrerequisiteMaxAgeMs } =
        await import("./automaticGoalRetry");
      hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
        version: "onboarding_subscriber_goal_v4",
        status: "awaiting_warning",
        lifecycleSource: "install",
        armedAt: nowMs,
        creationStaggerMinutes: 1,
        operationId: "onboarding:late-zero-count",
      });
      await scheduleOnboardingReminder(redis as never, { nowMs });
      const start = nowMs + onboardingReminderDelayMs;
      for (const [at, [type, numberOfSubscribers]] of [
        [start, first],
        [start + automaticGoalPrerequisiteMaxAgeMs, last],
      ] as const) {
        reddit.getCurrentSubreddit.mockResolvedValue({
          id: "t5_example",
          name: "ExampleSub",
          numberOfSubscribers,
          type: type as never,
        });
        await processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: at,
        });
      }

      const warning = await readOnboardingWarningFields(redis as never);
      expect(warning).toMatchObject({
        status: "complete",
        result: "retry_exhausted",
      });
      expect(warning.ineligibilityReason ?? "").toBe("");
      expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    },
  );

  it.each([NaN, 0])(
    "defers the warning instead of cancelling when the subscriber count is unusable: %s (R-W5-12, #541)",
    async (numberOfSubscribers) => {
      reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers,
        type: "public",
      });
      await scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      const dueAt = nowMs + onboardingReminderDelayMs;

      const summary = await processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: dueAt,
      });

      expect(summary.status).not.toBe("ineligible");
      expect(
        hoisted.markOnboardingSubscriberGoalIneligible,
      ).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      const fields = await readOnboardingWarningFields(redis as never);
      expect(fields.status).toBe("pending");
      expect(Number(fields.nextRunAt)).toBeGreaterThan(dueAt);
    },
  );

  it.each([1, 39])(
    "sends no warning and cancels automatic creation at %i subscribers",
    async (numberOfSubscribers) => {
      reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers,
        type: "public",
      });
      await scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });

      await expect(
        processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: nowMs + onboardingReminderDelayMs,
        }),
      ).resolves.toMatchObject({
        status: "ineligible",
        eligibilitySubscriberCount: numberOfSubscribers,
      });
      expect(
        hoisted.markOnboardingSubscriberGoalIneligible,
      ).toHaveBeenCalledWith(
        expect.anything(),
        numberOfSubscribers,
        nowMs + onboardingReminderDelayMs,
        "subscriber_count",
        true,
        expect.objectContaining({ result: "ineligible" }),
      );
      expect(
        hoisted.ensureExistingSubscriberGoalHighlighted,
      ).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      await expect(
        readOnboardingWarningFields(redis as never),
      ).resolves.toMatchObject({
        result: "ineligible",
        eligibilitySubscriberCount: String(numberOfSubscribers),
        ineligibilityReason: "subscriber_count",
      });
    },
  );

  it("keeps a community with exactly 1,000 subscribers eligible", async () => {
    reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_000,
      type: "public",
      nsfw: false,
    });
    await scheduleOnboardingReminder(redis as never, { nowMs });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "sent" });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
  });

  it.each(["restricted", "private", undefined])(
    "sends no warning for a %s subreddit with enough subscribers",
    async (type) => {
      reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 1_001,
        type,
      });
      await scheduleOnboardingReminder(redis as never, { nowMs });

      await expect(
        processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: nowMs + onboardingReminderDelayMs,
        }),
      ).resolves.toMatchObject(
        type === undefined
          ? { status: "not_due" }
          : { status: "ineligible", eligibilitySubscriberCount: 1_001 },
      );
      expect(
        hoisted.ensureExistingSubscriberGoalHighlighted,
      ).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    },
  );

  it("sends a warning for an eligible public NSFW subreddit with no goal", async () => {
    reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_001,
      type: "public",
      nsfw: true,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "sent" });

    expect(hoisted.ensureExistingSubscriberGoalHighlighted).toHaveBeenCalled();
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
  });

  it("builds the requested moderator-facing introduction", () => {
    const message = buildOnboardingReminderMessage("ExampleSub");

    expect(message.subject).toContain("r/ExampleSub");
    expect(message.bodyMarkdown).toContain(
      "https://developers.reddit.com/apps/subscriber-goal",
    );
    expect(message.bodyMarkdown).toContain("u/Alan-Foster");
    expect(message.bodyMarkdown).toContain(
      "wait 24-hour, then try for up to 1,000 minutes",
    );
    expect(message.bodyMarkdown).not.toContain("or update");
  });

  it("waits one minute, then sends one modmail when no goal exists", async () => {
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs - 1,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "sent" });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledTimes(1);
    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs + 60_000,
      }),
    ).resolves.toMatchObject({ status: "complete" });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledTimes(1);
  });

  it.each(["classic", "tiny", "cta", "ambiguous"] as const)(
    "suppresses warning dispatch when a highlighted %s experience appears after reconciliation",
    async (classification) => {
      const infoSpy = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      await scheduleOnboardingReminder(redis as never, { nowMs });
      hoisted.findLiveHighlightedSubscriberGoalCandidates.mockResolvedValue([
        {
          postId: "t3_late_highlight",
          post: { id: "t3_late_highlight" },
          classification,
          classificationConfidence:
            classification === "ambiguous" ? "ambiguous" : "explicit",
          discoveryOrder: 0,
        },
      ]);

      await expect(
        processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: nowMs + onboardingReminderDelayMs,
        }),
      ).resolves.toMatchObject({
        status: "failed",
        errorMessage: expect.stringContaining("t3_late_highlight"),
      });

      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      await expect(
        readOnboardingWarningFields(redis as never),
      ).resolves.toMatchObject({
        status: "pending",
        result: "failed",
        attempts: "1",
      });
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('"event":"onboarding_modmail_suppressed"'),
      );
    },
  );

  it("allows an orphaned-goal warning when the only live highlight is its expected completed source", async () => {
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
      version: "onboarding_subscriber_goal_v4",
      status: "awaiting_warning",
      lifecycleSource: "upgrade",
      armedAt: nowMs,
      creationStaggerMinutes: 10,
      operationId: "onboarding:orphan",
      intent: "orphaned_completed_goal",
      replacementSourcePostId: "t3_expected_completed",
    });
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "completed",
      postId: "t3_expected_completed",
      source: "highlighted",
      classification: "classic",
      completedTime: nowMs - 60_000,
      candidateCount: 1,
    });
    hoisted.findLiveHighlightedSubscriberGoalCandidates.mockResolvedValue([
      {
        postId: "t3_expected_completed",
        post: { id: "t3_expected_completed" },
        classification: "classic",
        classificationConfidence: "explicit",
        discoveryOrder: 0,
      },
    ]);
    await scheduleOnboardingReminder(redis as never, { nowMs });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "sent" });

    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    expect(
      hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
    ).toHaveBeenCalledWith(
      expect.anything(),
      nowMs + onboardingReminderDelayMs,
      true,
      expect.objectContaining({ result: "sent" }),
    );
  });

  it("retries without dispatch when the final live Highlights read fails", async () => {
    await scheduleOnboardingReminder(redis as never, { nowMs });
    hoisted.findLiveHighlightedSubscriberGoalCandidates.mockRejectedValue(
      new Error("final Highlights read unavailable"),
    );

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "failed",
      errorMessage: "Error: final Highlights read unavailable",
    });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      status: "pending",
      result: "failed",
      attempts: "1",
    });
  });

  it.each([
    "registered",
    "tracked",
    "queued",
    "persisted",
    "highlighted",
    "recent",
  ] as const)(
    "suppresses modmail when the detector finds an existing %s goal",
    async (source) => {
      await scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
        status: "existing",
        candidateCount: 1,
        highlightedClassicCount: source === "highlighted" ? 1 : 0,
        highlightedProtectedCount: 0,
        highlightedAmbiguousCount: 0,
        classicPostsUnhighlighted: [],
        protectedPinsPreserved: [],
        postId: "t3_existing",
        source,
        trackedInspected: source === "tracked" ? 1 : 0,
        highlightedInspected: source === "highlighted" ? 3 : 0,
        recentInspected: source === "recent" ? 2 : 0,
      });

      await expect(
        processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: nowMs + onboardingReminderDelayMs,
        }),
      ).resolves.toMatchObject({
        status: "existing",
        postId: "t3_existing",
        existingSource: source,
      });
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      await expect(
        readOnboardingWarningFields(redis as never),
      ).resolves.toMatchObject({
        status: "complete",
        result: "existing",
      });
    },
  );

  it("does not repin a completed goal discovered by a delayed upgrade reminder", async () => {
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "completed",
      candidateCount: 1,
      highlightedClassicCount: 0,
      highlightedProtectedCount: 0,
      highlightedAmbiguousCount: 0,
      classicPostsUnhighlighted: [],
      protectedPinsPreserved: [],
      postId: "t3_completed",
      source: "recent",
      completedTime: nowMs - 48 * 60 * 60 * 1000,
      autoCreateNextGoal: true,
      registeredInspected: 0,
      trackedInspected: 0,
      queuedInspected: 0,
      persistedInspected: 0,
      highlightedInspected: 0,
      searchInspected: 0,
      recentInspected: 1,
      validated: 1,
      stalePruned: 0,
      failed: 0,
    });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "existing", postId: "t3_completed" });

    expect(hoisted.reconcileCompletedGoal).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleSource: "upgrade",
        sourcePostId: "t3_completed",
      }),
    );
    expect(hoisted.markOnboardingSubscriberGoalCompleted).toHaveBeenCalled();
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("keeps completed-goal reconciliation retryable when the community mutation lease contends", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "completed",
      candidateCount: 1,
      highlightedClassicCount: 0,
      highlightedProtectedCount: 0,
      highlightedAmbiguousCount: 0,
      classicPostsUnhighlighted: [],
      protectedPinsPreserved: [],
      postId: "t3_completed",
      source: "recent",
      completedTime: nowMs - 48 * 60 * 60 * 1000,
      autoCreateNextGoal: true,
      registeredInspected: 0,
      trackedInspected: 0,
      queuedInspected: 0,
      persistedInspected: 0,
      highlightedInspected: 0,
      searchInspected: 0,
      recentInspected: 1,
      validated: 1,
      stalePruned: 0,
      failed: 0,
    });
    hoisted.reconcileCompletedGoal.mockRejectedValueOnce(
      new CommunityGoalMutationInProgressError(),
    );

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "failed" });

    const pending = await readOnboardingWarningFields(redis as never);
    expect(pending).toMatchObject({
      status: "pending",
      attempts: "1",
      result: "failed",
    });
    expect(
      hoisted.markOnboardingSubscriberGoalCompleted,
    ).not.toHaveBeenCalled();

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: Number(pending.nextRunAt),
      }),
    ).resolves.toMatchObject({ status: "existing", postId: "t3_completed" });

    expect(hoisted.reconcileCompletedGoal).toHaveBeenCalledTimes(2);
    expect(
      hoisted.markOnboardingSubscriberGoalCompleted,
    ).toHaveBeenCalledOnce();
    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({ status: "complete" });
  });

  it("does not send duplicate modmail while another scheduler run holds the lock", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    await scheduleOnboardingReminder(redis as never, { nowMs });
    await redis.set(onboardingReminderLockKey, "other-run");

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    // R-W5-15: the skipped run is logged with its reason.
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_skipped","workflow":"onboarding_reminder","phase":"lock","reason":"lock_busy","lock":"onboarding_lock"',
      ),
    );
  });

  it("logs a skipped run while the community lease is busy and keeps the warning due (R-S9-18)", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    await scheduleOnboardingReminder(redis as never, { nowMs });
    const before = await readOnboardingWarningFields(redis as never);
    await redis.set(communityGoalMutationLockKey, "manual-creation");

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_skipped","workflow":"onboarding_reminder","phase":"lock","reason":"lock_busy","lock":"community_lease"',
      ),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"community_lease_busy","workflow":"community_goal_mutation","phase":"acquire","reason":"lock_busy","label":"onboarding_reminder"',
      ),
    );
    await expect(readOnboardingWarningFields(redis as never)).resolves.toEqual(
      before,
    );
    await expect(redis.get(communityGoalMutationLockKey)).resolves.toBe(
      "manual-creation",
    );
  });

  it("defers without cancelling the goal when Manage Posts cannot be verified", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    await scheduleOnboardingReminder(redis as never, { nowMs });
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "unknown",
      healthy: false,
      permissions: [],
      notification: "not_needed",
    });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(hoisted.checkAppAccountHealth).toHaveBeenCalledWith(
      expect.objectContaining({
        notify: false,
        scheduleUnknownRetry: false,
      }),
    );
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      status: "pending",
    });
    expect(warnSpy).not.toHaveBeenCalled();
    // R-W5-15: the deferral prints its reason instead of nothing.
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_reminder_prerequisite_deferred","workflow":"onboarding_reminder","phase":"prerequisite","reason":"app_account_unverified"',
      ),
    );
    expect(
      hoisted.markOnboardingSubscriberGoalCancelled,
    ).not.toHaveBeenCalled();
  });

  it.each(["orphaned_completed_goal", "missing_goal"] as const)(
    "pauses %s upgrade onboarding until app-account permissions recover",
    async (intent) => {
      hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
        version: "onboarding_subscriber_goal_v4",
        status: "awaiting_warning",
        lifecycleSource: "upgrade",
        armedAt: nowMs,
        creationStaggerMinutes: 10,
        operationId: "onboarding:test",
        intent,
        ...(intent === "orphaned_completed_goal"
          ? { replacementSourcePostId: "t3_completed" }
          : {}),
      });
      hoisted.checkAppAccountHealth.mockResolvedValue({
        status: "unhealthy",
        healthy: false,
        permissions: [],
        notification: "not_needed",
      });
      await scheduleOnboardingReminder(redis as never, { nowMs });

      await expect(
        processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: nowMs + onboardingReminderDelayMs,
        }),
      ).resolves.toMatchObject({ status: "paused" });
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      expect(hoisted.saveOnboardingState).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ pausedForAccountRecovery: true }),
        expect.objectContaining({ status: "pending" }),
      );
      await expect(
        readOnboardingWarningFields(redis as never),
      ).resolves.toMatchObject({ status: "pending" });
    },
  );

  it.each(["unknown", "unhealthy"])(
    "keeps the onboarding goal recoverable when reminder health is %s",
    async (status) => {
      hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
        version: "onboarding_subscriber_goal_v4",
        status: "awaiting_warning",
        lifecycleSource: "install",
        armedAt: nowMs,
        creationStaggerMinutes: 1,
        operationId: "onboarding:reminder-retry",
      });
      await scheduleOnboardingReminder(redis as never, { nowMs });
      hoisted.checkAppAccountHealth.mockResolvedValue({
        status,
        healthy: false,
      });
      const run = (at: number) =>
        processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: at,
        });
      const start = nowMs + onboardingReminderDelayMs;
      await run(start);
      const pending = await readOnboardingWarningFields(redis as never);
      expect(pending).toMatchObject({ status: "pending" });
      expect(
        hoisted.markOnboardingSubscriberGoalCancelled,
      ).not.toHaveBeenCalled();
      expect(hoisted.saveOnboardingState).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: "complete" }),
        expect.anything(),
      );
      hoisted.checkAppAccountHealth.mockResolvedValue({
        status: "healthy",
        healthy: true,
      });
      await expect(run(Number(pending.nextRunAt))).resolves.toMatchObject({
        status: "sent",
      });
      expect(
        hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
      ).toHaveBeenCalledOnce();
      expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    },
  );

  it("exhausts deferred reminder permission checks after 48 hours without writing cancelled_permission", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { automaticGoalPrerequisiteMaxAgeMs } =
      await import("./automaticGoalRetry");
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
      version: "onboarding_subscriber_goal_v4",
      status: "awaiting_warning",
      lifecycleSource: "install",
      armedAt: nowMs,
      creationStaggerMinutes: 1,
      operationId: "onboarding:reminder-ceiling",
    });
    await scheduleOnboardingReminder(redis as never, { nowMs });
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "unknown",
      healthy: false,
    });
    const run = (at: number) =>
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: at,
      });
    const start = nowMs + onboardingReminderDelayMs;
    await run(start);
    await expect(
      run(start + automaticGoalPrerequisiteMaxAgeMs),
    ).resolves.toMatchObject({ status: "complete" });
    expect(await readOnboardingWarningFields(redis as never)).toMatchObject({
      status: "complete",
      result: "retry_exhausted",
    });
    expect(hoisted.saveOnboardingState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: "complete",
        resultStatus: "retry_exhausted",
      }),
      expect.objectContaining({ result: "retry_exhausted" }),
    );
    // R-W5-15: exhaustion ends onboarding, so it logs at error.
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_reminder_prerequisites_exhausted","workflow":"onboarding_reminder","phase":"prerequisite","reason":"app_account_unverified"',
      ),
    );
    await run(start + automaticGoalPrerequisiteMaxAgeMs + 1);
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    expect(
      hoisted.markOnboardingSubscriberGoalCancelled,
    ).not.toHaveBeenCalled();
  });

  it("keeps reminders pending during known removals beyond ordinary retry limits", async () => {
    const {
      PostTemporarilyUnavailableError,
      temporarilyRemovedPostRecheckDelayMs: hour,
    } = await import("../utils/postStatus");
    await scheduleOnboardingReminder(redis as never, { nowMs });
    const healthyInventory =
      await hoisted.ensureExistingSubscriberGoalHighlighted();
    hoisted.ensureExistingSubscriberGoalHighlighted.mockRejectedValue(
      new PostTemporarilyUnavailableError("t3_paused", "automod_filtered"),
    );
    const run = (at: number) =>
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: at,
      });
    let at = nowMs + onboardingReminderDelayMs;
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(run(at)).resolves.toMatchObject({ status: "not_due" });
      expect(await readOnboardingWarningFields(redis as never)).toMatchObject({
        status: "pending",
        attempts: "0",
        nextRunAt: String(at + hour),
      });
      at += 24 * hour;
    }
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    expect(
      hoisted.markOnboardingSubscriberGoalCancelled,
    ).not.toHaveBeenCalled();
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue(
      healthyInventory,
    );
    await expect(run(at)).resolves.toMatchObject({ status: "sent" });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
  });

  it("keeps upgrade account recovery paused beyond 48 hours and resumes without an exhaustion notice", async () => {
    const {
      automaticGoalPrerequisiteMaxAgeMs,
      automaticGoalPrerequisiteRetriesKey,
    } = await import("./automaticGoalRetry");
    let goal: Record<string, unknown> = {
      version: "onboarding_subscriber_goal_v4",
      status: "awaiting_warning",
      lifecycleSource: "upgrade",
      armedAt: nowMs,
      creationStaggerMinutes: 10,
      operationId: "onboarding:long-account-recovery",
      intent: "missing_goal",
    };
    hoisted.getOnboardingSubscriberGoalState.mockImplementation(
      async () => goal,
    );
    hoisted.saveOnboardingState.mockImplementation(
      async (store, nextGoal, warning) => {
        await persistMockWarning(store, warning);
        goal = nextGoal;
      },
    );
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "unknown",
      healthy: false,
    });
    await scheduleOnboardingReminder(redis as never, { nowMs });
    const start = nowMs + onboardingReminderDelayMs;
    const fields = {
      [String(goal.operationId)]: "7",
      [`${String(goal.operationId)}:firstDeferredAt`]: String(
        start - automaticGoalPrerequisiteMaxAgeMs,
      ),
    };
    await redis.hSet(automaticGoalPrerequisiteRetriesKey, fields);
    const run = (at: number) =>
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: at,
      });
    for (const at of [
      start,
      start + automaticGoalPrerequisiteMaxAgeMs + 300_000,
    ]) {
      await expect(run(at)).resolves.toMatchObject({ status: "paused" });
      expect(goal).toMatchObject({
        status: "awaiting_warning",
        pausedForAccountRecovery: true,
        operationId: "onboarding:long-account-recovery",
      });
      expect(await readOnboardingWarningFields(redis as never)).toMatchObject({
        status: "pending",
        nextRunAt: String(at + 300_000),
      });
      expect(await redis.hGetAll(automaticGoalPrerequisiteRetriesKey)).toEqual(
        fields,
      );
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      hoisted.checkAppAccountHealth.mockResolvedValue({
        status: "unhealthy",
        healthy: false,
      });
    }
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "healthy",
      healthy: true,
    });
    const pending = await readOnboardingWarningFields(redis as never);
    await expect(run(Number(pending.nextRunAt))).resolves.toMatchObject({
      status: "not_due",
    });
    expect(goal).not.toHaveProperty("pausedForAccountRecovery");
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    const resumed = await readOnboardingWarningFields(redis as never);
    await expect(run(Number(resumed.nextRunAt))).resolves.toMatchObject({
      status: "sent",
    });
    expect(
      reddit.modMail.createModNotification,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        subject: expect.not.stringContaining("needs attention"),
      }),
    );
    expect(
      hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
    ).toHaveBeenCalledOnce();
    expect(await redis.hGetAll(automaticGoalPrerequisiteRetriesKey)).toEqual(
      {},
    );
  });

  it("selects fresh warning and creation staggers after account recovery", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
      version: "onboarding_subscriber_goal_v4",
      status: "awaiting_warning",
      lifecycleSource: "upgrade",
      armedAt: nowMs,
      creationStaggerMinutes: 999,
      operationId: "onboarding:test",
      intent: "missing_goal",
      pausedForAccountRecovery: true,
    });
    await scheduleOnboardingReminder(redis as never, { nowMs });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(hoisted.saveOnboardingState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        armedAt: nowMs + onboardingReminderDelayMs,
        creationStaggerMinutes: 1,
        operationId: "onboarding:test",
      }),
      expect.objectContaining({ status: "pending" }),
    );
    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      status: "pending",
      nextRunAt: String(
        nowMs +
          onboardingReminderDelayMs +
          onboardingReminderStaggerMinMinutes * 60_000,
      ),
    });
  });

  it("selects fresh staggers after recovery when only the expected predecessor remains", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
      version: "onboarding_subscriber_goal_v4",
      status: "awaiting_warning",
      lifecycleSource: "upgrade",
      armedAt: nowMs,
      creationStaggerMinutes: 999,
      operationId: "onboarding:orphan",
      intent: "orphaned_completed_goal",
      replacementSourcePostId: "t3_expected",
      pausedForAccountRecovery: true,
    });
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "completed",
      postId: "t3_expected",
      source: "tracked",
      classification: "classic",
      completedTime: nowMs - 60_000,
      candidateCount: 1,
    });
    await scheduleOnboardingReminder(redis as never, { nowMs });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(hoisted.saveOnboardingState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        armedAt: nowMs + onboardingReminderDelayMs,
        creationStaggerMinutes: 1,
        operationId: "onboarding:orphan",
        replacementSourcePostId: "t3_expected",
      }),
      expect.objectContaining({ status: "pending" }),
    );
  });

  it.each([
    {
      label: "active classic",
      existing: {
        status: "existing",
        postId: "t3_active",
        source: "tracked",
        classification: "classic",
      },
    },
    {
      label: "protected Tiny",
      existing: {
        status: "existing",
        postId: "t3_tiny",
        source: "tracked",
        classification: "tiny",
      },
    },
    {
      label: "protected Action Button",
      existing: {
        status: "existing",
        postId: "t3_action_button",
        source: "tracked",
        classification: "cta",
      },
    },
    {
      label: "different completed goal",
      existing: {
        status: "completed",
        postId: "t3_new_completed",
        source: "tracked",
        classification: "classic",
        completedTime: nowMs - 60_000,
      },
    },
  ])(
    "stops recovered onboarding for $label before selecting staggers",
    async ({ existing }) => {
      hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
        version: "onboarding_subscriber_goal_v4",
        status: "awaiting_warning",
        lifecycleSource: "upgrade",
        armedAt: nowMs,
        creationStaggerMinutes: 999,
        operationId: "onboarding:test",
        intent: "orphaned_completed_goal",
        replacementSourcePostId: "t3_original_completed",
        pausedForAccountRecovery: true,
      });
      hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
        ...existing,
        candidateCount: 1,
      });
      await scheduleOnboardingReminder(redis as never, { nowMs });

      await expect(
        processDueOnboardingReminder({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: nowMs + onboardingReminderDelayMs,
        }),
      ).resolves.toMatchObject({ status: "existing", postId: existing.postId });
      expect(hoisted.saveOnboardingState).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    },
  );

  it("pauses an armed reminder and re-randomizes it when re-enabled", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await scheduleOnboardingReminder(redis as never, { nowMs });
    const dueAt = nowMs + onboardingReminderDelayMs;

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: dueAt,
        automationEnabled: false,
      }),
    ).resolves.toMatchObject({ status: "paused" });
    expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: dueAt + 1,
        automationEnabled: true,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      status: "pending",
      nextRunAt: String(dueAt + 1 + 60_000),
      pausedAt: "",
    });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("stops pre-dispatch failures after three total attempts", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await scheduleOnboardingReminder(redis as never, { nowMs });
    hoisted.ensureExistingSubscriberGoalHighlighted.mockRejectedValue(
      new Error("lookup unavailable"),
    );

    let runAt = nowMs + onboardingReminderDelayMs;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: runAt,
      });
      const state = await readOnboardingWarningFields(redis as never);
      expect(state.attempts).toBe(String(attempt));
      if (attempt < 3) runAt = Number(state.nextRunAt);
    }

    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      status: "complete",
      result: "retry_exhausted",
      attempts: "3",
    });
    expect(
      hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
    ).toHaveBeenCalledWith(
      expect.anything(),
      runAt,
      true,
      expect.objectContaining({
        status: "complete",
        result: "retry_exhausted",
        attempts: "3",
      }),
      runAt,
    );
    expect(
      hoisted.markOnboardingSubscriberGoalCancelled,
    ).not.toHaveBeenCalled();
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("settles a stale dispatching state without resending and keeps the goal scheduled (R-W5-21)", async () => {
    await scheduleOnboardingReminder(redis as never, { nowMs });
    const oldWarning = await readOnboardingWarningFields(redis as never);
    await redis.hSet(
      onboardingSubscriberGoalStateKey,
      onboardingWarningFields({
        ...oldWarning,
        status: "dispatching",
        dispatchToken: "interrupted-dispatch",
      }),
    );

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    expect(
      hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
    ).toHaveBeenCalledWith(
      expect.anything(),
      nowMs + onboardingReminderDelayMs,
      true,
      expect.objectContaining({ result: "delivery_unknown" }),
      nowMs + onboardingReminderDelayMs,
    );
    expect(
      hoisted.markOnboardingSubscriberGoalCancelled,
    ).not.toHaveBeenCalled();
  });

  it("keeps the goal scheduled when a started modmail dispatch cannot be confirmed (R-W5-21)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await scheduleOnboardingReminder(redis as never, { nowMs });
    reddit.modMail.createModNotification.mockRejectedValue(
      new Error("modmail unavailable"),
    );

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "cancelled",
      errorMessage: "Error: modmail unavailable",
    });
    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      status: "complete",
      result: "delivery_unknown",
    });
    expect(
      hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
    ).toHaveBeenCalledWith(
      expect.anything(),
      nowMs + onboardingReminderDelayMs,
      true,
      expect.objectContaining({
        result: "delivery_unknown",
        errorMessage: "Error: modmail unavailable",
      }),
      nowMs + onboardingReminderDelayMs,
    );
    expect(
      hoisted.markOnboardingSubscriberGoalCancelled,
    ).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"onboarding_modmail_delivery_unknown"'),
    );
  });

  it("keeps the goal scheduled when sent-modmail confirmation cannot be persisted (R-W5-21)", async () => {
    await scheduleOnboardingReminder(redis as never, { nowMs });
    const originalHSet = redis.hSet.bind(redis);
    reddit.modMail.createModNotification.mockImplementation(async () => {
      vi.spyOn(redis, "hSet").mockImplementation(async (key, fields) => {
        if (
          typeof fields.warningState === "string" &&
          JSON.parse(fields.warningState).result === "sent"
        ) {
          throw new Error("confirmation unavailable");
        }
        return originalHSet(key, fields);
      });
    });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + onboardingReminderDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "cancelled",
      errorMessage: "Error: confirmation unavailable",
    });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    await expect(
      readOnboardingWarningFields(redis as never),
    ).resolves.toMatchObject({
      status: "complete",
      result: "delivery_unknown",
    });
    // Once for the "sent" result whose write failed, once when the unknown
    // delivery is settled. Scheduling only acts on a goal still awaiting its
    // warning, so the second call can't move an already scheduled goal.
    expect(
      hoisted.scheduleOnboardingSubscriberGoalAfterWarning,
    ).toHaveBeenCalledTimes(2);
    expect(
      hoisted.scheduleOnboardingSubscriberGoalAfterWarning.mock.calls[1]?.[3],
    ).toMatchObject({ result: "delivery_unknown" });
  });
});
