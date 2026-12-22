import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { watchTestHash, watchTestString } from "../testing/testHashWatch";
import type { ServerAppSettings } from "../settings";
import {
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalSuccessorsKey,
} from "../data/subGoalData";

const hoisted = vi.hoisted(() => ({
  getTrackedPosts: vi.fn(),
  getQueuedUpdates: vi.fn(),
  cancelUpdates: vi.fn(),
  untrackPost: vi.fn(),
  createSubscriberGoal: vi.fn(),
  notifyHighlightFailure: vi.fn(),
  getPostUrl: vi.fn(),
  checkAppAccountHealth: vi.fn(),
}));

vi.mock("../data/updaterData", () => ({
  getTrackedPosts: hoisted.getTrackedPosts,
  getQueuedUpdates: hoisted.getQueuedUpdates,
  cancelUpdates: hoisted.cancelUpdates,
  untrackPost: hoisted.untrackPost,
}));

vi.mock("./createSubscriberGoal", () => ({
  createSubscriberGoal: hoisted.createSubscriberGoal,
  SubscriberGoalCreationOutcomeUnknownError: class extends Error {
    reconciliationStatus: "pending" | "exhausted";
    reconciliationAttempts: number;
    reconciliationNextAt?: number;

    constructor(
      _language?: unknown,
      reconciliation = { status: "pending" as const, attempts: 0 },
    ) {
      super("submission unresolved");
      this.reconciliationStatus = reconciliation.status;
      this.reconciliationAttempts = reconciliation.attempts;
      if ("nextAt" in reconciliation) {
        this.reconciliationNextAt = reconciliation.nextAt as number;
      }
    }
  },
}));

vi.mock("../utils/communityHighlights", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/communityHighlights")>()),
  highlightAndVerifyPost: vi.fn(async () => ({
    status: "highlighted",
    selectedPostId: "t3_existing",
    verifiedHighlighted: true,
    issues: [],
    capacityOutcome: "not_needed",
    cleanupOutcome: "not_needed",
    removedManagedHighlightIds: [],
    preservedHighlightIds: [],
    rollbackOutcome: "not_needed",
  })),
  createFailedHighlightResult: vi.fn(
    (selectedPostId: string, category: string, message: string) => ({
      status: "not_highlighted",
      selectedPostId,
      verifiedHighlighted: false,
      failureCategory: category,
      errorMessage: message,
      issues: [{ category, message, postId: selectedPostId }],
      capacityOutcome: "not_needed",
      cleanupOutcome: "not_needed",
      removedManagedHighlightIds: [],
      preservedHighlightIds: [],
      rollbackOutcome: "not_needed",
    }),
  ),
  highlightVerificationIntervalMs: 5_000,
  highlightVerificationMaxWaitMs: 30_000,
}));

vi.mock("../utils/highlightFailureNotifications", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../utils/highlightFailureNotifications")
  >()),
  notifyHighlightFailureIncident: hoisted.notifyHighlightFailure,
  clearHighlightFailureIncident: vi.fn(),
  clearActiveHighlightFailureIncident: vi.fn(),
  getPostUrl: hoisted.getPostUrl,
}));

vi.mock("./appAccountHealth", () => ({
  checkAppAccountHealth: hoisted.checkAppAccountHealth,
}));

import {
  getOnboardingEligibility,
  initializeOnboardingSubscriberGoal as initializeRawOnboardingSubscriberGoal,
  onboardingGoalBaseDelayMs,
  onboardingGoalStaggerMaxMinutes,
  onboardingGoalStaggerMinMinutes,
  onboardingMinimumSubscriberCount,
  onboardingTinySubscriberThreshold,
  onboardingSubscriberGoalStateKey,
  processDueOnboardingSubscriberGoal,
  scheduleOnboardingSubscriberGoalAfterWarning,
  selectOnboardingGoalStaggerMinutes,
} from "./onboardingSubscriberGoal";
import {
  onboardingSubscriberGoalLockKey,
  onboardingWarningFields,
  readOnboardingWarningFields,
} from "./onboardingState";
import { dispatchOnboardingJob } from "../jobs/onboarding";
import { dueJobsKey } from "../jobs/queue";
import { communityGoalMutationLockKey } from "./communityGoalMutation";
import {
  onboardingReminderStateKey,
  processDueOnboardingReminder,
  scheduleOnboardingReminder,
} from "./onboardingWarning";
import { reconcileOnboardingForLifecycle } from "./onboardingLifecycle";
import { readOnboardingGoalState } from "./onboardingGoalState";
import { reconcileCompletedReminder } from "./onboardingWarningFailure";
import { nextAutomaticGoalPrerequisiteRetry } from "./automaticGoalRetry";
import { SubscriberGoalCreationOutcomeUnknownError } from "./createSubscriberGoal";
import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";

class InMemoryRedis {
  async watch(key: string) {
    return (await this.get(key)) === undefined
      ? watchTestHash(this, key)
      : watchTestString(this, key);
  }

  hashes = new Map<string, Map<string, string>>();
  sortedSets = new Map<string, Map<string, number>>();
  values = new Map<string, string>();

  async set(
    key: string,
    value: string,
    options?: { nx?: boolean },
  ): Promise<void> {
    if (options?.nx && this.values.has(key)) return;
    this.values.set(key, value);
  }

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async mGet(keys: string[]): Promise<(string | null)[]> {
    return keys.map((key) => this.values.get(key) ?? null);
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }

  async hGet(key: string, field: string): Promise<string | undefined> {
    return this.hashes.get(key)?.get(field);
  }

  async hLen(key: string): Promise<number> {
    return this.hashes.get(key)?.size ?? 0;
  }

  async hDel(key: string, fields: string[]): Promise<void> {
    const hash = this.hashes.get(key);
    for (const field of fields) hash?.delete(field);
  }

  async hSet(key: string, values: Record<string, string>): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(values)) {
      hash.set(field, value);
    }
    this.hashes.set(key, hash);
  }

  async hMGet(key: string, fields: string[]): Promise<(string | undefined)[]> {
    const hash = this.hashes.get(key);
    return fields.map((field) => hash?.get(field));
  }

  async hScan(key: string): Promise<{
    cursor: number;
    fieldValues: { field: string; value: string }[];
  }> {
    return {
      cursor: 0,
      fieldValues: [...(this.hashes.get(key)?.entries() ?? [])].map(
        ([field, value]) => ({ field, value }),
      ),
    };
  }

  async zAdd(
    key: string,
    ...entries: { member: string; score: number }[]
  ): Promise<void> {
    const set = this.sortedSets.get(key) ?? new Map<string, number>();
    for (const entry of entries) set.set(entry.member, entry.score);
    this.sortedSets.set(key, set);
  }

  async zRange(key: string): Promise<{ member: string; score: number }[]> {
    return [...(this.sortedSets.get(key)?.entries() ?? [])].map(
      ([member, score]) => ({ member, score }),
    );
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.sortedSets.get(key)?.get(member);
  }

  async zRem(key: string, members: string[]): Promise<void> {
    const set = this.sortedSets.get(key);
    for (const member of members) set?.delete(member);
  }
}

const settings: ServerAppSettings = {
  promoSubreddit: "SubGoal",
  crosspostAuthoritySubreddit: "SubGoal",
  crosspostMaxSourcePostAgeMinutes: 10,
  crosspostIngestionEnabled: true,
  crosspostMaxRevisionAgeMinutes: 10,
  maxCrosspostsPerRun: 2,
  maxCrosspostsPerHour: 10,
  crosspostRetryWindowMinutes: 1440,
  crosspostRetryBaseDelaySeconds: 60,
  crosspostRetryMaxDelayMinutes: 30,
  crosspostPendingBatchSize: 25,
};

async function initializeOnboardingSubscriberGoal(
  redis: never,
  options: { lifecycleSource: "install" | "upgrade"; nowMs: number },
): Promise<void> {
  await initializeRawOnboardingSubscriberGoal(redis, options);
  const raw = await (redis as unknown as InMemoryRedis).hGetAll(
    onboardingSubscriberGoalStateKey,
  );
  const sentAt = options.nowMs - Number(raw.creationStaggerMinutes) * 60 * 1000;
  await scheduleOnboardingSubscriberGoalAfterWarning(redis, sentAt);
}

const nowMs = Date.parse("2026-08-28T12:00:00.000Z");
const highlightSubredditMethods = {
  getHighlightedPosts: vi.fn(async () => []),
  reorderHighlightedPosts: vi.fn(async () => undefined),
};

function createReddit() {
  const getHighlightedPosts = vi.fn().mockResolvedValue([]);
  const reorderHighlightedPosts = vi.fn().mockResolvedValue(undefined);
  return {
    getCurrentSubreddit: vi.fn().mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_001,
      type: "public",
      nsfw: false,
      getHighlightedPosts,
      reorderHighlightedPosts,
    }),
    getHighlightedPosts,
    reorderHighlightedPosts,
    getAppUser: vi.fn().mockResolvedValue({ username: "subscriber-goal" }),
    getPostById: vi.fn(),
    searchPosts: vi
      .fn()
      .mockReturnValue({ all: vi.fn().mockResolvedValue([]) }),
    getNewPosts: vi
      .fn()
      .mockReturnValue({ all: vi.fn().mockResolvedValue([]) }),
    modMail: { createModNotification: vi.fn().mockResolvedValue(undefined) },
  };
}

