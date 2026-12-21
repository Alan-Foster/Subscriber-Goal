import { describe, expect, it, vi } from "vitest";
import {
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
  ctaOnlyPostKind,
} from "../../shared/postKind";
import { saveCanonicalGoalPointer } from "../data/highlightManagement";
import {
  autoCreateNextGoalSuccessorsKey,
  postCompletedTimeSuffix,
  postGoalSuffix,
  postHeightSuffix,
  postKindSuffix,
  subscriberGoalsKey,
} from "../data/subGoalData";
import { registerSubscriberGoalPost } from "../data/subscriberGoalPostRegistry";
import { subscriberGoalRegistryBackfillKey } from "../data/subscriberGoalRegistryBackfillState";
import { getAppSettings } from "../settings";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import { processDueAppRepair, scheduleAppRepair } from "./appRepair";
import { checkSuccessorInventory } from "./autoCreateNextGoalPrerequisites";
import { withCommunityGoalMutationLease } from "./communityGoalMutation";
import {
  findValidSubscriberGoals,
  goalDiscoverySearchCursorKey,
  goalDiscoverySearchCursorTtlMs,
  onboardingAuthorSearchBudgetMs,
  onboardingAuthorSearchLimit,
  onboardingAuthorSearchMaxPages,
} from "./goalDiscovery";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import { deferOnUnknownGoalIdentity } from "./legacyGoalIdentity";
import * as postModule from "./post";
import { reconcileOnboardingForLifecycle } from "./onboardingLifecycle";
import {
  onboardingSubscriberGoalVersion,
  processDueOnboardingSubscriberGoal,
} from "./onboardingSubscriberGoal";
import { saveOnboardingState } from "./onboardingGoalState";

async function seedFinishedClassicSourceGoal(
  world: ReturnType<typeof createFaultWorld>,
  postId: `t3_${string}`,
  createdAtMs: number,
  completedAtMs: number,
): Promise<void> {
  const redis = world.redis as unknown as RedisClient;
  world.redditImpl.addPost({
    id: postId,
    createdAt: new Date(createdAtMs),
    postData: {
      postKind: subscriberGoalPostKind,
      postHeight: "regular",
      goal: 100,
    },
  });
  await registerSubscriberGoalPost(redis, postId, createdAtMs);
  await redis.hSet(subscriberGoalsKey, {
    [`${postId}${postKindSuffix}`]: subscriberGoalPostKind,
    [`${postId}${postHeightSuffix}`]: "regular",
    [`${postId}${postGoalSuffix}`]: "100",
    [`${postId}${postCompletedTimeSuffix}`]: String(completedAtMs),
  });
}

describe("nested snapshot compatibility (#535)", () => {
  it.each([
    { snapshot: false, stored: false },
    { snapshot: true, stored: false },
    { snapshot: false, stored: true },
    { snapshot: true, stored: true },
  ])(
    "preserves discovery and highlight choice with snapshot=$snapshot and stored=$stored",
    async ({ snapshot, stored }) => {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const posts = [
        ["t3_classic", subscriberGoalPostKind, "short"],
        ["t3_tiny", subscribeOnlyPostKind, "tiny"],
        ["t3_cta", ctaOnlyPostKind, "cta"],
      ] as const;
      for (const [index, [id, postKind, height]] of posts.entries()) {
        const goal = {
          v: 1,
          target: height === "short" ? 999 : null,
          postHeight: height,
          colorTheme: "blue",
          language: "en",
          headerText: null,
          afterSubscribeAction: {
            type: "top-post-day",
            buttonText: "View the Top Post Today",
            colorTheme: "blue",
          },
          afterSubscribePreset: "top-post-day",
        };
        world.redditImpl.addPost({
          id,
          createdAt: new Date(nowMs - 3000 + index * 1000),
          postData: { postKind, ...(snapshot ? { goal } : {}) },
        });
        if (!stored) continue;
        await redis.hSet(subscriberGoalsKey, {
          [id + postKindSuffix]: postKind,
          [id + postHeightSuffix]: height,
          ...(height === "short" ? { [id + postGoalSuffix]: "500" } : {}),
        });
      }
      const result = await findValidSubscriberGoals(reddit, redis, nowMs);
      expect(result.candidates).toHaveLength(3);
      for (const [id, , height] of posts) {
        const candidate = result.candidates.find(
          (entry) => entry.postId === id,
        );
        if (!stored) {
          expect(candidate?.classification).toBe("ambiguous");
          continue;
        }
        expect(candidate).toMatchObject({
          classification: height === "short" ? "classic" : height,
          classificationConfidence: "migrated_consistent",
          ...(height === "short" ? { goal: 500 } : {}),
        });
      }
      const selected = await ensureExistingSubscriberGoalHighlighted({
        reddit,
        redis,
        nowMs,
      });
      if (!stored) {
        expect(world.redditImpl.highlights).toEqual([]);
        return;
      }
      expect(selected.postId).toBe("t3_classic");
      expect(
        world.redditImpl.highlights.map((highlight) => highlight.postId),
      ).toEqual(["t3_classic"]);
    },
  );
});

