import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  reddit: {
    getPostById: vi.fn(),
    getSubredditInfoById: vi.fn(),
    getNewPosts: vi.fn(),
    getAppUser: vi.fn(),
    crosspost: vi.fn(),
  },
  redis: undefined as RedisClient | undefined,
}));

vi.mock("@devvit/web/server", () => ({
  reddit: hoisted.reddit,
  get redis() {
    return hoisted.redis;
  },
  context: {},
}));

import { processPendingCrossposts } from "./pending";
import {
  crosspostListKey,
  getPendingCrosspost,
  upsertPendingCrosspost,
  type PendingCrosspost,
} from "../data/crosspostData";
import { emptySummary } from "./summary";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";

const hub = "SubGoal";
const nowMs = Date.now();

function pendingItem(): PendingCrosspost {
  return {
    revisionId: "rev_1",
    postId: "t3_source",
    goal: 2_000,
    firstSeenMs: nowMs - 1_000,
    nextAttemptMs: nowMs - 1,
    attemptCount: 0,
    lastError: null,
    status: "queued_for_crosspost",
    revisionDateMs: nowMs - 1_000,
  };
}

function run() {
  return {
    appSettings: { promoSubreddit: hub } as never,
    summary: emptySummary(),
    nowMs,
    retryWindowMs: 24 * 60 * 60 * 1000,
    retryBaseDelayMs: 60_000,
    retryMaxDelayMs: 60 * 60 * 1000,
    hourlyHistoryKey: "crosspost_test_hourly",
    hourlyCreatedCount: 0,
    sourcePostFreshnessWindowMs: 24 * 60 * 60 * 1000,
    revisionFreshnessWindowMs: 24 * 60 * 60 * 1000,
    maxCrosspostsPerRun: 5,
    maxCrosspostsPerHour: 5,
  };
}

const listing = (posts: unknown[]) => ({ get: vi.fn(async () => posts) });

describe("hub duplicate scan before a crosspost (R-W7-02)", () => {
  let redis: RedisClient;

  beforeEach(async () => {
    vi.clearAllMocks();
    redis = new FakeRedisImpl() as unknown as RedisClient;
    hoisted.redis = redis;
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_source",
      authorId: "t2_app",
      subredditId: "t5_source",
      subredditName: "Source",
      createdAt: new Date(nowMs - 60_000),
      nsfw: false,
    });
    hoisted.reddit.getSubredditInfoById.mockResolvedValue({ isNsfw: false });
    hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_app" });
    hoisted.reddit.crosspost.mockResolvedValue({ id: "t3_mirror" });
    hoisted.reddit.getNewPosts.mockReturnValue(listing([]));
    await upsertPendingCrosspost(redis, hub, pendingItem());
  });

  it("submits once when a complete scan finds no existing crosspost (positive control)", async () => {
    await processPendingCrossposts([pendingItem()], run());

    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(hoisted.reddit.crosspost).toHaveBeenCalledOnce();
    expect(await redis.hGet(crosspostListKey, "t3_source")).toBe("t3_mirror");
  });

  it("keeps the item pending and submits nothing when the scan fails", async () => {
    hoisted.reddit.getNewPosts.mockReturnValue({
      get: vi.fn(async () => {
        throw new Error("14 UNAVAILABLE: upstream connect error");
      }),
    });
    const current = run();

    await processPendingCrossposts([pendingItem()], current);

    expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
    expect(await redis.hGet(crosspostListKey, "t3_source")).toBeUndefined();
    const kept = await getPendingCrosspost(redis, hub, "rev_1");
    expect(kept?.lastError ?? "").toContain("existing_target_detection_failed");
    expect(kept!.nextAttemptMs).toBeGreaterThan(nowMs);
    expect(current.summary.crosspostsFailed).toBe(1);

    // Replay after the fault clears: exactly one crosspost.
    hoisted.reddit.getNewPosts.mockReturnValue(listing([]));
    await processPendingCrossposts([kept!], run());
    expect(hoisted.reddit.crosspost).toHaveBeenCalledOnce();
  });

  it("adopts a matching hub post from a complete scan without submitting", async () => {
    hoisted.reddit.getNewPosts.mockReturnValue(
      listing([
        {
          id: "t3_existing",
          url: "https://www.reddit.com/r/Source/comments/source/goal/",
          title: "",
          body: "",
        },
      ]),
    );

    await processPendingCrossposts([pendingItem()], run());

    expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
    expect(await redis.hGet(crosspostListKey, "t3_source")).toBe("t3_existing");
  });
});
