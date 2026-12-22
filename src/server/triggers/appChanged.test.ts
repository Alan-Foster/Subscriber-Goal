import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  context: {
    subredditName: undefined as string | undefined,
    subredditId: undefined as string | undefined,
    appVersion: "1.2.3",
  },
  getCurrentSubreddit: vi.fn(),
  offerRecovery: vi.fn(),
  readRedisHash: vi.fn(),
  ensureSavedSubredditDisplayName: vi.fn(),
  getOnboardingSubscriberGoalState: vi.fn(),
  getOnboardingReminderState: vi.fn(),
  initializeOnboardingSubscriberGoal: vi.fn(),
  markOnboardingSubscriberGoalIneligible: vi.fn(),
  markOnboardingReminderIneligible: vi.fn(),
  scheduleOnboardingReminder: vi.fn(),
  reconcileOnboardingForLifecycle: vi.fn(),
  getTrackedPosts: vi.fn(),
  queueUpdates: vi.fn(),
  initializePostKindMigration: vi.fn(),
  initializeLegacyAfterSubscribeActionMigration: vi.fn(),
  processLegacyAfterSubscribeActionMigrationBatch: vi.fn(),
  getSubscriberGoalCandidatePostIds: vi.fn(),
  ensureSubscriberGoalPostFlair: vi.fn(),
  backfillSubscriberGoalPostFlair: vi.fn(),
  reconcileSubscriberGoalHighlights: vi.fn(),
  ensureCommunityPostActivityBackfill: vi.fn(),
  rememberAppInstaller: vi.fn(),
  recordLifecycleAndScheduleRecovery: vi.fn(),
  checkAppAccountHealth: vi.fn(),
  scheduleAppRepair: vi.fn(),
}));

vi.mock("../core/reinstallRecovery", () => ({
  offerReinstallRecovery: hoisted.offerRecovery,
}));

vi.mock("@devvit/web/server", () => ({
  context: hoisted.context,
  reddit: {
    getCurrentSubreddit: hoisted.getCurrentSubreddit,
  },
  redis: { hGetAll: hoisted.readRedisHash },
  scheduler: {},
}));

vi.mock("../data/subredditDisplayNameData", () => ({
  ensureSavedSubredditDisplayName: hoisted.ensureSavedSubredditDisplayName,
}));

vi.mock("../core/onboardingSubscriberGoal", async (importOriginal) => ({
  AUTOMATIC_ONBOARDING_ENABLED: true,
  getOnboardingEligibility: (
    await importOriginal<typeof import("../core/onboardingSubscriberGoal")>()
  ).getOnboardingEligibility,
  initializeOnboardingSubscriberGoal:
    hoisted.initializeOnboardingSubscriberGoal,
  getOnboardingSubscriberGoalState: hoisted.getOnboardingSubscriberGoalState,
  markOnboardingSubscriberGoalIneligible:
    hoisted.markOnboardingSubscriberGoalIneligible,
  onboardingMinimumSubscriberCount: 1_000,
}));

vi.mock("../core/onboardingWarning", () => ({
  getOnboardingReminderState: hoisted.getOnboardingReminderState,
  markOnboardingReminderIneligible: hoisted.markOnboardingReminderIneligible,
  scheduleOnboardingReminder: hoisted.scheduleOnboardingReminder,
}));

vi.mock("../core/onboardingLifecycle", async (importOriginal) => ({
  getDeferredLifecycleReason: (
    await importOriginal<typeof import("../core/onboardingLifecycle")>()
  ).getDeferredLifecycleReason,
  reconcileOnboardingForLifecycle: hoisted.reconcileOnboardingForLifecycle,
}));

vi.mock("../data/updaterData", () => ({
  getTrackedPosts: hoisted.getTrackedPosts,
  queueUpdates: hoisted.queueUpdates,
}));

vi.mock("../data/postKindMigration", () => ({
  initializePostKindMigration: hoisted.initializePostKindMigration,
}));