describe("goalDiscovery pagination and lag hardening (#512)", () => {
  it("paginates searchPosts past 100 app posts and finds a classic goal on page 2", async () => {
    const world = createFaultWorld();
    const reddit = world.reddit as unknown as RedditClient;
    const redis = world.redis as unknown as RedisClient;
    const baseTime = Date.now() - 200_000;

    const olderGoal = world.redditImpl.addPost({
      id: "t3_goal_page2",
      createdAt: new Date(baseTime),
      postData: {
        postKind: subscriberGoalPostKind,
        postHeight: "regular",
        goal: 500,
      },
    });
    for (let i = 1; i <= 120; i += 1) {
      world.redditImpl.addPost({
        id: `t3_other_${i}`,
        createdAt: new Date(baseTime + i * 1_000),
        postData: {},
      });
    }

    const result = await findValidSubscriberGoals(reddit, redis, Date.now());

    expect(result.discoveryIncomplete).toBe(false);
    expect(result.searchInspected).toBe(121);
    expect(result.candidates).toEqual([
      expect.objectContaining({
        postId: olderGoal.id,
        source: "search",
        classification: "classic",
      }),
    ]);
    expect(world.plan.calls("reddit", "searchPosts")).toHaveLength(2);
  });

  it("fails closed on truncated search with repeatCount/firstSeenAt and blocks onboarding until scan finishes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const baseTime = nowMs - 2_000_000;
      // 1,600 non-goal posts so three consecutive runs all hit the 5-page cap.
      for (let i = 1; i <= 1_600; i += 1) {
        world.redditImpl.addPost({
          id: `t3_many_${i}`,
          createdAt: new Date(baseTime + i * 1_000),
          postData: {},
        });
      }

      const first = await findValidSubscriberGoals(reddit, redis, nowMs);
      expect(first.candidates).toEqual([]);
      expect(first.discoveryIncomplete).toBe(true);
      expect(first.searchInspected).toBe(
        onboardingAuthorSearchLimit * onboardingAuthorSearchMaxPages,
      );
      expect(await redis.get(goalDiscoverySearchCursorKey)).toBeDefined();

      const ensurance = await ensureExistingSubscriberGoalHighlighted({
        reddit,
        redis,
        nowMs: nowMs + 60_000,
      });
      expect(ensurance.status).toBe("missing");
      expect(ensurance.discoveryIncomplete).toBe(true);

      const defer = vi.fn(async () => false);
      await expect(
        deferOnUnknownGoalIdentity(ensurance, "op_truncated", defer),
      ).resolves.toBe(false);
      expect(defer).toHaveBeenCalledWith("goal_discovery_incomplete");

      const lifecycle = await reconcileOnboardingForLifecycle(reddit, redis, {
        lifecycleSource: "install",
        nowMs: nowMs + 120_000,
      });
      expect(lifecycle).toEqual({
        status: "unchanged",
        reason: "goal_discovery_incomplete",
      });

      const truncatedLogs = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes("goal_discovery_search_truncated"));
      expect(truncatedLogs).toHaveLength(3);
      expect(truncatedLogs[0]).toMatch(
        new RegExp(`"repeatCount":1.*"firstSeenAt":${nowMs}`),
      );
      expect(truncatedLogs[1]).toMatch(
        new RegExp(`"repeatCount":2.*"firstSeenAt":${nowMs}`),
      );
      expect(truncatedLogs[2]).toMatch(
        new RegExp(`"repeatCount":3.*"firstSeenAt":${nowMs}`),
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it.each([
    ["exactly 500", 500],
    ["625 (more than 500)", 625],
  ])(
    "resumes from saved cursor across runs so %s non-goal posts eventually confirm absence",
    async (_label, totalPosts) => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      try {
        const world = createFaultWorld();
        const reddit = world.reddit as unknown as RedditClient;
        const redis = world.redis as unknown as RedisClient;
        const nowMs = Date.now();
        const baseTime = nowMs - 2_000_000;

        for (let i = 1; i <= totalPosts; i += 1) {
          world.redditImpl.addPost({
            id: `t3_hist_${i}`,
            createdAt: new Date(baseTime + i * 1_000),
            postData: {},
          });
        }

        // Run 1 hits the 5-page cap and persists the cursor.
        const run1 = await findValidSubscriberGoals(reddit, redis, nowMs);
        expect(run1.candidates).toEqual([]);
        expect(run1.discoveryIncomplete).toBe(true);
        expect(await redis.get(goalDiscoverySearchCursorKey)).toBeDefined();

        // Run 2 refreshes newest page, resumes from saved cursor, reaches the
        // end cleanly, saves the completed-scan watermark, and allows
        // onboarding to proceed without re-scanning old history.
        const run2 = await ensureExistingSubscriberGoalHighlighted({
          reddit,
          redis,
          nowMs: nowMs + 60_000,
        });
        expect(run2.status).toBe("missing");
        expect(run2.discoveryIncomplete).toBeUndefined();
        expect(
          JSON.parse((await redis.get(goalDiscoverySearchCursorKey)) ?? "{}"),
        ).toMatchObject({
          status: "complete",
          newestSeenId: `t3_hist_${totalPosts}`,
        });

        const defer = vi.fn(async () => false);
        await expect(
          deferOnUnknownGoalIdentity(run2, "op_resumed_absent", defer),
        ).resolves.toBeUndefined();
        expect(defer).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );

  it("reaches goal creation in full onboarding flow with 625 non-goal app posts and no goal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const world = createFaultWorld();
    const createGoal = vi
      .spyOn(postModule, "createGoalPost")
      .mockImplementation(
        async (input) =>
          world.redditImpl.addPost({
            id: "t3_created_goal",
            title: input.title,
            postData: {
              postKind: subscriberGoalPostKind,
              postHeight: "regular",
            },
          }) as unknown as Awaited<
            ReturnType<typeof postModule.createGoalPost>
          >,
      );
    try {
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const baseTime = nowMs - 2_000_000;
      world.redditImpl.moderators = [
        { id: "t2_app", username: "subscriber-goal", permissions: ["all"] },
      ];
      (
        world.redditImpl as unknown as {
          getWikiPage: () => Promise<{ content: string }>;
          getPostFlairTemplates: () => Promise<unknown[]>;
        }
      ).getWikiPage = async () => ({ content: "[]" });
      (
        world.redditImpl as unknown as {
          getPostFlairTemplates: () => Promise<unknown[]>;
        }
      ).getPostFlairTemplates = async () => [];
      for (let i = 1; i <= 625; i += 1) {
        world.redditImpl.addPost({
          id: `t3_onb_${i}`,
          createdAt: new Date(baseTime + i * 1_000),
          postData: {},
        });
      }
      await saveOnboardingState(redis, {
        version: onboardingSubscriberGoalVersion,
        status: "pending",
        nextRunAt: nowMs - 1,
        armedAt: nowMs - 60_000,
        lifecycleSource: "install",
        creationStaggerMinutes: 0,
        operationId: "onboarding-512-625",
      });

      const appSettings = getAppSettings();
      const attempt1 = await processDueOnboardingSubscriberGoal({
        reddit,
        redis,
        appSettings,
        nowMs,
      });
      expect(attempt1.status).toBe("failed");
      expect(createGoal).not.toHaveBeenCalled();

      // Second attempt runs both discovery checks inside runOnboardingCreation:
      // check 1 finishes the scan and writes the completed watermark; check 2
      // hits the watermark immediately and proceeds to create the goal.
      const attempt2 = await processDueOnboardingSubscriberGoal({
        reddit,
        redis,
        appSettings,
        nowMs: nowMs + 10 * 60 * 1000,
      });
      expect(attempt2).toMatchObject({
        status: "created",
        postId: "t3_created_goal",
      });
      expect(createGoal).toHaveBeenCalledOnce();
    } finally {
      createGoal.mockRestore();
      warn.mockRestore();
      info.mockRestore();
      log.mockRestore();
    }
  });

  it("makes forward progress across runs even when slow Redis reads consume the 5-second budget per page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const baseNow = Date.now();
    let clockNow = baseNow;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => clockNow);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      for (let i = 1; i <= 250; i += 1) {
        world.redditImpl.addPost({
          id: `t3_slow_${i}`,
          createdAt: new Date(baseNow - 500_000 + i * 1_000),
          postData: {},
        });
      }
      // Every Redis hMGet advances the clock by 60ms (~6s per 100 posts).
      const origHMGet = world.redisImpl.hMGet.bind(world.redisImpl);
      vi.spyOn(world.redisImpl, "hMGet").mockImplementation(
        async (key, fields) => {
          clockNow += 60;
          return origHMGet(key, fields);
        },
      );

      let completed = false;
      for (let run = 0; run < 5; run += 1) {
        clockNow += 60_000;
        const result = await findValidSubscriberGoals(reddit, redis, clockNow);
        if (!result.discoveryIncomplete) {
          completed = true;
          break;
        }
      }
      expect(completed).toBe(true);
    } finally {
      clock.mockRestore();
      warn.mockRestore();
    }
  });

  it("reports complete absence (discoveryIncomplete=false) when fewer than 100 posts exist", async () => {
    const world = createFaultWorld();
    const reddit = world.reddit as unknown as RedditClient;
    const redis = world.redis as unknown as RedisClient;
    const baseTime = Date.now() - 20_000;

    for (let i = 1; i <= 5; i += 1) {
      world.redditImpl.addPost({
        id: `t3_small_${i}`,
        createdAt: new Date(baseTime + i * 1_000),
        postData: {},
      });
    }

    const discovery = await findValidSubscriberGoals(reddit, redis, Date.now());
    expect(discovery.candidates).toEqual([]);
    expect(discovery.discoveryIncomplete).toBe(false);

    const defer = vi.fn(async () => false);
    const ensurance = await ensureExistingSubscriberGoalHighlighted({
      reddit,
      redis,
      nowMs: Date.now(),
    });
    await expect(
      deferOnUnknownGoalIdentity(ensurance, "op_absent", defer),
    ).resolves.toBeUndefined();
    expect(defer).not.toHaveBeenCalled();
  });

  it("discovers a brand-new goal via getNewPosts when Reddit search lags", async () => {
    const world = createFaultWorld();
    const reddit = world.reddit as unknown as RedditClient;
    const redis = world.redis as unknown as RedisClient;
    const baseTime = Date.now() - 10_000;

    const freshGoal = world.redditImpl.addPost({
      id: "t3_recent_goal",
      createdAt: new Date(baseTime),
      postData: {
        postKind: subscriberGoalPostKind,
        postHeight: "regular",
        goal: 1000,
      },
    });
    vi.spyOn(world.redditImpl, "searchPosts").mockReturnValue({
      all: async () => [],
    });

    const discovery = await findValidSubscriberGoals(reddit, redis, Date.now());
    expect(discovery.discoveryIncomplete).toBe(false);
    expect(discovery.recentInspected).toBe(1);
    expect(discovery.candidates).toEqual([
      expect.objectContaining({
        postId: freshGoal.id,
        source: "recent",
        classification: "classic",
      }),
    ]);
  });

  it("discovers a canonical goal via canonical pointer even when hidden from search and new listings", async () => {
    const world = createFaultWorld();
    const reddit = world.reddit as unknown as RedditClient;
    const redis = world.redis as unknown as RedisClient;
    const baseTime = Date.now() - 10_000;

    const canonicalGoal = world.redditImpl.addPost({
      id: "t3_canonical_lagged",
      createdAt: new Date(baseTime),
      postData: {
        postKind: subscriberGoalPostKind,
        postHeight: "regular",
        goal: 2000,
      },
    });
    world.redditImpl.hiddenFromListing.add(canonicalGoal.id);
    await saveCanonicalGoalPointer(redis, {
      canonicalPostId: canonicalGoal.id,
      reconciledAt: baseTime,
    });

    const discovery = await findValidSubscriberGoals(reddit, redis, Date.now());
    expect(discovery.discoveryIncomplete).toBe(false);
    expect(discovery.candidates).toEqual([
      expect.objectContaining({
        postId: canonicalGoal.id,
        source: "registered",
        classification: "classic",
      }),
    ]);
  });

  it("stops author search when the 5-second budget is exhausted, saves cursor, and fails closed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const baseNow = Date.now();
    let clockNow = baseNow;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => clockNow);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      for (let i = 1; i <= 250; i += 1) {
        world.redditImpl.addPost({
          id: `t3_budget_${i}`,
          createdAt: new Date(baseNow - 500_000 + i * 1_000),
          postData: {},
        });
      }
      const originalSearch = world.redditImpl.searchPosts.bind(
        world.redditImpl,
      );
      vi.spyOn(world.redditImpl, "searchPosts").mockImplementation((opts) => {
        const listing = originalSearch(opts);
        return {
          all: async () => {
            const posts = await listing.all();
            clockNow += onboardingAuthorSearchBudgetMs + 1;
            return posts;
          },
        };
      });

      const discovery = await findValidSubscriberGoals(reddit, redis, baseNow);
      expect(discovery.discoveryIncomplete).toBe(true);
      expect(discovery.searchInspected).toBe(onboardingAuthorSearchLimit);
      expect(await redis.get(goalDiscoverySearchCursorKey)).toBeDefined();
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /goal_discovery_search_truncated.*"reason":"budget_exhausted"/,
        ),
      );
    } finally {
      clock.mockRestore();
      warn.mockRestore();
    }
  });

  it("fails closed with cursor_stalled if searchPosts repeats the same full page cursor", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const baseTime = Date.now() - 10_000;
      const repeatedPage = Array.from(
        { length: onboardingAuthorSearchLimit },
        (_, index) =>
          world.redditImpl.addPost({
            id: `t3_stall_${index}`,
            createdAt: new Date(baseTime + index),
            postData: {},
          }),
      );
      vi.spyOn(world.redditImpl, "searchPosts").mockReturnValue({
        all: async () => repeatedPage.map((post) => ({ ...post })),
      });

      const discovery = await findValidSubscriberGoals(
        reddit,
        redis,
        Date.now(),
      );
      expect(discovery.candidates).toEqual([]);
      expect(discovery.discoveryIncomplete).toBe(true);
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /goal_discovery_search_truncated.*"reason":"cursor_stalled"/,
        ),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("prevents AutoGoal duplicate when a finished source goal exists and live successor is missing from search but in /new", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      await redis.hSet(subscriberGoalRegistryBackfillKey, {
        status: "complete",
      });
      await seedFinishedClassicSourceGoal(
        world,
        "t3_finished_src",
        nowMs - 48 * 60 * 60 * 1000,
        nowMs - 25 * 60 * 60 * 1000,
      );
      const liveSuccessor = world.redditImpl.addPost({
        id: "t3_live_in_new",
        createdAt: new Date(nowMs - 1_000),
        postData: {
          postKind: subscriberGoalPostKind,
          postHeight: "regular",
        },
      });
      await redis.hSet(subscriberGoalsKey, {
        [`${liveSuccessor.id}${postKindSuffix}`]: subscriberGoalPostKind,
        [`${liveSuccessor.id}${postHeightSuffix}`]: "regular",
        [`${liveSuccessor.id}${postGoalSuffix}`]: "10000",
      });
      // Search lags and misses the brand-new live successor.
      vi.spyOn(world.redditImpl, "searchPosts").mockReturnValue({
        all: async () => [],
      });

      const summary = {
        due: 1,
        created: 0,
        skipped: 0,
        rescheduled: 0,
        failed: 0,
        exhausted: 0,
      };
      const canCreate = await withCommunityGoalMutationLease(
        redis,
        (lease) =>
          checkSuccessorInventory(
            {
              reddit,
              redis,
              appSettings: getAppSettings(),
              canStart: () => true,
              sourcePostId: "t3_finished_src",
              operationId: "auto-goal:t3_finished_src",
              creationAttempted: false,
              creationFinished: false,
              nowMs,
              summary,
            },
            lease,
          ),
        undefined,
        undefined,
        "goal_creation",
      );

      expect(canCreate).toBe(false);
      expect(
        await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_finished_src"),
      ).toBe(liveSuccessor.id);
    } finally {
      info.mockRestore();
    }
  });

  it("prevents AutoGoal duplicate when a finished source goal exists and live successor is behind 150 newer app posts", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      await redis.hSet(subscriberGoalRegistryBackfillKey, {
        status: "complete",
      });
      await seedFinishedClassicSourceGoal(
        world,
        "t3_finished_src2",
        nowMs - 48 * 60 * 60 * 1000,
        nowMs - 25 * 60 * 60 * 1000,
      );
      const liveSuccessor = world.redditImpl.addPost({
        id: "t3_live_page2",
        createdAt: new Date(nowMs - 200_000),
        postData: {
          postKind: subscriberGoalPostKind,
          postHeight: "regular",
        },
      });
      await redis.hSet(subscriberGoalsKey, {
        [`${liveSuccessor.id}${postKindSuffix}`]: subscriberGoalPostKind,
        [`${liveSuccessor.id}${postHeightSuffix}`]: "regular",
        [`${liveSuccessor.id}${postGoalSuffix}`]: "10000",
      });
      for (let i = 1; i <= 150; i += 1) {
        world.redditImpl.addPost({
          id: `t3_newer_non_goal_${i}`,
          createdAt: new Date(nowMs - 190_000 + i * 1_000),
          postData: {},
        });
      }

      const summary = {
        due: 1,
        created: 0,
        skipped: 0,
        rescheduled: 0,
        failed: 0,
        exhausted: 0,
      };
      const canCreate = await withCommunityGoalMutationLease(
        redis,
        (lease) =>
          checkSuccessorInventory(
            {
              reddit,
              redis,
              appSettings: getAppSettings(),
              canStart: () => true,
              sourcePostId: "t3_finished_src2",
              operationId: "auto-goal:t3_finished_src2",
              creationAttempted: false,
              creationFinished: false,
              nowMs,
              summary,
            },
            lease,
          ),
        undefined,
        undefined,
        "goal_creation",
      );

      expect(canCreate).toBe(false);
      expect(
        await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_finished_src2"),
      ).toBe(liveSuccessor.id);
    } finally {
      info.mockRestore();
    }
  });

  it("defers AutoGoal when only the finished source goal is found and author search is truncated", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      await seedFinishedClassicSourceGoal(
        world,
        "t3_finished_trunc",
        nowMs - 48 * 60 * 60 * 1000,
        nowMs - 25 * 60 * 60 * 1000,
      );
      for (let i = 1; i <= 550; i += 1) {
        world.redditImpl.addPost({
          id: `t3_ag_trunc_${i}`,
          createdAt: new Date(nowMs - 600_000 + i * 1_000),
          postData: {},
        });
      }

      const summary = {
        due: 1,
        created: 0,
        skipped: 0,
        rescheduled: 0,
        failed: 0,
        exhausted: 0,
      };
      const canCreate = await withCommunityGoalMutationLease(
        redis,
        (lease) =>
          checkSuccessorInventory(
            {
              reddit,
              redis,
              appSettings: getAppSettings(),
              canStart: () => true,
              sourcePostId: "t3_finished_trunc",
              operationId: "auto-goal:t3_finished_trunc",
              creationAttempted: false,
              creationFinished: false,
              nowMs,
              summary,
            },
            lease,
          ),
        undefined,
        undefined,
        "goal_creation",
      );

      expect(canCreate).toBe(false);
      expect(summary.failed).toBe(1);
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /auto_create_inventory_retry_scheduled.*"reason":"goal_discovery_incomplete"/,
        ),
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("logs app_repair_highlight_skipped and keeps recurring check when app repair sees discoveryIncomplete", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      for (let i = 1; i <= 550; i += 1) {
        world.redditImpl.addPost({
          id: `t3_rep_trunc_${i}`,
          createdAt: new Date(nowMs - 600_000 + i * 1_000),
          postData: {},
        });
      }
      world.redditImpl.moderators = [
        { id: "t2_app", username: "subscriber-goal", permissions: ["all"] },
      ];
      (
        world.redditImpl as unknown as {
          getWikiPage: () => Promise<{ content: string }>;
          getPostFlairTemplates: () => Promise<unknown[]>;
        }
      ).getWikiPage = async () => ({ content: "[]" });
      (
        world.redditImpl as unknown as {
          getPostFlairTemplates: () => Promise<unknown[]>;
        }
      ).getPostFlairTemplates = async () => [];
      await scheduleAppRepair(redis, nowMs, 0, {
        force: true,
        reason: "recurring_highlight_check",
      });

      await processDueAppRepair({
        reddit,
        redis,
        nowMs,
      });

      expect(info.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /app_repair_highlight_skipped.*"reason":"goal_discovery_incomplete"/,
        ),
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it.each([
    ["first page (with 150 older posts)", 40, 150],
    ["older page (behind 150 newer posts)", 150, 20],
  ])(
    "keeps deferring across repeated checks for an unreadable goal on %s",
    async (_label, newerCount, olderCount) => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      try {
        const world = createFaultWorld();
        const reddit = world.reddit as unknown as RedditClient;
        const redis = world.redis as unknown as RedisClient;
        const nowMs = Date.now();
        const baseTime = nowMs - 500_000;
        for (let i = 1; i <= olderCount; i += 1) {
          world.redditImpl.addPost({
            id: `t3_old_u_${i}`,
            createdAt: new Date(baseTime + i * 1_000),
            postData: {},
          });
        }
        const unreadable = world.redditImpl.addPost({
          id: "t3_unreadable_goal",
          createdAt: new Date(baseTime + (olderCount + 1) * 1_000),
          postData: {
            postKind: subscriberGoalPostKind,
            postHeight: "regular",
          },
        });
        for (let i = 1; i <= newerCount; i += 1) {
          world.redditImpl.addPost({
            id: `t3_new_u_${i}`,
            createdAt: new Date(baseTime + (olderCount + 1 + i) * 1_000),
            postData: {},
          });
        }
        // Fail post.getPostData on every check for the unreadable post.
        world.plan.add({
          target: "reddit",
          method: "post.getPostData",
          match: ([id]) => id === unreadable.id,
          error: new Error("14 UNAVAILABLE: transient post data failure"),
          times: 10,
        });

        for (let check = 0; check < 3; check += 1) {
          const ensurance = await ensureExistingSubscriberGoalHighlighted({
            reddit,
            redis,
            nowMs: nowMs + check * 10 * 60 * 1000,
          });
          expect(ensurance.status).toBe("missing");
          expect(ensurance.unknownPostIds).toContain(unreadable.id);
        }
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );

  it.each([
    ["first page (with 150 older posts)", 40, 150],
    ["older page (behind 150 newer posts)", 150, 20],
  ])(
    "keeps blocking for a removed goal on %s across checks, then finds it after approval",
    async (_label, newerCount, olderCount) => {
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      try {
        const world = createFaultWorld();
        const reddit = world.reddit as unknown as RedditClient;
        const redis = world.redis as unknown as RedisClient;
        const nowMs = Date.now();
        const baseTime = nowMs - 500_000;
        await redis.hSet(subscriberGoalRegistryBackfillKey, {
          status: "complete",
        });
        for (let i = 1; i <= olderCount; i += 1) {
          world.redditImpl.addPost({
            id: `t3_old_r_${i}`,
            createdAt: new Date(baseTime + i * 1_000),
            postData: {},
          });
        }
        const removedGoal = world.redditImpl.addPost({
          id: "t3_removed_goal",
          createdAt: new Date(baseTime + (olderCount + 1) * 1_000),
          removedByCategory: "moderator",
          postData: {
            postKind: subscriberGoalPostKind,
            postHeight: "regular",
          },
        });
        await redis.hSet(subscriberGoalsKey, {
          [`${removedGoal.id}${postKindSuffix}`]: subscriberGoalPostKind,
          [`${removedGoal.id}${postHeightSuffix}`]: "regular",
          [`${removedGoal.id}${postGoalSuffix}`]: "10000",
        });
        for (let i = 1; i <= newerCount; i += 1) {
          world.redditImpl.addPost({
            id: `t3_new_r_${i}`,
            createdAt: new Date(baseTime + (olderCount + 1 + i) * 1_000),
            postData: {},
          });
        }

        // First two checks while removed must both block creation.
        for (let check = 0; check < 2; check += 1) {
          const ensurance = await ensureExistingSubscriberGoalHighlighted({
            reddit,
            redis,
            nowMs: nowMs + check * 10 * 60 * 1000,
          });
          expect(ensurance.pausedByRemovedGoal).toBe(true);
          expect(ensurance.removedGoalBlockerPostIds).toContain(removedGoal.id);
        }

        // Moderator approves the post: third check finds it live and registers it.
        delete world.redditImpl.posts.get(removedGoal.id)!.removedByCategory;
        const afterApproval = await ensureExistingSubscriberGoalHighlighted({
          reddit,
          redis,
          nowMs: nowMs + 20 * 60 * 1000,
        });
        expect(afterApproval.pausedByRemovedGoal).toBeUndefined();
        expect(afterApproval.postId).toBe(removedGoal.id);
        expect(afterApproval.eligiblePostIds).toContain(removedGoal.id);
      } finally {
        info.mockRestore();
      }
    },
  );

  it("finds a late-listed goal that appears on the newest page on a later check and preserves original completedAt expiry", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const baseTime = nowMs - 500_000;
      await redis.hSet(subscriberGoalRegistryBackfillKey, {
        status: "complete",
      });
      for (let i = 1; i <= 150; i += 1) {
        world.redditImpl.addPost({
          id: `t3_old_l_${i}`,
          createdAt: new Date(baseTime + i * 1_000),
          postData: {},
        });
      }
      const lateGoal = world.redditImpl.addPost({
        id: "t3_late_listed",
        createdAt: new Date(baseTime + 151 * 1_000),
        postData: {
          postKind: subscriberGoalPostKind,
          postHeight: "regular",
        },
      });
      await redis.hSet(subscriberGoalsKey, {
        [`${lateGoal.id}${postKindSuffix}`]: subscriberGoalPostKind,
        [`${lateGoal.id}${postHeightSuffix}`]: "regular",
        [`${lateGoal.id}${postGoalSuffix}`]: "10000",
      });
      for (let i = 1; i <= 40; i += 1) {
        world.redditImpl.addPost({
          id: `t3_new_l_${i}`,
          createdAt: new Date(baseTime + (151 + i) * 1_000),
          postData: {},
        });
      }

      // Check 1: lateGoal is hidden from listings (search lag), multi-page scan
      // completes and writes the complete watermark with completedAt = nowMs.
      world.redditImpl.hiddenFromListing.add(lateGoal.id);
      const check1 = await findValidSubscriberGoals(reddit, redis, nowMs);
      expect(check1.candidates).toEqual([]);
      expect(check1.discoveryIncomplete).toBe(false);
      const markerAfterCheck1 = JSON.parse(
        (await redis.get(goalDiscoverySearchCursorKey)) ?? "{}",
      ) as { status: string; completedAt: number };
      expect(markerAfterCheck1).toMatchObject({
        status: "complete",
        completedAt: nowMs,
      });

      // Check 2 (6 hours later, still hidden): reuses watermark without
      // extending completedAt.
      const check2 = await findValidSubscriberGoals(
        reddit,
        redis,
        nowMs + 6 * 60 * 60 * 1000,
      );
      expect(check2.candidates).toEqual([]);
      const markerAfterCheck2 = JSON.parse(
        (await redis.get(goalDiscoverySearchCursorKey)) ?? "{}",
      ) as { status: string; completedAt: number };
      expect(markerAfterCheck2.completedAt).toBe(nowMs);

      // Check 3 (after 24h TTL, still hidden): complete marker expires and a
      // full 2-page scan runs again.
      const callsBefore = world.plan.calls("reddit", "searchPosts").length;
      await findValidSubscriberGoals(
        reddit,
        redis,
        nowMs + goalDiscoverySearchCursorTtlMs + 1,
      );
      const callsAfter = world.plan.calls("reddit", "searchPosts").length;
      expect(callsAfter - callsBefore).toBe(2);

      // Check 4: search now lists lateGoal (still below newestSeenId on page 1)
      // — full newest-page inspection finds it immediately.
      world.redditImpl.hiddenFromListing.delete(lateGoal.id);
      const check4 = await findValidSubscriberGoals(
        reddit,
        redis,
        nowMs + goalDiscoverySearchCursorTtlMs + 60_000,
      );
      expect(check4.candidates).toEqual([
        expect.objectContaining({
          postId: lateGoal.id,
          source: "search",
          classification: "classic",
        }),
      ]);
    } finally {
      info.mockRestore();
    }
  });
});