// R-W5-11: the warn lines a permanent onboarding ending prints.
function onboardingEndedLines(warn: {
  mock: { calls: unknown[][] };
}): Record<string, unknown>[] {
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

describe("onboarding subscriber goal", () => {
  let redis: InMemoryRedis;
  let reddit: ReturnType<typeof createReddit>;

  beforeEach(() => {
    vi.restoreAllMocks();
    redis = new InMemoryRedis();
    reddit = createReddit();
    hoisted.getTrackedPosts.mockReset();
    hoisted.checkAppAccountHealth.mockReset();
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "healthy",
      healthy: true,
      appUsername: "subscriber-goal",
      permissions: ["posts"],
      notification: "not_needed",
    });
    hoisted.getQueuedUpdates.mockReset();
    hoisted.cancelUpdates.mockReset();
    hoisted.untrackPost.mockReset();
    hoisted.createSubscriberGoal.mockReset();
    hoisted.notifyHighlightFailure.mockReset();
    hoisted.getPostUrl.mockReset();
    hoisted.getTrackedPosts.mockResolvedValue([]);
    hoisted.getQueuedUpdates.mockResolvedValue([]);
    hoisted.createSubscriberGoal.mockResolvedValue({
      post: { id: "t3_created", title: "Welcome to r/ExampleSub!" },
      highlightResult: {
        status: "highlighted",
        selectedPostId: "t3_created",
        verifiedHighlighted: true,
        issues: [],
        capacityOutcome: "slot_available",
        cleanupOutcome: "not_needed",
        removedManagedHighlightIds: [],
        preservedHighlightIds: [],
        rollbackOutcome: "not_needed",
      },
    });
  });

  it("does not re-arm an existing onboarding lifecycle state", async () => {
    expect(onboardingGoalBaseDelayMs).toBe(1_440 * 60 * 1000);

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "awaiting_warning",
      lifecycleSource: "install",
      nextRunAt: "",
    });

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs: nowMs + 100,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "awaiting_warning",
      lifecycleSource: "install",
      nextRunAt: "",
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs - 1,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("requires at least 1,000 subscribers for automatic onboarding", () => {
    expect(onboardingMinimumSubscriberCount).toBe(1_000);
    expect(
      getOnboardingEligibility({
        numberOfSubscribers: 999,
        type: "public",
        nsfw: false,
      }),
    ).toMatchObject({ eligible: false, reason: "subscriber_count" });
    expect(
      getOnboardingEligibility({
        numberOfSubscribers: 1_000,
        type: "public",
        nsfw: false,
      }),
    ).toMatchObject({ eligible: true });
  });

  it("reports actual safety metadata for public onboarding", () => {
    expect(
      getOnboardingEligibility({
        numberOfSubscribers: 1_001,
        type: "public",
        nsfw: true,
      }),
    ).toMatchObject({ eligible: true, isSfw: false, safetyStatus: "nsfw" });
    expect(
      getOnboardingEligibility({
        numberOfSubscribers: 1_001,
        type: "public",
      }),
    ).toMatchObject({ eligible: true, isSfw: false, safetyStatus: "unknown" });
  });

  it("selects inclusive goal stagger boundaries", () => {
    expect(onboardingGoalStaggerMinMinutes).toBe(1);
    expect(onboardingGoalStaggerMaxMinutes).toBe(1_000);
    expect(selectOnboardingGoalStaggerMinutes(0)).toBe(
      onboardingGoalStaggerMinMinutes,
    );
    expect(selectOnboardingGoalStaggerMinutes(1)).toBe(
      onboardingGoalStaggerMaxMinutes,
    );
    expect(
      onboardingGoalBaseDelayMs / (60 * 1000) + onboardingGoalStaggerMinMinutes,
    ).toBe(1_441);
    expect(
      onboardingGoalBaseDelayMs / (60 * 1000) + onboardingGoalStaggerMaxMinutes,
    ).toBe(2_440);
  });

  it("schedules creation from the configured base delay and maximum stagger", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    await scheduleOnboardingSubscriberGoalAfterWarning(redis as never, nowMs);

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      creationStaggerMinutes: String(onboardingGoalStaggerMaxMinutes),
      nextRunAt: String(
        nowMs +
          onboardingGoalBaseDelayMs +
          onboardingGoalStaggerMaxMinutes * 60 * 1000,
      ),
    });
  });

  it("persists one upgrade stagger without redrawing it", async () => {
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const first = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    const staggerMinutes = Number(first.creationStaggerMinutes);

    expect(staggerMinutes).toBeGreaterThanOrEqual(
      onboardingGoalStaggerMinMinutes,
    );
    expect(staggerMinutes).toBeLessThanOrEqual(onboardingGoalStaggerMaxMinutes);
    expect(first.status).toBe("awaiting_warning");
    expect(first.nextRunAt).toBe("");

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs: nowMs + 60_000,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toEqual(first);
  });

  it("keeps installs non-runnable until the warning succeeds", async () => {
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "awaiting_warning",
      nextRunAt: "",
    });
  });

  it("rejects a moderator-authored tracked goal", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    hoisted.getTrackedPosts.mockResolvedValue(["t3_existing"]);
    reddit.getPostById.mockResolvedValue({
      id: "t3_existing",
      authorName: "community-mod",
      subredditId: "t5_example",
      postData: { postKind: "subscriber-goal-v1" },
      createdAt: new Date(nowMs),
    });

    const upgradeState = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(upgradeState.nextRunAt),
      }),
    ).resolves.toMatchObject({
      status: "created",
      postId: "t3_created",
      lifecycleSource: "upgrade",
    });
    expect(reddit.getPostById).toHaveBeenCalledWith("t3_existing");
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();
  });

  it("recognizes a highlighted Tiny post and an author-search legacy app post", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getHighlightedPosts.mockResolvedValue([{ postId: "t3_tiny" }]);
    reddit.getPostById.mockResolvedValue({
      id: "t3_tiny",
      authorName: "subscriber-goal",
      subredditId: "t5_example",
      postData: { postKind: "subscribe-only-v1", postHeight: "tiny" },
    });
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "existing",
      postId: "t3_tiny",
      existingSource: "highlighted",
    });

    redis = new InMemoryRedis();
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const upgradeState = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    reddit = createReddit();
    reddit.searchPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([
        {
          id: "t3_legacy",
          authorName: "subscriber-goal",
          subredditId: "t5_example",
          stickied: true,
          createdAt: new Date(Number(upgradeState.nextRunAt) - 10_000),
          postData: {
            postKind: "subscriber-goal-v1",
            postHeight: "regular",
          },
        },
      ]),
    });
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(upgradeState.nextRunAt),
      }),
    ).resolves.toMatchObject({
      status: "existing",
      postId: "t3_legacy",
      existingSource: "search",
    });
    expect(reddit.searchPosts).toHaveBeenCalledWith({
      query: "author:subscriber-goal",
      subredditName: "ExampleSub",
      sort: "new",
      timeframe: "all",
      limit: 100,
      pageSize: 100,
    });
    expect(reddit.getNewPosts).not.toHaveBeenCalled();
  });

  it("creates an English Red regular goal with the small-subreddit Blue CTA and then becomes terminal", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.searchPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([
        {
          id: "t3_old_legacy",
          authorName: "subscriber-goal",
          subredditId: "t5_example",
          createdAt: new Date(
            nowMs + onboardingGoalBaseDelayMs - 25 * 60 * 60 * 1000 - 1,
          ),
        },
      ]),
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "created",
      postId: "t3_created",
    });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          goal: 1_500,
          colorTheme: "red",
          language: "en",
          postHeight: "regular",
          autoCreateNextGoal: true,
          crosspost: true,
          operationId: `onboarding:onboarding_subscriber_goal_v4:${nowMs}`,
          afterSubscribeAction: expect.objectContaining({
            type: "top-post-day",
            buttonText: "View the Top Post Today",
            colorTheme: "blue",
          }),
        }),
      }),
    );
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs + 60_000,
      }),
    ).resolves.toMatchObject({
      status: "complete",
      postId: "t3_created",
    });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalledWith(
      expect.stringContaining('"event":"onboarding_goal_processing_resumed"'),
    );
    // R-W5-11: a created goal is the expected ending and prints no warning.
    expect(onboardingEndedLines(warn)).toEqual([]);
  });

  it("ignores the expected completed predecessor and maps the delayed successor", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const predecessor = {
      id: "t3_predecessor",
      authorName: "subscriber-goal",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      stickied: true,
      createdAt: new Date(nowMs - 60_000),
      postData: { postKind: "subscriber-goal-v1", postHeight: "regular" },
    };
    await redis.hSet(onboardingSubscriberGoalStateKey, {
      intent: "orphaned_completed_goal",
      replacementSourcePostId: predecessor.id,
    });
    await redis.hSet("subscriber_goals", {
      [`${predecessor.id}_goal`]: "1000",
      [`${predecessor.id}_completed_time`]: String(nowMs - 60_000),
      [`${predecessor.id}_auto_create_next_goal`]: "true",
      [`${predecessor.id}_post_kind`]: "subscriber-goal-v1",
      [`${predecessor.id}_post_height`]: "regular",
    });
    reddit.searchPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([predecessor]),
    });
    reddit.getPostById.mockResolvedValue(predecessor);
    const state = await redis.hGetAll(onboardingSubscriberGoalStateKey);

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(state.nextRunAt),
      }),
    ).resolves.toMatchObject({ status: "created", postId: "t3_created" });
    await expect(
      redis.hGet(autoCreateNextGoalSuccessorsKey, predecessor.id),
    ).resolves.toBe("t3_created");
  });

  it("does not remap or cancel onboarding follow-up work for a superseded retry", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const predecessor = {
      id: "t3_stale_predecessor",
      authorName: "subscriber-goal",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      stickied: true,
      createdAt: new Date(nowMs - 60_000),
      postData: { postKind: "subscriber-goal-v1", postHeight: "regular" },
    };
    await redis.hSet(onboardingSubscriberGoalStateKey, {
      intent: "orphaned_completed_goal",
      replacementSourcePostId: predecessor.id,
    });
    await redis.hSet("subscriber_goals", {
      [`${predecessor.id}_goal`]: "1000",
      [`${predecessor.id}_completed_time`]: String(nowMs - 60_000),
      [`${predecessor.id}_auto_create_next_goal`]: "true",
      [`${predecessor.id}_post_kind`]: "subscriber-goal-v1",
      [`${predecessor.id}_post_height`]: "regular",
    });
    await redis.hSet(autoCreateNextGoalSuccessorsKey, {
      [predecessor.id]: "t3_newer",
    });
    await redis.zAdd(autoCreateNextGoalQueueKey, {
      member: predecessor.id,
      score: nowMs + 123_000,
    });
    reddit.searchPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([predecessor]),
    });
    reddit.getPostById.mockResolvedValue(predecessor);
    hoisted.createSubscriberGoal.mockResolvedValue({
      outcome: "superseded",
      post: { id: "t3_stale_created" },
      supersedingPostId: "t3_newer",
      crosspostDispatchResult: { status: "skipped" },
      highlightResult: {
        status: "not_highlighted",
        issues: [],
      },
    });
    const state = await redis.hGetAll(onboardingSubscriberGoalStateKey);

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(state.nextRunAt),
      }),
    ).resolves.toMatchObject({ status: "complete", postId: "t3_newer" });
    await expect(
      redis.hGet(autoCreateNextGoalSuccessorsKey, predecessor.id),
    ).resolves.toBe("t3_newer");
    await expect(
      redis.zRange(autoCreateNextGoalQueueKey),
    ).resolves.toContainEqual({
      member: predecessor.id,
      score: nowMs + 123_000,
    });
  });

  it("terminates orphan recovery when a different completed goal appears", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await redis.hSet(onboardingSubscriberGoalStateKey, {
      intent: "orphaned_completed_goal",
      replacementSourcePostId: "t3_original",
    });
    const newerCompleted = {
      id: "t3_newer_completed",
      authorName: "subscriber-goal",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      stickied: true,
      createdAt: new Date(nowMs),
      postData: { postKind: "subscriber-goal-v1", postHeight: "regular" },
    };
    await redis.hSet("subscriber_goals", {
      [`${newerCompleted.id}_goal`]: "1000",
      [`${newerCompleted.id}_completed_time`]: String(nowMs),
      [`${newerCompleted.id}_auto_create_next_goal`]: "true",
      [`${newerCompleted.id}_post_kind`]: "subscriber-goal-v1",
      [`${newerCompleted.id}_post_height`]: "regular",
    });
    reddit.searchPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([newerCompleted]),
    });
    reddit.getPostById.mockResolvedValue(newerCompleted);
    const state = await redis.hGetAll(onboardingSubscriberGoalStateKey);

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(state.nextRunAt),
      }),
    ).resolves.toMatchObject({
      status: "existing",
      postId: newerCompleted.id,
    });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "active classic",
      postId: "t3_active_replacement",
      postKind: "subscriber-goal-v1",
      postHeight: "regular",
      goal: "2000",
    },
    {
      label: "protected Tiny",
      postId: "t3_tiny_replacement",
      postKind: "subscribe-only-v1",
      postHeight: "tiny",
      goal: undefined,
    },
  ])(
    "adopts a $label that appears during orphan recovery",
    async (candidate) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      await redis.hSet(onboardingSubscriberGoalStateKey, {
        intent: "orphaned_completed_goal",
        replacementSourcePostId: "t3_original",
      });
      await redis.hSet("subscriber_goals", {
        [`${candidate.postId}_post_kind`]: candidate.postKind,
        [`${candidate.postId}_post_height`]: candidate.postHeight,
        ...(candidate.goal
          ? { [`${candidate.postId}_goal`]: candidate.goal }
          : {}),
      });
      const post = {
        id: candidate.postId,
        authorName: "subscriber-goal",
        subredditId: "t5_example",
        subredditName: "ExampleSub",
        stickied: true,
        createdAt: new Date(nowMs),
        postData: {
          postKind: candidate.postKind,
          postHeight: candidate.postHeight,
        },
      };
      reddit.searchPosts.mockReturnValue({
        all: vi.fn().mockResolvedValue([post]),
      });
      reddit.getPostById.mockResolvedValue(post);
      const state = await redis.hGetAll(onboardingSubscriberGoalStateKey);

      await expect(
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: Number(state.nextRunAt),
        }),
      ).resolves.toMatchObject({
        status: "existing",
        postId: candidate.postId,
      });
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      expect(onboardingEndedLines(warn)).toEqual([
        expect.objectContaining({
          workflow: "onboarding_subscriber_goal",
          resultStatus: expect.stringMatching(/^existing/),
          postId: candidate.postId,
          subscriberCount: 1_001,
        }),
      ]);
    },
  );

  it("suppresses creation when a goal appears after the initial duplicate check", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.searchPosts
      .mockReturnValueOnce({ all: vi.fn().mockResolvedValue([]) })
      .mockReturnValueOnce({
        all: vi.fn().mockResolvedValue([
          {
            id: "t3_racing_goal",
            authorName: "subscriber-goal",
            subredditId: "t5_example",
            stickied: false,
            createdAt: new Date(nowMs + onboardingGoalBaseDelayMs - 1),
            postData: { postKind: "subscriber-goal-v1", postHeight: "regular" },
          },
        ]),
      });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "existing",
      postId: "t3_racing_goal",
      existingSource: "search",
    });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("does not repin a completed goal found by the initial delayed upgrade check", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const highlight = vi.fn(async () => undefined);
    const completedPost = {
      id: "t3_completed_initial",
      authorName: "subscriber-goal",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      stickied: false,
      createdAt: new Date(nowMs),
      postData: { postKind: "subscriber-goal-v1", postHeight: "regular" },
      highlight,
    };
    await redis.hSet("subscriber_goals", {
      [`${completedPost.id}_goal`]: "1000",
      [`${completedPost.id}_completed_time`]: String(
        nowMs + onboardingGoalBaseDelayMs - 60 * 60 * 1000,
      ),
      [`${completedPost.id}_auto_create_next_goal`]: "true",
      [`${completedPost.id}_post_kind`]: "subscriber-goal-v1",
    });
    reddit.getPostById.mockResolvedValue(completedPost);
    reddit.searchPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([completedPost]),
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "existing",
      postId: completedPost.id,
    });
    expect(highlight).not.toHaveBeenCalled();
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("does not repin a completed goal found by the final delayed upgrade check", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const highlight = vi.fn(async () => undefined);
    const completedPost = {
      id: "t3_completed_final",
      authorName: "subscriber-goal",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      stickied: false,
      createdAt: new Date(nowMs),
      postData: { postKind: "subscriber-goal-v1", postHeight: "regular" },
      highlight,
    };
    reddit.getPostById.mockResolvedValue(completedPost);
    reddit.searchPosts
      .mockReturnValueOnce({ all: vi.fn().mockResolvedValue([]) })
      .mockReturnValueOnce({ all: vi.fn().mockResolvedValue([completedPost]) });
    hoisted.checkAppAccountHealth.mockImplementationOnce(async () => {
      await redis.hSet("subscriber_goals", {
        [`${completedPost.id}_goal`]: "1000",
        [`${completedPost.id}_completed_time`]: String(
          nowMs + onboardingGoalBaseDelayMs - 60 * 60 * 1000,
        ),
        [`${completedPost.id}_auto_create_next_goal`]: "true",
        [`${completedPost.id}_post_kind`]: "subscriber-goal-v1",
      });
      return {
        status: "healthy",
        healthy: true,
        appUsername: "subscriber-goal",
        permissions: ["posts"],
        notification: "not_needed",
      };
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "existing",
      postId: completedPost.id,
    });
    expect(highlight).not.toHaveBeenCalled();
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("waits through a 0 count, then creates one goal from the real count (#541)", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const count = (numberOfSubscribers: number) =>
      reddit.getCurrentSubreddit.mockResolvedValue({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers,
        type: "public",
        nsfw: false,
      });
    const run = (at: number) =>
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: at,
      });
    count(0);
    await run(nowMs + onboardingGoalBaseDelayMs);
    const waiting = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    expect(waiting.status).toBe("pending");
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();

    count(onboardingMinimumSubscriberCount);
    await run(Number(waiting.nextRunAt));
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();
  });

  it("ends quietly as ineligible when the count is still 0 after the retry window (#541)", async () => {
    const { automaticGoalPrerequisiteMaxAgeMs } =
      await import("./automaticGoalRetry");
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 0,
      type: "public",
      nsfw: false,
    });
    const start = nowMs + onboardingGoalBaseDelayMs;
    for (const at of [start, start + automaticGoalPrerequisiteMaxAgeMs])
      await processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: at,
      });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "complete",
      resultStatus: "ineligible",
      ineligibilityReason: "subscriber_count",
    });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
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
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      const start = nowMs + onboardingGoalBaseDelayMs;
      for (const [at, [type, numberOfSubscribers]] of [
        [start, first],
        [start + automaticGoalPrerequisiteMaxAgeMs, last],
      ] as const) {
        reddit.getCurrentSubreddit.mockResolvedValue({
          ...highlightSubredditMethods,
          id: "t5_example",
          name: "ExampleSub",
          numberOfSubscribers,
          type: type as never,
          nsfw: false,
        });
        await processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: at,
        });
      }
      const ended = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      expect(ended).toMatchObject({
        status: "complete",
        resultStatus: "retry_exhausted",
      });
      expect(ended.ineligibilityReason ?? "").toBe("");
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    },
  );

  it.each([1, 3, onboardingMinimumSubscriberCount - 1])(
    "does not automatically create an onboarding goal at %i subscribers",
    async (numberOfSubscribers) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      reddit.getCurrentSubreddit.mockResolvedValue({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers,
        type: "public",
        nsfw: false,
      });

      await expect(
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: nowMs + onboardingGoalBaseDelayMs,
        }),
      ).resolves.toMatchObject({
        status: "ineligible",
        eligibilitySubscriberCount: numberOfSubscribers,
      });
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      await expect(
        redis.hGetAll(onboardingSubscriberGoalStateKey),
      ).resolves.toMatchObject({
        status: "complete",
        resultStatus: "ineligible",
        eligibilitySubscriberCount: String(numberOfSubscribers),
      });
      // R-W5-11: the permanent ending is visible under a warn filter.
      expect(onboardingEndedLines(warn)).toEqual([
        {
          event: "onboarding_ended",
          workflow: "onboarding_subscriber_goal",
          phase: "terminal",
          resultStatus: "ineligible",
          reason: "subscriber_count",
          subscriberCount: numberOfSubscribers,
          postId: "none",
          operationId: `onboarding:onboarding_subscriber_goal_v4:${nowMs}`,
          record: "R-W5-11",
        },
      ]);
    },
  );

  it("uses the subreddit language for an automatically created onboarding goal", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_001,
      type: "public",
      nsfw: false,
      language: "es",
    });

    await processDueOnboardingSubscriberGoal({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      nowMs: nowMs + onboardingGoalBaseDelayMs,
    });

    expect(hoisted.createSubscriberGoal).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          title: "¡Bienvenido a r/\u200BExampleSub!",
          language: "es",
          afterSubscribeAction: expect.objectContaining({
            type: "top-post-day",
            buttonText: "Ver la publicación destacada de hoy",
          }),
        }),
      }),
    );
  });

  it("falls back to English when the subreddit language is unsupported", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_001,
      type: "public",
      nsfw: false,
      language: "ja",
    });

    await processDueOnboardingSubscriberGoal({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      nowMs: nowMs + onboardingGoalBaseDelayMs,
    });

    expect(hoisted.createSubscriberGoal).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          title: "Welcome to r/\u200BExampleSub!",
          language: "en",
          afterSubscribeAction: expect.objectContaining({
            type: "top-post-day",
            buttonText: "View the Top Post Today",
          }),
        }),
      }),
    );
  });

  it.each(["restricted", "private", undefined])(
    "does not create an onboarding goal for a %s subreddit",
    async (type) => {
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      reddit.getCurrentSubreddit.mockResolvedValue({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 1_001,
        type,
        nsfw: false,
      });

      await expect(
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: nowMs + onboardingGoalBaseDelayMs,
        }),
      ).resolves.toMatchObject(
        type === undefined
          ? { status: "failed" }
          : { status: "ineligible", eligibilitySubscriberCount: 1_001 },
      );

      expect(reddit.getAppUser).not.toHaveBeenCalled();
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
    },
  );

  it.each([
    [true, 1_001, "regular", "newest-post"],
    [true, onboardingTinySubscriberThreshold + 1, "tiny", "newest-post"],
    [undefined, 1_001, "regular", "newest-post"],
    [undefined, onboardingTinySubscriberThreshold + 1, "tiny", "newest-post"],
  ] as const)(
    "creates public onboarding with nsfw=%s at %i subscribers",
    async (nsfw, numberOfSubscribers, postHeight, preset) => {
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      reddit.getCurrentSubreddit.mockResolvedValue({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers,
        type: "public",
        nsfw,
      });

      await expect(
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: nowMs + onboardingGoalBaseDelayMs,
        }),
      ).resolves.toMatchObject({ status: "created" });
      expect(hoisted.createSubscriberGoal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          options: expect.objectContaining({
            crosspost: false,
            postHeight,
            afterSubscribePreset: preset,
            afterSubscribeAction: expect.objectContaining({ type: preset }),
          }),
        }),
      );
    },
  );

  it("rejects a restricted NSFW subreddit", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_001,
      type: "restricted",
      nsfw: true,
    });
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({ status: "ineligible" });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("uses the latest NSFW status for the action and crosspost flag", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getCurrentSubreddit
      .mockResolvedValueOnce({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 1_001,
        type: "public",
        nsfw: false,
      })
      .mockResolvedValueOnce({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 1_001,
        type: "public",
        nsfw: false,
      })
      .mockResolvedValueOnce({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 1_001,
        type: "public",
        nsfw: true,
      });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({ status: "created" });

    expect(hoisted.createSubscriberGoal).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          crosspost: false,
          afterSubscribePreset: "newest-post",
        }),
      }),
    );
  });

  it.each([999_999, onboardingTinySubscriberThreshold])(
    "keeps the regular onboarding goal at %i subscribers",
    async (numberOfSubscribers) => {
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      reddit.getCurrentSubreddit.mockResolvedValue({
        ...highlightSubredditMethods,
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers,
        type: "public",
        nsfw: false,
      });

      await processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      });

      expect(hoisted.createSubscriberGoal).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            goal: numberOfSubscribers < 1_000_000 ? 1_000_000 : 1_500_000,
            postHeight: "regular",
            autoCreateNextGoal: true,
          }),
        }),
      );
    },
  );

  it("creates a Tiny onboarding post above one million subscribers", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: onboardingTinySubscriberThreshold + 1,
      type: "public",
      nsfw: false,
      language: "es",
    });

    await processDueOnboardingSubscriberGoal({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      nowMs: nowMs + onboardingGoalBaseDelayMs,
    });

    expect(hoisted.createSubscriberGoal).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          colorTheme: "red",
          language: "es",
          postHeight: "tiny",
          autoCreateNextGoal: false,
          crosspost: true,
          afterSubscribeAction: expect.objectContaining({
            type: "top-post-day",
            buttonText: "Ver la publicación destacada de hoy",
            colorTheme: "blue",
          }),
        }),
      }),
    );
    const options = hoisted.createSubscriberGoal.mock.calls[0]?.[0]?.options;
    expect(options).not.toHaveProperty("goal");
  });

  it("schedules a bounded retry after a transient failure", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    hoisted.getTrackedPosts.mockRejectedValue(new Error("redis unavailable"));

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({
      status: "failed",
      errorMessage: "Error: redis unavailable",
    });
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs + 60_000,
      }),
    ).resolves.toMatchObject({
      status: "not_due",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_prerequisite_retry_scheduled"',
      ),
    );
  });

  it("uses a separate due time for ambiguous submission reconciliation", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const initial = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    const firstRunAt = Number(initial.nextRunAt);
    const reconciliationNextAt = firstRunAt + 60_000;
    hoisted.createSubscriberGoal.mockRejectedValueOnce(
      new SubscriberGoalCreationOutcomeUnknownError(undefined, {
        status: "pending",
        attempts: 0,
        nextAt: reconciliationNextAt,
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: firstRunAt,
      }),
    ).resolves.toMatchObject({ status: "failed" });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "pending",
      resultStatus: "submission_reconciliation_pending",
      nextRunAt: String(reconciliationNextAt),
      attempts: "0",
    });
    // #445 (3.07, 8.02): the onboarding tick names the reconciliation state.
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /"event":"onboarding_goal_submission_unresolved".*"reconciliationStatus":"pending","reconciliationAttempts":0,"reconciliationNextAt":\d+/,
      ),
    );

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: reconciliationNextAt - 1,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: reconciliationNextAt,
      }),
    ).resolves.toMatchObject({ status: "created", postId: "t3_created" });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledTimes(2);
    expect(hoisted.getTrackedPosts).toHaveBeenCalledTimes(2);
  });

  it("makes exhausted onboarding submission reconciliation terminal", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const initial = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    const firstRunAt = Number(initial.nextRunAt);
    hoisted.createSubscriberGoal.mockRejectedValue(
      new SubscriberGoalCreationOutcomeUnknownError(undefined, {
        status: "exhausted",
        attempts: 6,
      }),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: firstRunAt,
      }),
    ).resolves.toMatchObject({ status: "complete" });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "complete",
      resultStatus: "submission_reconciliation_exhausted",
      attempts: "0",
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(
        /"event":"onboarding_goal_submission_unresolved".*"reconciliationStatus":"exhausted","reconciliationAttempts":6,"reconciliationNextAt":"none"/,
      ),
    );

    await processDueOnboardingSubscriberGoal({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      nowMs: firstRunAt + 24 * 60 * 60 * 1000,
    });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();
  });

  it("stops after three total creation-phase attempts", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    hoisted.createSubscriberGoal.mockRejectedValue(
      new Error("confirmed creation failure"),
    );

    let runAt = nowMs + onboardingGoalBaseDelayMs;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: runAt,
      });
      const state = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      expect(state.attempts).toBe(String(attempt));
      if (attempt < 3) runAt = Number(state.nextRunAt);
    }

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "complete",
      resultStatus: "retry_exhausted",
      attempts: "3",
    });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledTimes(3);
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    // R-W5-11: only the final, permanent attempt prints the ending.
    expect(onboardingEndedLines(warn)).toEqual([
      expect.objectContaining({
        workflow: "onboarding_subscriber_goal",
        resultStatus: "retry_exhausted",
      }),
    ]);
  });

  it("defers unknown permission and resumes on a healthy due check", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "unknown",
      healthy: false,
      permissions: [],
      notification: "not_needed",
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({ status: "failed" });
    expect(hoisted.checkAppAccountHealth).toHaveBeenCalledWith(
      expect.objectContaining({
        notify: false,
        scheduleUnknownRetry: false,
      }),
    );
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "pending",
      attempts: "0",
    });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    // R-W5-10: the deferral prints its reason instead of nothing.
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_goal_prerequisite_deferred","workflow":"onboarding_subscriber_goal","phase":"prerequisite","reason":"app_account_unknown"',
      ),
    );
    const pending = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "healthy",
      healthy: true,
      permissions: ["all"],
    });
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(pending.nextRunAt),
      }),
    ).resolves.toMatchObject({ status: "created" });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();
    expect(
      hoisted.createSubscriberGoal.mock.calls[0]?.[0]?.options.operationId,
    ).toBe(pending.operationId);
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("retries an unknown permission result from the creation boundary", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const error = new Error("permission lookup failed");
    error.name = "SubscriberGoalPermissionVerificationError";
    hoisted.createSubscriberGoal.mockRejectedValue(error);

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({ status: "failed" });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "pending",
      attempts: "0",
    });
  });

  it("keeps a known removed creation pending beyond 48 hours without losing its operation", async () => {
    const {
      PostTemporarilyUnavailableError,
      temporarilyRemovedPostRecheckDelayMs: hour,
    } = await import("../utils/postStatus");
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const initial = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    hoisted.createSubscriberGoal.mockRejectedValue(
      new PostTemporarilyUnavailableError("t3_submitted", "moderator"),
    );
    for (const at of [
      Number(initial.nextRunAt),
      Number(initial.nextRunAt) + 72 * hour,
    ]) {
      await processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: at,
      });
      expect(
        await redis.hGetAll(onboardingSubscriberGoalStateKey),
      ).toMatchObject({
        status: "pending",
        attempts: "0",
        operationId: initial.operationId,
        nextRunAt: String(at + hour),
      });
    }
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    expect(
      hoisted.createSubscriberGoal.mock.calls.every(
        ([call]) => call.options.operationId === initial.operationId,
      ),
    ).toBe(true);
  });

  it("preserves pending onboarding through repeated inventory uncertainty", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const initial = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    let runAt = Number(initial.nextRunAt);
    hoisted.getTrackedPosts.mockRejectedValue(
      new Error("temporary inventory error"),
    );
    for (let attempt = 0; attempt < 8; attempt++) {
      await processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: runAt,
      });
      const state = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      expect(state).toMatchObject({
        status: "pending",
        attempts: "0",
        operationId: initial.operationId,
      });
      expect(Number(state.nextRunAt) - runAt).toBeLessThanOrEqual(3_600_000);
      runAt = Number(state.nextRunAt);
    }
    hoisted.getTrackedPosts.mockResolvedValue([]);
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: runAt,
      }),
    ).resolves.toMatchObject({ status: "created" });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "sends one exhaustion notice across replay of the same onboarding operation (unresolved=%s)",
    async (unresolved) => {
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      const initial = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      hoisted.createSubscriberGoal.mockRejectedValue(
        unresolved
          ? new SubscriberGoalCreationOutcomeUnknownError(undefined, {
              status: "exhausted",
              attempts: 6,
            } as never)
          : new Error("confirmed creation failure"),
      );
      for (let replay = 0; replay < 2; replay++) {
        await redis.hSet(onboardingSubscriberGoalStateKey, {
          ...initial,
          attempts: "2",
          status: "pending",
        });
        await processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: Number(initial.nextRunAt),
        });
      }
      expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
      expect(
        reddit.modMail.createModNotification.mock.calls[0]?.[0],
      ).toMatchObject({
        bodyMarkdown: expect.stringContaining(initial.operationId!),
      });
    },
  );

  it.each(["lookup failure", "incident change"])(
    "recovers onboarding after a real health check returns unknown from %s",
    async (reason) => {
      const actual =
        await vi.importActual<typeof import("./appAccountHealth")>(
          "./appAccountHealth",
        );
      hoisted.checkAppAccountHealth.mockImplementation(
        actual.checkAppAccountHealth,
      );
      let first = true;
      const permissions = vi.fn(async () => {
        if (first) {
          first = false;
          if (reason === "lookup failure")
            throw new Error("temporary permission lookup failure");
          await redis.hSet("app_account_recovery_v1_state", {
            status: "pending",
            incidentToken: "changed",
          });
        }
        return ["all"];
      });
      reddit.getAppUser.mockResolvedValue({
        username: "subscriber-goal",
        getModPermissionsForSubreddit: permissions,
      });
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      let state = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      await expect(
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: Number(state.nextRunAt),
        }),
      ).resolves.toMatchObject({ status: "failed" });
      state = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      expect(state).toMatchObject({ status: "pending", attempts: "0" });
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      await expect(
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: Number(state.nextRunAt),
        }),
      ).resolves.toMatchObject({ status: "created" });
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    },
  );

  it.each(["unknown type", "unhealthy"])(
    "defers %s and resumes on verified eligibility and permissions",
    async (reason) => {
      const { automaticGoalPrerequisiteRetriesKey } =
        await import("./automaticGoalRetry");
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      const initial = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      const subreddit = await reddit.getCurrentSubreddit();
      if (reason !== "unhealthy")
        reddit.getCurrentSubreddit.mockResolvedValueOnce({
          ...subreddit,
          type: undefined,
          nsfw: true,
        });
      else
        hoisted.checkAppAccountHealth.mockResolvedValueOnce({
          status: "unhealthy",
          healthy: false,
        });
      const run = (at: number) =>
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: at,
        });
      await run(Number(initial.nextRunAt));
      const pending = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      expect(pending).toMatchObject({
        status: "pending",
        attempts: "0",
        operationId: initial.operationId,
      });
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      await expect(run(Number(pending.nextRunAt))).resolves.toMatchObject({
        status: "created",
      });
      expect(await redis.hGetAll(automaticGoalPrerequisiteRetriesKey)).toEqual(
        {},
      );
    },
  );

  it.each(["preflight", "creation boundary"])(
    "exhausts missing permissions after the 48-hour window at %s",
    async (boundary) => {
      const {
        automaticGoalPrerequisiteMaxAgeMs,
        automaticGoalPrerequisiteRetriesKey,
      } = await import("./automaticGoalRetry");
      await initializeOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "install",
        nowMs,
      });
      const initial = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      const start = Number(initial.nextRunAt);
      if (boundary === "preflight")
        hoisted.checkAppAccountHealth.mockResolvedValue({
          status: "unhealthy",
          healthy: false,
        });
      else
        hoisted.createSubscriberGoal.mockRejectedValue(
          Object.assign(new Error("Manage Posts missing"), {
            name: "SubscriberGoalModeratorPermissionError",
          }),
        );
      const run = (at: number) =>
        processDueOnboardingSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings: settings,
          nowMs: at,
        });
      await run(start);
      expect(
        await redis.hGetAll(onboardingSubscriberGoalStateKey),
      ).toMatchObject({ status: "pending", attempts: "0" });
      await run(start + automaticGoalPrerequisiteMaxAgeMs);
      expect(
        await redis.hGetAll(onboardingSubscriberGoalStateKey),
      ).toMatchObject({
        status: "complete",
        resultStatus: "retry_exhausted",
        operationId: initial.operationId,
      });
      await run(start + automaticGoalPrerequisiteMaxAgeMs + 1);
      expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
      expect(await redis.hGetAll(automaticGoalPrerequisiteRetriesKey)).toEqual(
        {},
      );
    },
  );

  it("pauses armed creation and re-randomizes it when re-enabled", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const dueAt = nowMs + onboardingGoalBaseDelayMs;

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: dueAt,
        automationEnabled: false,
      }),
    ).resolves.toMatchObject({ status: "paused" });
    expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
    // R-W5-10: the pause is logged once when it starts, not on every tick.
    await processDueOnboardingSubscriberGoal({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      nowMs: dueAt,
      automationEnabled: false,
    });
    expect(
      infoSpy.mock.calls.filter(([line]) =>
        String(line).includes('"event":"onboarding_paused"'),
      ),
    ).toHaveLength(1);

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: dueAt + 1,
        automationEnabled: true,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "pending",
      nextRunAt: String(dueAt + 1 + 60_000),
      pausedAt: "",
    });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("logs a skipped run while another run holds the onboarding lock (R-W5-03)", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const before = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    await redis.set(onboardingSubscriberGoalLockKey, "other-run");

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"onboarding_skipped","workflow":"onboarding_subscriber_goal","phase":"lock","reason":"lock_busy","lock":"onboarding_lock"',
      ),
    );
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toEqual(before);
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("logs a skipped run while the community lease is busy and keeps the goal due (R-W5-03)", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    const before = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    await redis.set(communityGoalMutationLockKey, "manual-creation");
    const run = () =>
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      });

    await expect(run()).resolves.toMatchObject({ status: "not_due" });
    await expect(run()).resolves.toMatchObject({ status: "not_due" });
    expect(
      infoSpy.mock.calls.filter(([line]) =>
        String(line).includes(
          '"event":"onboarding_skipped","workflow":"onboarding_subscriber_goal","phase":"lock","reason":"lock_busy","lock":"community_lease"',
        ),
      ),
    ).toHaveLength(2);
    expect(
      infoSpy.mock.calls.filter(([line]) =>
        String(line).includes(
          '"event":"community_lease_busy","workflow":"community_goal_mutation","phase":"acquire","reason":"lock_busy","label":"onboarding_subscriber_goal"',
        ),
      ),
    ).toHaveLength(2);
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toEqual(before);
    await expect(redis.get(communityGoalMutationLockKey)).resolves.toBe(
      "manual-creation",
    );
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("terminates a created but unhighlighted goal without retrying", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    hoisted.createSubscriberGoal.mockResolvedValue({
      post: { id: "t3_unhighlighted", title: "Welcome to r/ExampleSub!" },
      highlightResult: {
        status: "not_highlighted",
        selectedPostId: "t3_unhighlighted",
        verifiedHighlighted: false,
        failureCategory: "write",
        errorMessage: "no permission",
        issues: [{ category: "write", message: "no permission" }],
        capacityOutcome: "not_needed",
        cleanupOutcome: "not_needed",
        removedManagedHighlightIds: [],
        preservedHighlightIds: [],
        rollbackOutcome: "not_needed",
      },
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({ status: "created", postId: "t3_unhighlighted" });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "complete",
      resultStatus: "created_not_highlighted",
    });
    expect(hoisted.notifyHighlightFailure).toHaveBeenCalledOnce();
  });

  it("allows only one overlapping automatic creation", async () => {
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });

    const results = await Promise.all([
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ]);

    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();
    expect(results.map((result) => result.status).sort()).toEqual([
      "created",
      "not_due",
    ]);
  });

  it("recovers a processing state after its prior lock expires", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await initializeOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    await redis.hSet(onboardingSubscriberGoalStateKey, {
      status: "processing",
      startedAt: String(nowMs),
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: nowMs + onboardingGoalBaseDelayMs,
      }),
    ).resolves.toMatchObject({ status: "created" });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('"event":"onboarding_goal_processing_resumed"'),
    );
  });

  it("does not arm onboarding from malformed state", async () => {
    await redis.hSet(onboardingSubscriberGoalStateKey, {
      version: "invalid",
      status: "pending",
    });

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs,
      }),
    ).resolves.toMatchObject({
      status: "failed",
      stateFailureReason: "state_unparseable",
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      version: "invalid",
      status: "pending",
    });
  });

  it("recovers onboarding when lifecycle state is absent", async () => {
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "awaiting_warning",
      lifecycleSource: "recovery",
    });
  });

  it("arms creation from the actual successful modmail time", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({ status: "awaiting_warning", nextRunAt: "" });

    const sentAt = nowMs + 60_000;
    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: sentAt,
      }),
    ).resolves.toMatchObject({ status: "sent" });

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "pending",
      reminderSentAt: String(sentAt),
      nextRunAt: String(
        sentAt +
          onboardingGoalBaseDelayMs +
          onboardingGoalStaggerMinMinutes * 60_000,
      ),
    });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
  });

  it("re-arms a newly eligible lifecycle and creates exactly one goal", async () => {
    const previousCompletedAt = nowMs - 60_000;
    await redis.hSet(onboardingSubscriberGoalStateKey, {
      version: "onboarding_subscriber_goal_v4",
      status: "complete",
      armedAt: String(nowMs - 120_000),
      lifecycleSource: "upgrade",
      creationStaggerMinutes: "5",
      operationId: `onboarding:onboarding_subscriber_goal_v4:${nowMs - 120_000}`,
      completedAt: String(previousCompletedAt),
      resultStatus: "ineligible",
      eligibilitySubscriberCount: "44",
    });
    await redis.hSet(onboardingReminderStateKey, {
      version: "onboarding_reminder_v3",
      status: "complete",
      nextRunAt: String(previousCompletedAt),
      armedAt: String(nowMs - 120_000),
      lifecycleSource: "upgrade",
      reminderStaggerMinutes: "1",
      completedAt: String(previousCompletedAt),
      result: "ineligible",
      eligibilitySubscriberCount: "44",
    });
    vi.spyOn(Math, "random").mockReturnValue(0);

    await reconcileOnboardingForLifecycle(reddit as never, redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + 60_000,
      }),
    ).resolves.toMatchObject({ status: "sent" });

    const goal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(goal.nextRunAt),
      }),
    ).resolves.toMatchObject({ status: "created", postId: "t3_created" });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledOnce();
  });

  it("prints one ending warning when the warning run finds the community ineligible (R-W5-11)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(Math, "random").mockReturnValue(0);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 39,
      type: "public",
      nsfw: false,
    });

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + 60_000,
      }),
    ).resolves.toMatchObject({ status: "ineligible" });

    // The goal and the warning end in one save, so one line covers both.
    expect(onboardingEndedLines(warn)).toEqual([
      expect.objectContaining({
        workflow: "onboarding_subscriber_goal",
        resultStatus: "ineligible",
        reason: "subscriber_count",
        subscriberCount: 39,
      }),
    ]);
  });

  it("logs each successful onboarding transition in order", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Math, "random").mockReturnValue(0);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "install",
      nowMs,
    });

    const sentAt = nowMs + 60_000;
    await processDueOnboardingReminder({
      reddit: reddit as never,
      redis: redis as never,
      nowMs: sentAt,
    });
    const goalState = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    await processDueOnboardingSubscriberGoal({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      nowMs: Number(goalState.nextRunAt),
    });

    const trackedEvents = new Set([
      "onboarding_reminder_scheduled",
      "onboarding_modmail_dispatch_started",
      "onboarding_modmail_sent",
      "onboarding_goal_scheduled",
      "onboarding_goal_creation_started",
      "onboarding_goal_created",
    ]);
    const events = infoSpy.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("[diagnostic] "))
      .map((line) => JSON.parse(line.slice("[diagnostic] ".length)).event)
      .filter((event: string) => trackedEvents.has(event));

    expect(events).toEqual([...trackedEvents]);
    // R-W5-11: a sent warning and a created goal print no ending warning.
    expect(onboardingEndedLines(warn)).toEqual([]);
  });

  it("repairs a sent reminder without sending duplicate modmail", async () => {
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const goal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    const sentAt = nowMs + 5 * 60_000;
    await redis.hSet(onboardingReminderStateKey, {
      version: "onboarding_reminder_v3",
      status: "complete",
      armedAt: String(nowMs),
      nextRunAt: String(sentAt),
      lifecycleSource: "upgrade",
      reminderStaggerMinutes: "5",
      sentAt: String(sentAt),
      completedAt: String(sentAt),
      result: "sent",
    });

    await processDueOnboardingReminder({
      reddit: reddit as never,
      redis: redis as never,
      nowMs: sentAt + 60_000,
    });

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "pending",
      nextRunAt: String(
        sentAt +
          onboardingGoalBaseDelayMs +
          Number(goal.creationStaggerMinutes) * 60_000,
      ),
    });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("keeps creation scheduled without resending when modmail fails mid-send (R-W5-21)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    reddit.modMail.createModNotification.mockRejectedValue(
      new Error("modmail unavailable"),
    );

    await expect(
      processDueOnboardingReminder({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: nowMs + 60_000,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
    const goal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    expect(goal).toMatchObject({
      status: "pending",
      reminderSentAt: String(nowMs + 60_000),
      resultStatus: "",
      nextRunAt: String(
        nowMs +
          60_000 +
          onboardingGoalBaseDelayMs +
          Number(goal.creationStaggerMinutes) * 60_000,
      ),
    });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
  });

  it("skips a community that drops to 39 subscribers after its warning", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const sentAt = nowMs + 60_000;
    await processDueOnboardingReminder({
      reddit: reddit as never,
      redis: redis as never,
      nowMs: sentAt,
    });
    reddit.getAppUser.mockClear();
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 39,
      type: "public",
      nsfw: false,
    });
    const goal = await redis.hGetAll(onboardingSubscriberGoalStateKey);

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(goal.nextRunAt),
      }),
    ).resolves.toMatchObject({
      status: "ineligible",
      eligibilitySubscriberCount: 39,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      resultStatus: "ineligible",
      eligibilitySubscriberCount: "39",
      ineligibilityReason: "subscriber_count",
    });
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it("skips a community that becomes restricted after its warning", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const sentAt = nowMs + 60_000;
    await processDueOnboardingReminder({
      reddit: reddit as never,
      redis: redis as never,
      nowMs: sentAt,
    });
    reddit.getAppUser.mockClear();
    reddit.getCurrentSubreddit.mockResolvedValue({
      ...highlightSubredditMethods,
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 1_001,
      type: "restricted",
      nsfw: false,
    });
    const goal = await redis.hGetAll(onboardingSubscriberGoalStateKey);

    await expect(
      processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs: Number(goal.nextRunAt),
      }),
    ).resolves.toMatchObject({
      status: "ineligible",
      eligibilitySubscriberCount: 1_001,
    });
    expect(reddit.getAppUser).not.toHaveBeenCalled();
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
  });

  it.each([
    ["onboarding_subscriber_goal_v3_state", "onboarding_subscriber_goal_v3"],
    ["onboarding_subscriber_goal_v2_state", "onboarding_subscriber_goal_v2"],
  ] as const)(
    "lazily migrates pending %s work and preserves its operation identity",
    async (legacyKey, legacyVersion) => {
      await redis.hSet(legacyKey, {
        version: legacyVersion,
        status: "pending",
        armedAt: String(nowMs),
        nextRunAt: String(nowMs - 1),
        lifecycleSource: "upgrade",
        attempts: "3",
      });

      await processDueOnboardingSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        nowMs,
      });
      const migrated = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      expect(migrated).toMatchObject({
        status: "awaiting_warning",
        migratedFromVersion: legacyVersion,
        legacyAttempts: "3",
        nextRunAt: "",
      });
      expect(migrated.operationId).toBe(
        legacyVersion.endsWith("v3")
          ? `onboarding:onboarding_subscriber_goal_v3:${nowMs}`
          : `onboarding:${nowMs}`,
      );
    },
  );

  it("keeps creation for ambiguous legacy processing work without resending (R-W5-21)", async () => {
    await redis.hSet("onboarding_subscriber_goal_v3_state", {
      version: "onboarding_subscriber_goal_v3",
      status: "processing",
      armedAt: String(nowMs),
      nextRunAt: String(nowMs - 1),
      lifecycleSource: "upgrade",
      attempts: "1",
    });

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      nowMs,
      migrationOnly: true,
    });

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "pending",
      reminderSentAt: String(nowMs),
      resultStatus: "",
      migratedFromVersion: "onboarding_subscriber_goal_v3",
    });
  });

  it("migrates legacy v1 JSON work", async () => {
    await redis.set(
      "onboarding_subscriber_goal_v1",
      JSON.stringify({
        status: "pending",
        armedAt: nowMs,
        lifecycleSource: "upgrade",
        attempts: 2,
      }),
    );
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      nowMs: nowMs + 1,
      migrationOnly: true,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "awaiting_warning",
      migratedFromVersion: "onboarding_subscriber_goal_v1",
      legacyAttempts: "2",
    });
  });

  it.each(["onboarding_reminder_v1", "onboarding_reminder_v2"])(
    "migrates pending reminder-only %s work",
    async (legacyVersion) => {
      await redis.hSet(`${legacyVersion}_state`, {
        version: legacyVersion,
        status: "pending",
        armedAt: String(nowMs),
        nextRunAt: String(nowMs),
        lifecycleSource: "upgrade",
      });
      await initializeRawOnboardingSubscriberGoal(redis as never, {
        nowMs,
        migrationOnly: true,
      });
      await expect(
        redis.hGetAll(onboardingSubscriberGoalStateKey),
      ).resolves.toMatchObject({
        migratedFromVersion: legacyVersion,
        status: "awaiting_warning",
      });
    },
  );

  it("keeps offsets stable under concurrent NX initialization", async () => {
    await Promise.all([
      initializeRawOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      }),
      initializeRawOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "upgrade",
        nowMs: nowMs + 1,
      }),
    ]);
    const first = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs: nowMs + 2,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toEqual(first);
  });

  it("does not lazily rearm completed legacy work", async () => {
    await redis.hSet("onboarding_subscriber_goal_v3_state", {
      version: "onboarding_subscriber_goal_v3",
      status: "complete",
      armedAt: String(nowMs),
      nextRunAt: String(nowMs),
    });
    await redis.hSet("onboarding_reminder_v2_state", {
      version: "onboarding_reminder_v2",
      status: "pending",
      armedAt: String(nowMs),
      nextRunAt: String(nowMs),
      lifecycleSource: "upgrade",
    });
    await initializeRawOnboardingSubscriberGoal(redis as never, {
      nowMs,
      migrationOnly: true,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toEqual({});

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs: nowMs + 1,
    });
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "awaiting_warning",
      migratedFromVersion: "",
    });
  });

  it.each([
    ["result: failed", { result: "failed" }, "failed"],
    ["missing result", { result: "" }, "missing"],
    ["sent without sentAt", { result: "sent", sentAt: "" }, "sent"],
    [
      "unknown future result",
      { result: "brand_new_result" },
      "brand_new_result",
    ],
  ])(
    "schedules goal creation instead of stalling when reminder finishes with %s (#224)",
    async (_label, warningPatch, expectedRawResult) => {
      vi.useFakeTimers();
      vi.setSystemTime(nowMs);
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      onTestFinished(() => {
        errorSpy.mockRestore();
        infoSpy.mockRestore();
      });

      await initializeRawOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      await scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      const existingWarning = await readOnboardingWarningFields(redis as never);
      await redis.hSet(
        onboardingSubscriberGoalStateKey,
        onboardingWarningFields({
          ...existingWarning,
          status: "complete",
          completedAt: String(nowMs + 1_000),
          ...warningPatch,
        }),
      );

      vi.setSystemTime(nowMs + 1_000);
      await dispatchOnboardingJob({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        permissionWorkAllowed: true,
      });

      const goal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      expect(goal.status).toBe("pending");
      expect(Number(goal.nextRunAt)).toBeGreaterThan(nowMs + 1_000);
      expect(await redis.zScore(dueJobsKey, "onboarding")).toBe(
        Number(goal.nextRunAt),
      );
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      const untranslatableLogs = errorSpy.mock.calls.filter(([line]) =>
        String(line).includes("onboarding_reminder_untranslatable_result"),
      );
      expect(untranslatableLogs).toHaveLength(1);
      expect(String(untranslatableLogs[0]?.[0])).toContain(
        `"reminderResult":"${expectedRawResult}"`,
      );
      expect(
        infoSpy.mock.calls.some(
          ([line]) =>
            String(line).includes(
              "onboarding_goal_scheduled_after_unknown_warning",
            ) && String(line).includes('"reason":"untranslatable_result"'),
        ),
      ).toBe(true);
    },
  );

  it("creates one goal at due time and sends no modmail on upgrade after an untranslatable reminder result (#224)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    });

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const existingWarning = await readOnboardingWarningFields(redis as never);
    await redis.hSet(
      onboardingSubscriberGoalStateKey,
      onboardingWarningFields({
        ...existingWarning,
        status: "complete",
        completedAt: String(nowMs + 1_000),
        result: "failed",
      }),
    );

    vi.setSystemTime(nowMs + 1_000);
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
    });
    const scheduled = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    expect(scheduled.status).toBe("pending");
    const dueAt = Number(scheduled.nextRunAt);
    expect(dueAt).toBeGreaterThan(nowMs + 1_000);

    await reconcileOnboardingForLifecycle(reddit as never, redis as never, {
      lifecycleSource: "upgrade",
      nowMs: nowMs + 60_000,
      appSettings: settings,
    });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({ status: "pending", nextRunAt: String(dueAt) });

    vi.setSystemTime(dueAt);
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
    });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledTimes(1);
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "complete",
      resultStatus: "created",
    });
  });

  it("schedules and creates one goal after pre-dispatch reminder retry exhaustion without resending modmail on upgrade (#224)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => {
      errorSpy.mockRestore();
      infoSpy.mockRestore();
    });

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });

    const originalGetCurrentSubreddit = reddit.getCurrentSubreddit;
    reddit.getCurrentSubreddit = vi.fn(async () => {
      throw new Error("temporary reddit failure");
    });

    let runAt = Number(
      (await readOnboardingWarningFields(redis as never)).nextRunAt,
    );
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      vi.setSystemTime(runAt);
      await dispatchOnboardingJob({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        permissionWorkAllowed: true,
      });
      const warning = await readOnboardingWarningFields(redis as never);
      expect(warning.attempts).toBe(String(attempt));
      if (attempt < 3) runAt = Number(warning.nextRunAt);
    }

    reddit.getCurrentSubreddit = originalGetCurrentSubreddit;
    const scheduled = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    expect(scheduled.status).toBe("pending");
    const dueAt = Number(scheduled.nextRunAt);
    expect(dueAt).toBeGreaterThan(runAt);
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.some(
        ([line]) =>
          String(line).includes(
            "onboarding_goal_scheduled_after_unknown_warning",
          ) && String(line).includes('"reason":"retry_exhausted"'),
      ),
    ).toBe(true);

    await reconcileOnboardingForLifecycle(reddit as never, redis as never, {
      lifecycleSource: "upgrade",
      nowMs: runAt + 60_000,
      appSettings: settings,
    });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();

    vi.setSystemTime(dueAt);
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
    });
    expect(hoisted.createSubscriberGoal).toHaveBeenCalledTimes(1);
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "complete",
      resultStatus: "created",
    });
  });

  it.each([
    ["failed", "30 days old", -30 * 24 * 60 * 60 * 1000, "stagger_from_now"],
    ["failed", "zero", 0, "full_delay_from_now"],
    ["failed", "1 minute old", -60_000, "anchor_plus_delay"],
    [
      "retry_exhausted",
      "30 days old",
      -30 * 24 * 60 * 60 * 1000,
      "stagger_from_now",
    ],
    ["retry_exhausted", "zero", 0, "full_delay_from_now"],
  ] as const)(
    "respects completedAt (%s, %s) without immediately creating the goal (#224)",
    async (result, _label, completedOffsetMs, expectation) => {
      vi.useFakeTimers();
      vi.setSystemTime(nowMs);
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      onTestFinished(() => {
        errorSpy.mockRestore();
        infoSpy.mockRestore();
      });

      await initializeRawOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      await scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      const existingWarning = await readOnboardingWarningFields(redis as never);
      const completedAtMs =
        completedOffsetMs === 0 ? 0 : nowMs + completedOffsetMs;
      await redis.hSet(
        onboardingSubscriberGoalStateKey,
        onboardingWarningFields({
          ...existingWarning,
          status: "complete",
          completedAt: String(completedAtMs),
          result,
          ...(result === "retry_exhausted" ? { attempts: "3" } : {}),
        }),
      );

      await dispatchOnboardingJob({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        permissionWorkAllowed: true,
      });

      const goal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      const staggerMs = Number(goal.creationStaggerMinutes) * 60 * 1000;
      expect(goal.status).toBe("pending");
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      if (expectation === "stagger_from_now") {
        expect(Number(goal.reminderSentAt)).toBe(completedAtMs);
        expect(Number(goal.nextRunAt)).toBe(nowMs + staggerMs);
      } else if (expectation === "full_delay_from_now") {
        expect(Number(goal.reminderSentAt)).toBe(nowMs);
        expect(Number(goal.nextRunAt)).toBe(
          nowMs + onboardingGoalBaseDelayMs + staggerMs,
        );
      } else {
        expect(Number(goal.reminderSentAt)).toBe(completedAtMs);
        expect(Number(goal.nextRunAt)).toBe(
          completedAtMs + onboardingGoalBaseDelayMs + staggerMs,
        );
      }
    },
  );

  it("resets the shared 48-hour prerequisite retry window when scheduling the goal after reminder retry exhaustion (#224)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => {
      errorSpy.mockRestore();
      infoSpy.mockRestore();
    });

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const initialGoal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    // Simulate a prerequisite deferral recorded 47 hours earlier for the same
    // operationId so only 1 hour would remain if the window were not cleared.
    await nextAutomaticGoalPrerequisiteRetry(
      redis as never,
      initialGoal.operationId!,
      nowMs - 47 * 60 * 60 * 1000,
    );

    const originalGetCurrentSubreddit = reddit.getCurrentSubreddit;
    reddit.getCurrentSubreddit = vi.fn(async () => {
      throw new Error("temporary reddit failure");
    });

    let runAt = Number(
      (await readOnboardingWarningFields(redis as never)).nextRunAt,
    );
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      vi.setSystemTime(runAt);
      await dispatchOnboardingJob({
        reddit: reddit as never,
        redis: redis as never,
        appSettings: settings,
        permissionWorkAllowed: true,
      });
      const warning = await readOnboardingWarningFields(redis as never);
      if (attempt < 3) runAt = Number(warning.nextRunAt);
    }

    const scheduled = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    expect(scheduled.status).toBe("pending");
    const dueAt = Number(scheduled.nextRunAt);

    // At due time (well past 48h from the old deferral), an uncertain
    // eligibility check must defer as pending rather than immediately exhausting.
    reddit.getCurrentSubreddit = vi.fn(async () => ({
      ...(await originalGetCurrentSubreddit()),
      type: undefined,
    }));
    vi.setSystemTime(dueAt);
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
    });

    const afterUncertain = await redis.hGetAll(
      onboardingSubscriberGoalStateKey,
    );
    expect(afterUncertain.status).toBe("pending");
    expect(afterUncertain.resultStatus ?? "").toBe("");
    expect(Number(afterUncertain.nextRunAt)).toBeGreaterThan(dueAt);
  });

  it.each([
    ["complete", "failed"],
    ["complete", "retry_exhausted"],
    ["pending", "failed"],
    ["pending", "retry_exhausted"],
  ] as const)(
    "reconcileCompletedReminder leaves a %s goal unchanged when reminder finishes with %s (#224)",
    async (goalStatus, reminderResult) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => errorSpy.mockRestore());

      await initializeRawOnboardingSubscriberGoal(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      await scheduleOnboardingReminder(redis as never, {
        lifecycleSource: "upgrade",
        nowMs,
      });
      const existingWarning = await readOnboardingWarningFields(redis as never);
      const originalNextRunAt = nowMs + 12 * 60 * 60 * 1000;
      await redis.hSet(onboardingSubscriberGoalStateKey, {
        ...(goalStatus === "complete"
          ? {
              status: "complete",
              completedAt: String(nowMs + 500),
              resultStatus: "existing",
              postId: "t3_existing",
              existingSource: "highlighted",
            }
          : {
              status: "pending",
              reminderSentAt: String(nowMs + 500),
              nextRunAt: String(originalNextRunAt),
            }),
        ...onboardingWarningFields({
          ...existingWarning,
          status: "complete",
          completedAt: String(nowMs + 500),
          result: reminderResult,
        }),
      });

      await reconcileCompletedReminder(
        redis as never,
        {
          version: "onboarding_reminder_v3",
          lifecycleSource: "upgrade",
          armedAt: nowMs,
          reminderStaggerMinutes: 1,
          nextRunAt: nowMs + 60_000,
          status: "complete",
          completedAt: nowMs + 500,
          result: reminderResult,
          attempts: reminderResult === "retry_exhausted" ? 3 : 1,
        },
        nowMs + 1_000,
      );

      const after = await redis.hGetAll(onboardingSubscriberGoalStateKey);
      if (goalStatus === "complete") {
        expect(after).toMatchObject({
          status: "complete",
          resultStatus: "existing",
          postId: "t3_existing",
        });
      } else {
        expect(after).toMatchObject({
          status: "pending",
          reminderSentAt: String(nowMs + 500),
          nextRunAt: String(originalNextRunAt),
        });
      }
      expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
    },
  );

  it("does not reschedule an already-complete goal when the reminder has an untranslatable or exhausted result (#224)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    onTestFinished(() => {
      vi.useRealTimers();
    });

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    await scheduleOnboardingReminder(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const existingWarning = await readOnboardingWarningFields(redis as never);
    await redis.hSet(onboardingSubscriberGoalStateKey, {
      status: "complete",
      completedAt: String(nowMs + 500),
      resultStatus: "existing",
      postId: "t3_existing",
      existingSource: "highlighted",
      ...onboardingWarningFields({
        ...existingWarning,
        status: "complete",
        completedAt: String(nowMs + 500),
        result: "failed",
      }),
    });

    vi.setSystemTime(nowMs + 1_000);
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
    });

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toMatchObject({
      status: "complete",
      resultStatus: "existing",
      postId: "t3_existing",
    });
    expect(await redis.zScore(dueJobsKey, "onboarding")).toBeUndefined();
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("keeps malformed non-empty goal state untouched and unscheduled even after an earlier read warn, while still arming absent state (#224)", async () => {
    resetDiagnosticOnceKeys();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    const malformed = {
      version: "onboarding_subscriber_goal_v4",
      status: "bogus_status",
      operationId: "op-malformed",
    };
    await redis.hSet(onboardingSubscriberGoalStateKey, malformed);

    // An earlier read logs a warn under "onboarding_state"; the deadline index
    // must still emit its own error under a distinct once-key.
    await expect(readOnboardingGoalState(redis as never)).resolves.toEqual({
      state: undefined,
      malformed: true,
    });
    expect(
      warnSpy.mock.calls.some(([line]) =>
        String(line).includes("stored_state_conflict"),
      ),
    ).toBe(true);

    const fail = vi.fn();
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
      fail,
    });

    await expect(
      redis.hGetAll(onboardingSubscriberGoalStateKey),
    ).resolves.toEqual(malformed);
    expect(await redis.zScore(dueJobsKey, "onboarding")).toBeUndefined();
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(
      "onboarding_subscriber_goal:state_unparseable",
    );
    expect(
      errorSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("stored_state_conflict") &&
          String(line).includes('"phase":"deadline_index"'),
      ),
    ).toBe(true);

    // Must-not regression: an absent goal hash still arms onboarding.
    redis.hashes.delete(onboardingSubscriberGoalStateKey);
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
    });
    const armed = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    expect(armed.status).toBe("awaiting_warning");
    expect(await redis.zScore(dueJobsKey, "onboarding")).toBeTypeOf("number");
  });

  it("keeps malformed non-empty reminder state untouched, logs error, and unschedules onboarding (#224)", async () => {
    resetDiagnosticOnceKeys();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errorSpy.mockRestore());

    await initializeRawOnboardingSubscriberGoal(redis as never, {
      lifecycleSource: "upgrade",
      nowMs,
    });
    const malformedWarning = onboardingWarningFields({
      version: "onboarding_reminder_v3",
      status: "bogus_status",
    });
    await redis.hSet(onboardingSubscriberGoalStateKey, malformedWarning);

    const fail = vi.fn();
    await dispatchOnboardingJob({
      reddit: reddit as never,
      redis: redis as never,
      appSettings: settings,
      permissionWorkAllowed: true,
      fail,
    });

    await expect(readOnboardingWarningFields(redis as never)).resolves.toEqual({
      version: "onboarding_reminder_v3",
      status: "bogus_status",
    });
    expect(await redis.zScore(dueJobsKey, "onboarding")).toBeUndefined();
    expect(fail).toHaveBeenCalledWith("onboarding_reminder:state_unparseable");
    expect(
      errorSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("stored_state_conflict") &&
          String(line).includes('"workflow":"onboarding_reminder"') &&
          String(line).includes('"phase":"deadline_index"'),
      ),
    ).toBe(true);
    expect(hoisted.createSubscriberGoal).not.toHaveBeenCalled();
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });
});
