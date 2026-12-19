import { describe, expect, it, vi } from "vitest";
import { subscriberGoalPostKind } from "../../shared/postKind";
import { saveCanonicalGoalPointer } from "../data/highlightManagement";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import {
  findValidSubscriberGoals,
  onboardingAuthorSearchLimit,
  onboardingAuthorSearchMaxPages,
} from "./goalDiscovery";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import { deferOnUnknownGoalIdentity } from "./legacyGoalIdentity";
import { reconcileOnboardingForLifecycle } from "./onboardingLifecycle";

describe("goalDiscovery pagination and lag hardening (#512)", () => {
  it("paginates searchPosts past 100 app posts and finds a classic goal on page 2", async () => {
    const world = createFaultWorld();
    const reddit = world.reddit as unknown as RedditClient;
    const redis = world.redis as unknown as RedisClient;
    const baseTime = 1_750_000_000_000;

    // Older classic goal at index 120 (on page 2 of author search).
    const olderGoal = world.redditImpl.addPost({
      id: "t3_goal_page2",
      createdAt: new Date(baseTime),
      postData: {
        postKind: subscriberGoalPostKind,
        postHeight: "regular",
        goal: 500,
      },
    });
    // 120 newer non-goal posts authored by the app account.
    for (let i = 1; i <= 120; i += 1) {
      world.redditImpl.addPost({
        id: `t3_other_${i}`,
        createdAt: new Date(baseTime + i * 1_000),
        postData: {},
      });
    }

    const result = await findValidSubscriberGoals(
      reddit,
      redis,
      baseTime + 200_000,
    );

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

  it("fails closed when author search hits the page cap without finding a goal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const reddit = world.reddit as unknown as RedditClient;
      const redis = world.redis as unknown as RedisClient;
      const baseTime = Date.now() - 2_000_000;
      const nowMs = Date.now();
      const totalNonGoalPosts =
        onboardingAuthorSearchLimit * onboardingAuthorSearchMaxPages + 25;

      for (let i = 1; i <= totalNonGoalPosts; i += 1) {
        world.redditImpl.addPost({
          id: `t3_many_${i}`,
          createdAt: new Date(baseTime + i * 1_000),
          postData: {},
        });
      }

      const discovery = await findValidSubscriberGoals(reddit, redis, nowMs);
      expect(discovery.candidates).toEqual([]);
      expect(discovery.discoveryIncomplete).toBe(true);
      expect(discovery.searchInspected).toBe(
        onboardingAuthorSearchLimit * onboardingAuthorSearchMaxPages,
      );
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /goal_discovery_search_truncated.*"reason":"page_limit"/,
        ),
      );

      // Highlight reconciliation surfaces discoveryIncomplete, and both
      // deferOnUnknownGoalIdentity and lifecycle reconciliation refuse to
      // treat the truncated scan as confirmed absence.
      const ensurance = await ensureExistingSubscriberGoalHighlighted({
        reddit,
        redis,
        nowMs,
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
        nowMs,
      });
      expect(lifecycle).toEqual({
        status: "unchanged",
        reason: "goal_discovery_incomplete",
      });
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("reports complete absence (discoveryIncomplete=false) when fewer than 100 posts exist", async () => {
    const world = createFaultWorld();
    const reddit = world.reddit as unknown as RedditClient;
    const redis = world.redis as unknown as RedisClient;
    const baseTime = 1_750_000_000_000;

    for (let i = 1; i <= 5; i += 1) {
      world.redditImpl.addPost({
        id: `t3_small_${i}`,
        createdAt: new Date(baseTime + i * 1_000),
        postData: {},
      });
    }

    const discovery = await findValidSubscriberGoals(
      reddit,
      redis,
      baseTime + 10_000,
    );
    expect(discovery.candidates).toEqual([]);
    expect(discovery.discoveryIncomplete).toBe(false);

    const defer = vi.fn(async () => false);
    const ensurance = await ensureExistingSubscriberGoalHighlighted({
      reddit,
      redis,
      nowMs: baseTime + 10_000,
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
    const baseTime = 1_750_000_000_000;

    const freshGoal = world.redditImpl.addPost({
      id: "t3_recent_goal",
      createdAt: new Date(baseTime),
      postData: {
        postKind: subscriberGoalPostKind,
        postHeight: "regular",
        goal: 1000,
      },
    });
    // Simulate Reddit search indexing lag: searchPosts returns nothing while
    // getNewPosts already includes the freshly submitted post.
    vi.spyOn(world.redditImpl, "searchPosts").mockReturnValue({
      all: async () => [],
    });

    const discovery = await findValidSubscriberGoals(
      reddit,
      redis,
      baseTime + 5_000,
    );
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
    const baseTime = 1_750_000_000_000;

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

    const discovery = await findValidSubscriberGoals(
      reddit,
      redis,
      baseTime + 5_000,
    );
    expect(discovery.discoveryIncomplete).toBe(false);
    expect(discovery.candidates).toEqual([
      expect.objectContaining({
        postId: canonicalGoal.id,
        source: "registered",
        classification: "classic",
      }),
    ]);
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
});