vi.mock("../data/legacyAfterSubscribeActionMigration", () => ({
  initializeLegacyAfterSubscribeActionMigration:
    hoisted.initializeLegacyAfterSubscribeActionMigration,
  processLegacyAfterSubscribeActionMigrationBatch:
    hoisted.processLegacyAfterSubscribeActionMigrationBatch,
}));

vi.mock("../data/subscriberGoalCandidates", () => ({
  getSubscriberGoalCandidatePostIds: hoisted.getSubscriberGoalCandidatePostIds,
}));

vi.mock("../core/subscriberGoalPostFlair", () => ({
  ensureSubscriberGoalPostFlair: hoisted.ensureSubscriberGoalPostFlair,
  backfillSubscriberGoalPostFlair: hoisted.backfillSubscriberGoalPostFlair,
}));

vi.mock("../utils/redditUtils", () => ({
  reconcileSubscriberGoalHighlights: hoisted.reconcileSubscriberGoalHighlights,
}));

vi.mock("../data/ctaActivity", () => ({
  ensureCommunityPostActivityBackfill:
    hoisted.ensureCommunityPostActivityBackfill,
}));

vi.mock("../core/appAccountHealth", () => ({
  rememberAppInstaller: hoisted.rememberAppInstaller,
  checkAppAccountHealth: hoisted.checkAppAccountHealth,
}));
vi.mock("../core/appAccountRecovery", () => ({
  recordLifecycleAndScheduleRecovery:
    hoisted.recordLifecycleAndScheduleRecovery,
}));

vi.mock("../core/appRepair", () => ({
  scheduleAppRepair: hoisted.scheduleAppRepair,
}));

import { onAppChanged, shouldInitializeReleaseOnboarding } from "./appChanged";
import { OnboardingWorkflowLockBusyError } from "../core/onboardingState";

describe("onAppChanged", () => {
  it("13A preserves the installation name across read failure and concurrent save", async () => {
    const { FakeRedisImpl } = await import("../testing/faultHarness");
    const actual = await vi.importActual<
      typeof import("../data/subredditDisplayNameData")
    >("../data/subredditDisplayNameData");
    const data = new FakeRedisImpl();
    const key = actual.subredditDisplayNameKey;
    hoisted.context.subredditName = "ExampleSub";
    hoisted.ensureSavedSubredditDisplayName.mockImplementation(
      (_store: unknown, name: string) =>
        actual.ensureSavedSubredditDisplayName(
          data as unknown as Parameters<
            typeof actual.ensureSavedSubredditDisplayName
          >[0],
          name,
        ),
    );
    const warn = vi.spyOn(console, "warn");
    try {
      vi.spyOn(data, "get").mockRejectedValueOnce(
        new Error("13 INTERNAL: upstream unavailable"),
      );
      await onAppChanged();
      expect(await data.get(key)).toBeUndefined();
      expect(warn.mock.calls.flat().join(" ")).toContain(
        "subreddit_display_name",
      );
      vi.spyOn(data, "get").mockImplementationOnce(async () => {
        await data.set(key, "EXAMPLEsub");
        return undefined;
      });
      await onAppChanged();
      await onAppChanged();
      expect(await data.get(key)).toBe("EXAMPLEsub");
      const other = new FakeRedisImpl();
      await actual.ensureSavedSubredditDisplayName(
        other as unknown as Parameters<
          typeof actual.ensureSavedSubredditDisplayName
        >[0],
        "Other",
      );
      expect(await other.get(key)).toBe("Other");
      expect(await data.get(key)).toBe("EXAMPLEsub");
    } finally {
      warn.mockRestore();
    }
  });
  it("uses the automation flag for lifecycle initialization", () => {
    expect(shouldInitializeReleaseOnboarding("upgrade", true)).toBe(true);
    expect(shouldInitializeReleaseOnboarding("upgrade", false)).toBe(false);
    expect(shouldInitializeReleaseOnboarding("install", false)).toBe(false);
  });
  beforeEach(() => {
    hoisted.context.subredditName = undefined;
    hoisted.context.subredditId = undefined;
    hoisted.offerRecovery.mockReset();
    hoisted.getCurrentSubreddit.mockReset();
    hoisted.readRedisHash.mockReset().mockResolvedValue({});
    hoisted.getCurrentSubreddit.mockResolvedValue({
      id: "t5_subgoal",
      name: "SubGoal",
      type: "public",
      numberOfSubscribers: 1_001,
      nsfw: false,
    });
    hoisted.ensureSavedSubredditDisplayName.mockReset();
    hoisted.getOnboardingSubscriberGoalState.mockReset();
    hoisted.getOnboardingReminderState.mockReset();
    hoisted.initializeOnboardingSubscriberGoal.mockReset();
    hoisted.markOnboardingSubscriberGoalIneligible.mockReset();
    hoisted.markOnboardingReminderIneligible.mockReset();
    hoisted.scheduleOnboardingReminder.mockReset();
    hoisted.reconcileOnboardingForLifecycle.mockReset();
    hoisted.getTrackedPosts.mockReset();
    hoisted.queueUpdates.mockReset();
    hoisted.initializePostKindMigration.mockReset();
    hoisted.initializeLegacyAfterSubscribeActionMigration.mockReset();
    hoisted.processLegacyAfterSubscribeActionMigrationBatch.mockReset();
    hoisted.getSubscriberGoalCandidatePostIds.mockReset();
    hoisted.ensureSubscriberGoalPostFlair.mockReset();
    hoisted.backfillSubscriberGoalPostFlair.mockReset();
    hoisted.reconcileSubscriberGoalHighlights.mockReset();
    hoisted.ensureCommunityPostActivityBackfill.mockReset();
    hoisted.rememberAppInstaller.mockReset();
    hoisted.recordLifecycleAndScheduleRecovery.mockReset();
    hoisted.recordLifecycleAndScheduleRecovery.mockResolvedValue("incident-1");
    hoisted.checkAppAccountHealth.mockReset();
    hoisted.scheduleAppRepair.mockReset();
    hoisted.ensureCommunityPostActivityBackfill.mockResolvedValue(undefined);
    hoisted.rememberAppInstaller.mockResolvedValue(undefined);
    hoisted.checkAppAccountHealth.mockResolvedValue({ healthy: true });
    hoisted.scheduleAppRepair.mockResolvedValue(undefined);
    hoisted.getTrackedPosts.mockResolvedValue([]);
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue(undefined);
    hoisted.getOnboardingReminderState.mockResolvedValue(undefined);
    hoisted.initializeOnboardingSubscriberGoal.mockResolvedValue(undefined);
    hoisted.markOnboardingSubscriberGoalIneligible.mockResolvedValue(undefined);
    hoisted.markOnboardingReminderIneligible.mockResolvedValue(true);
    hoisted.scheduleOnboardingReminder.mockResolvedValue(undefined);
    hoisted.reconcileOnboardingForLifecycle.mockResolvedValue({
      status: "unchanged",
      reason: "active_workflow_preserved",
    });
    hoisted.initializePostKindMigration.mockResolvedValue(undefined);
    hoisted.initializeLegacyAfterSubscribeActionMigration.mockResolvedValue(
      undefined,
    );
    hoisted.processLegacyAfterSubscribeActionMigrationBatch.mockResolvedValue(
      {},
    );
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([]);
    hoisted.ensureSubscriberGoalPostFlair.mockResolvedValue({ id: "flair_1" });
    hoisted.backfillSubscriberGoalPostFlair.mockResolvedValue({
      applied: 0,
      failed: [],
    });
    hoisted.reconcileSubscriberGoalHighlights.mockResolvedValue({
      unstickied: [],
      failed: [],
    });
  });

  it("skips gracefully when lifecycle trigger has no subreddit context", async () => {
    await expect(onAppChanged()).resolves.toBeUndefined();

    expect(hoisted.getCurrentSubreddit).not.toHaveBeenCalled();
    expect(hoisted.ensureSavedSubredditDisplayName).not.toHaveBeenCalled();
    expect(hoisted.initializeOnboardingSubscriberGoal).not.toHaveBeenCalled();
    expect(hoisted.scheduleOnboardingReminder).not.toHaveBeenCalled();
    expect(hoisted.queueUpdates).not.toHaveBeenCalled();
  });

  it("uses subredditName from context and resolves the subreddit for lifecycle repairs", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getCurrentSubreddit.mockResolvedValue({
      id: "t5_subgoal",
      name: "SubGoal",
      type: "public",
      numberOfSubscribers: 1_001,
    });

    await expect(onAppChanged()).resolves.toBeUndefined();

    expect(hoisted.getCurrentSubreddit).not.toHaveBeenCalled();
    expect(hoisted.ensureSavedSubredditDisplayName).toHaveBeenCalledWith(
      expect.anything(),
      "SubGoal",
    );
    expect(hoisted.initializeOnboardingSubscriberGoal).not.toHaveBeenCalled();
    expect(hoisted.scheduleOnboardingReminder).not.toHaveBeenCalled();
    expect(hoisted.scheduleAppRepair).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      undefined,
      {
        force: false,
        reason: "lifecycle_unknown",
        lifecycleAppVersion: "1.2.3",
      },
    );
    expect(hoisted.initializePostKindMigration).not.toHaveBeenCalled();
    expect(
      hoisted.initializeLegacyAfterSubscribeActionMigration,
    ).not.toHaveBeenCalled();
    expect(
      hoisted.processLegacyAfterSubscribeActionMigrationBatch,
    ).not.toHaveBeenCalled();
  });

  it("leaves onboarding timers off when only prior Post Data is available", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.reconcileOnboardingForLifecycle.mockResolvedValueOnce({
      status: "unchanged",
      reason: "post_data_only",
    });
    await onAppChanged({
      lifecycleSource: "install",
      installerUsername: "InstallingMod",
    });
    expect(hoisted.initializeOnboardingSubscriberGoal).not.toHaveBeenCalled();
    expect(hoisted.scheduleOnboardingReminder).not.toHaveBeenCalled();
  });

  it.each([2, 1500])(
    "offers recovery on install only for unresolved posts at %i members",
    async (count) => {
      hoisted.context.subredditName = "SubGoal";
      hoisted.getCurrentSubreddit.mockResolvedValue({
        id: "t5_subgoal",
        name: "SubGoal",
        type: "public",
        numberOfSubscribers: count,
      });
      hoisted.reconcileOnboardingForLifecycle.mockResolvedValue({
        status: "unchanged",
        reason: "post_data_only",
      });
      await onAppChanged({ lifecycleSource: "install" });
      expect(hoisted.offerRecovery).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ id: "t5_subgoal" }),
        expect.objectContaining({ eligible: count >= 1000 }),
      );
      await onAppChanged({ lifecycleSource: "upgrade" });
      expect(hoisted.offerRecovery).toHaveBeenCalledTimes(1);
      expect(hoisted.scheduleOnboardingReminder).not.toHaveBeenCalled();
      expect(hoisted.initializeOnboardingSubscriberGoal).not.toHaveBeenCalled();
    },
  );
  it.each(["existing", "completed"])(
    "does not suggest replacement for %s goals",
    async (status) => {
      hoisted.context.subredditName = "SubGoal";
      hoisted.reconcileOnboardingForLifecycle.mockResolvedValueOnce({ status });
      await onAppChanged({ lifecycleSource: "install" });
      expect(hoisted.offerRecovery).not.toHaveBeenCalled();
    },
  );

  it("initializes onboarding for installations", async () => {
    hoisted.context.subredditName = "SubGoal";

    await onAppChanged({
      lifecycleSource: "install",
      installerUsername: "InstallingMod",
    });

    expect(hoisted.initializeOnboardingSubscriberGoal).toHaveBeenCalledWith(
      expect.anything(),
      { lifecycleSource: "install" },
    );
    expect(hoisted.scheduleOnboardingReminder).toHaveBeenCalledWith(
      expect.anything(),
      { lifecycleSource: "install" },
    );
    expect(hoisted.reconcileOnboardingForLifecycle).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { lifecycleSource: "install", allowOnboardingRearm: true },
    );
    expect(hoisted.getCurrentSubreddit).toHaveBeenCalledOnce();
    expect(hoisted.rememberAppInstaller).toHaveBeenCalledWith(
      expect.anything(),
      "InstallingMod",
    );
    expect(hoisted.recordLifecycleAndScheduleRecovery).toHaveBeenCalledWith({
      redis: expect.anything(),
      scheduler: expect.anything(),
      lifecycleSource: "install",
      subredditName: "SubGoal",
      installerUsername: "InstallingMod",
    });
    expect(hoisted.scheduleAppRepair).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      undefined,
      {
        force: true,
        reason: "lifecycle_install",
        lifecycleAppVersion: "1.2.3",
      },
    );
    expect(hoisted.ensureSubscriberGoalPostFlair).not.toHaveBeenCalled();
    expect(hoisted.reconcileSubscriberGoalHighlights).not.toHaveBeenCalled();
  });

  it.each([
    "community_mutation_in_progress",
    "onboarding_lock_busy",
    "legacy_workflow_in_progress",
  ])(
    "hands an upgrade reconciliation deferred by %s to app repair and logs it as contention (R-S9-17, #209)",
    async (reason) => {
      hoisted.context.subredditName = "SubGoal";
      hoisted.reconcileOnboardingForLifecycle.mockResolvedValueOnce({
        status: "unchanged",
        reason,
      });
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      await onAppChanged({ lifecycleSource: "upgrade" });

      expect(hoisted.reconcileOnboardingForLifecycle).toHaveBeenCalledOnce();
      expect(hoisted.scheduleAppRepair).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.any(Number),
        undefined,
        {
          force: true,
          reason: "lifecycle_upgrade",
          lifecycleOnboarding: {
            source: "upgrade",
            allowOnboardingRearm: true,
            reason,
          },
        },
      );
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `onboarding_lifecycle_reconciliation_skipped.*"lifecycleSource":"upgrade".*"reason":"${reason}".*"recovery":"app_repair"`,
          ),
        ),
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining("onboarding_lifecycle_reconciliation_skipped"),
      );
      info.mockRestore();
      warn.mockRestore();
    },
  );

  it("does not hand a reconciliation that ran to app repair", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.reconcileOnboardingForLifecycle.mockResolvedValueOnce({
      status: "unchanged",
      reason: "unparseable_nonempty_state_preserved",
    });

    await onAppChanged({ lifecycleSource: "upgrade" });

    expect(hoisted.scheduleAppRepair).toHaveBeenCalledOnce();
    expect(hoisted.scheduleAppRepair).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      undefined,
      {
        force: true,
        reason: "lifecycle_upgrade",
        lifecycleAppVersion: "1.2.3",
      },
    );
  });

  it("initializes release-scoped onboarding during upgrades", async () => {
    hoisted.context.subredditName = "SubGoal";
    const reminderNextRunAt = Date.parse("2026-09-17T14:00:00.000Z");
    hoisted.getOnboardingSubscriberGoalState.mockResolvedValue({
      status: "awaiting_warning",
      armedAt: reminderNextRunAt - 60_000,
      operationId: "onboarding:test",
    });
    hoisted.getOnboardingReminderState.mockResolvedValue({
      status: "pending",
      nextRunAt: reminderNextRunAt,
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    await onAppChanged({ lifecycleSource: "upgrade" });

    expect(hoisted.initializeOnboardingSubscriberGoal).toHaveBeenCalledWith(
      expect.anything(),
      { lifecycleSource: "upgrade" },
    );
    expect(hoisted.scheduleOnboardingReminder).toHaveBeenCalledWith(
      expect.anything(),
      { lifecycleSource: "upgrade" },
    );
    expect(hoisted.reconcileOnboardingForLifecycle).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { lifecycleSource: "upgrade", allowOnboardingRearm: true },
    );
    expect(hoisted.getCurrentSubreddit).toHaveBeenCalledOnce();
    expect(hoisted.recordLifecycleAndScheduleRecovery).toHaveBeenCalledWith({
      redis: expect.anything(),
      scheduler: expect.anything(),
      lifecycleSource: "upgrade",
      subredditName: "SubGoal",
    });
    expect(hoisted.scheduleAppRepair).toHaveBeenCalled();
    expect(
      hoisted.processLegacyAfterSubscribeActionMigrationBatch,
    ).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"onboarding_lifecycle_setup_complete"'),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('"nextAction":"awaiting_modmail_timer"'),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining("reminderNextRunAt=2026-09-17T14:00:00.000Z"),
    );
  });

  it("does not re-arm a community that is still below the minimum", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getCurrentSubreddit.mockResolvedValue({
      id: "t5_subgoal",
      name: "SubGoal",
      type: "public",
      numberOfSubscribers: 39,
      nsfw: false,
    });

    await onAppChanged({ lifecycleSource: "upgrade" });

    expect(hoisted.reconcileOnboardingForLifecycle).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { lifecycleSource: "upgrade", allowOnboardingRearm: false },
    );
    expect(hoisted.markOnboardingReminderIneligible).toHaveBeenCalledWith(
      expect.anything(),
      39,
      expect.any(Number),
      "subscriber_count",
    );
    expect(hoisted.markOnboardingSubscriberGoalIneligible).toHaveBeenCalledWith(
      expect.anything(),
      39,
      expect.any(Number),
      "subscriber_count",
    );
  });

  it("skips both ineligible marks on a busy workflow lock with a log, and still finishes setup (#209 B2)", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getCurrentSubreddit.mockResolvedValue({
      id: "t5_subgoal",
      name: "SubGoal",
      type: "public",
      numberOfSubscribers: 39,
      nsfw: false,
    });
    hoisted.markOnboardingReminderIneligible.mockResolvedValue(false);
    hoisted.markOnboardingSubscriberGoalIneligible.mockRejectedValue(
      new OnboardingWorkflowLockBusyError(),
    );
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    await expect(
      onAppChanged({ lifecycleSource: "upgrade" }),
    ).resolves.toBeUndefined();

    for (const mark of ["reminder", "goal"]) {
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `onboarding_lifecycle_ineligible_skipped.*"mark":"${mark}".*"reason":"lock_busy"`,
          ),
        ),
      );
    }
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining("onboarding_lifecycle_setup_complete"),
    );
    info.mockRestore();
  });

  it("still fails the trigger when an ineligible mark fails for another reason", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getCurrentSubreddit.mockResolvedValue({
      id: "t5_subgoal",
      name: "SubGoal",
      type: "public",
      numberOfSubscribers: 39,
      nsfw: false,
    });
    hoisted.markOnboardingSubscriberGoalIneligible.mockRejectedValue(
      new Error("redis unavailable"),
    );

    await expect(onAppChanged({ lifecycleSource: "upgrade" })).rejects.toThrow(
      "redis unavailable",
    );
  });

  it.each(["install", "upgrade"] as const)(
    "keeps %s onboarding pending when the subreddit type is unknown (R-W5-12, #344)",
    async (lifecycleSource) => {
      hoisted.context.subredditName = "SubGoal";
      hoisted.getCurrentSubreddit.mockResolvedValue({
        id: "t5_subgoal",
        name: "SubGoal",
        type: undefined,
        numberOfSubscribers: 1_001,
        nsfw: false,
      });

      await onAppChanged({ lifecycleSource });

      expect(hoisted.markOnboardingReminderIneligible).not.toHaveBeenCalled();
      expect(
        hoisted.markOnboardingSubscriberGoalIneligible,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["install", NaN],
    ["upgrade", NaN],
    ["install", 0],
    ["upgrade", 0],
  ] as const)(
    "keeps %s onboarding pending when Reddit returns no usable subscriber count: %s (R-W5-12, #541)",
    async (lifecycleSource, numberOfSubscribers) => {
      hoisted.context.subredditName = "SubGoal";
      hoisted.getCurrentSubreddit.mockResolvedValue({
        id: "t5_subgoal",
        name: "SubGoal",
        type: "public",
        numberOfSubscribers,
        nsfw: false,
      });

      await expect(onAppChanged({ lifecycleSource })).resolves.not.toThrow();

      expect(hoisted.reconcileOnboardingForLifecycle).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { lifecycleSource, allowOnboardingRearm: false },
      );
      expect(hoisted.markOnboardingReminderIneligible).not.toHaveBeenCalled();
      expect(
        hoisted.markOnboardingSubscriberGoalIneligible,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["install", "restricted"],
    ["upgrade", "private"],
  ] as const)(
    "marks %s onboarding terminally ineligible for a %s subreddit",
    async (lifecycleSource, type) => {
      hoisted.context.subredditName = "SubGoal";
      hoisted.getCurrentSubreddit.mockResolvedValue({
        id: "t5_subgoal",
        name: "SubGoal",
        type,
        numberOfSubscribers: 1_001,
      });

      await onAppChanged({ lifecycleSource });

      expect(hoisted.initializeOnboardingSubscriberGoal).toHaveBeenCalledWith(
        expect.anything(),
        { lifecycleSource },
      );
      expect(hoisted.scheduleOnboardingReminder).toHaveBeenCalledWith(
        expect.anything(),
        { lifecycleSource },
      );
      expect(hoisted.markOnboardingReminderIneligible).toHaveBeenCalledWith(
        expect.anything(),
        1_001,
        expect.any(Number),
        "subreddit_not_public",
      );
      expect(
        hoisted.markOnboardingSubscriberGoalIneligible,
      ).toHaveBeenCalledWith(
        expect.anything(),
        1_001,
        expect.any(Number),
        "subreddit_not_public",
      );
      expect(hoisted.reconcileOnboardingForLifecycle).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { lifecycleSource, allowOnboardingRearm: false },
      );
    },
  );

  it("arms onboarding and the reminder for a public NSFW subreddit", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getCurrentSubreddit.mockResolvedValue({
      id: "t5_subgoal",
      name: "SubGoal",
      type: "public",
      numberOfSubscribers: 1_001,
      nsfw: true,
    });

    await onAppChanged({ lifecycleSource: "install" });

    expect(hoisted.markOnboardingReminderIneligible).not.toHaveBeenCalled();
    expect(
      hoisted.markOnboardingSubscriberGoalIneligible,
    ).not.toHaveBeenCalled();
    expect(hoisted.initializeOnboardingSubscriberGoal).toHaveBeenCalledWith(
      expect.anything(),
      { lifecycleSource: "install" },
    );
    expect(hoisted.scheduleOnboardingReminder).toHaveBeenCalledWith(
      expect.anything(),
      { lifecycleSource: "install" },
    );
    expect(hoisted.reconcileOnboardingForLifecycle).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { lifecycleSource: "install", allowOnboardingRearm: true },
    );
  });

  it("does not arm install onboarding when eligibility lookup fails", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getCurrentSubreddit.mockRejectedValue(
      new Error("reddit unavailable"),
    );

    await expect(onAppChanged({ lifecycleSource: "install" })).rejects.toThrow(
      "reddit unavailable",
    );

    expect(hoisted.initializeOnboardingSubscriberGoal).not.toHaveBeenCalled();
    expect(hoisted.scheduleOnboardingReminder).not.toHaveBeenCalled();
  });

  it.each([
    ["getCurrentSubreddit", "onboarding_eligibility"],
    ["initializeOnboardingSubscriberGoal", "onboarding_goal_arm"],
    ["scheduleOnboardingReminder", "onboarding_reminder_schedule"],
    ["scheduleAppRepair", "lifecycle_repair_schedule"],
  ] as const)(
    "reports a single %s failure with phase %s",
    async (method, phase) => {
      hoisted.context.subredditName = "SubGoal";
      const error = new Error("13 INTERNAL: upstream unavailable");
      hoisted[method].mockRejectedValueOnce(error);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(
          onAppChanged({ lifecycleSource: "upgrade" }),
        ).rejects.toThrow(error);
        const phaseFailures = warn.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.startsWith("[diagnostic] "))
          .map((line) => JSON.parse(line.slice("[diagnostic] ".length)))
          .filter(({ event }) => event === "app_changed_phase_failed");
        expect(phaseFailures).toEqual([
          expect.objectContaining({ phase, lifecycleSource: "upgrade" }),
        ]);
        if (method === "scheduleOnboardingReminder") {
          expect(
            hoisted.initializeOnboardingSubscriberGoal,
          ).toHaveBeenCalledOnce();
        }
      } finally {
        warn.mockRestore();
      }
    },
  );
  it("defers discovery and migrations to the scheduler repair job", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValueOnce([
      "t3_registered",
    ]);
    hoisted.getTrackedPosts.mockResolvedValue(["t3_tracked"]);

    await onAppChanged({ lifecycleSource: "upgrade" });

    expect(hoisted.scheduleAppRepair).toHaveBeenCalledOnce();
    expect(hoisted.getSubscriberGoalCandidatePostIds).not.toHaveBeenCalled();
    expect(hoisted.getTrackedPosts).not.toHaveBeenCalled();
  });

  it("does not perform Reddit repair work synchronously", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.ensureSubscriberGoalPostFlair.mockRejectedValue(
      new Error("flair permission denied"),
    );

    await expect(
      onAppChanged({ lifecycleSource: "upgrade" }),
    ).resolves.toBeUndefined();

    expect(hoisted.scheduleAppRepair).toHaveBeenCalled();
    expect(hoisted.reconcileSubscriberGoalHighlights).not.toHaveBeenCalled();
    expect(hoisted.initializePostKindMigration).not.toHaveBeenCalled();
    for (const key of [
      "subscriber_stats_migration_state",
      "recent_subscriber_index_migration_state",
      "subscriber_stats_erased_user_ids",
    ]) {
      expect(hoisted.readRedisHash).not.toHaveBeenCalledWith(key);
    }
  });

  it("continues independent initialization after an early phase fails", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.ensureSavedSubredditDisplayName.mockRejectedValue(
      new Error("redis temporarily unavailable"),
    );

    await expect(
      onAppChanged({ lifecycleSource: "install" }),
    ).resolves.toBeUndefined();

    expect(hoisted.initializeOnboardingSubscriberGoal).toHaveBeenCalled();
    expect(
      hoisted.initializeLegacyAfterSubscribeActionMigration,
    ).not.toHaveBeenCalled();
  });

  it("throws when the durable repair marker cannot be written", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.scheduleAppRepair.mockRejectedValue(new Error("redis unavailable"));

    await expect(onAppChanged({ lifecycleSource: "upgrade" })).rejects.toThrow(
      "redis unavailable",
    );
    expect(hoisted.ensureSavedSubredditDisplayName).not.toHaveBeenCalled();
  });

  it("requests a lifecycle retry when subreddit resolution fails", async () => {
    hoisted.context.subredditId = "t5_abc";
    hoisted.getCurrentSubreddit.mockRejectedValue(new Error("no context"));

    await expect(onAppChanged()).rejects.toThrow("no context");

    expect(hoisted.getCurrentSubreddit).toHaveBeenCalledTimes(1);
    expect(hoisted.ensureSavedSubredditDisplayName).not.toHaveBeenCalled();
  });

  it("logs and recovers cleanly when display-name initialization fails under concurrent lifecycle triggers", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.ensureSavedSubredditDisplayName
      .mockRejectedValueOnce(new Error("redis timeout"))
      .mockResolvedValueOnce("SubGoal");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        Promise.all([
          onAppChanged({ lifecycleSource: "install" }),
          onAppChanged({ lifecycleSource: "upgrade" }),
        ]),
      ).resolves.toEqual([undefined, undefined]);
      expect(hoisted.ensureSavedSubredditDisplayName).toHaveBeenCalledTimes(2);
      expect(
        warn.mock.calls.some((args) =>
          String(args[0]).includes("display_name"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
