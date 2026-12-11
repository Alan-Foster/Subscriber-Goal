import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  getSubscriberTrackingGeneration,
  persistAcceptedSubscriberTracking,
  subscriberTrackingUsernameToUserIdKey,
} from "./subscriberTracking";
import {
  subscriberStatsByUserIdKey,
  subscriberStatsLegacyMembersByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  subscriberStatusByUserIdKey,
  untrackSubscriberById,
} from "./subscriberStats";
import {
  eraseFromRecentSubscribers,
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "./subGoalData";
import { postRecentSubscriberSuffix } from "./subGoalStorage";
import { eraseSubscriberOrdersById } from "./recentSubscriberErasure";
import {
  recentOrderPageReserveMs,
  SubscriberErasureTimeoutError,
} from "./subscriberErasureDeadline";

const client = (redis: FakeRedisImpl) => redis as unknown as RedisClient;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// #382 item 3: an erasure interrupted partway must leave what the retry needs.
describe("subscriber erasure interrupted partway (#382)", () => {
  it("clears a pending username's ownership when the request dies right after the fence", async () => {
    const redis = new FakeRedisImpl();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-pending",
      userId: "t2_u",
      postId: "t3_post",
      username: "Alice",
      subscribers: 101,
      timestamp: 1_000,
      shareUsername: true,
      erasureGeneration: generation,
    });
    expect(
      await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
    ).toBeDefined();
    // The fence is the first watch; the request dies at the next one.
    const watch = redis.watch.bind(redis);
    let watches = 0;
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      watches += 1;
      if (watches === 2) throw new Error("request killed");
      return await watch(...keys);
    });

    // No username from the caller, as after a failed username resolution.
    await expect(untrackSubscriberById(client(redis), "t2_u")).rejects.toThrow(
      "request killed",
    );
    await untrackSubscriberById(client(redis), "t2_u");

    expect(
      await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
    ).toBeUndefined();
  });

  it.each([
    ["username index", subscriberStatsUsernameToUserIdKey],
    ["status", subscriberStatusByUserIdKey],
    ["legacy member list", subscriberStatsLegacyMembersByUserIdKey],
    ["by-ID record", subscriberStatsByUserIdKey],
  ])(
    "removes every index on retry when the %s delete fails",
    async (_label, failingKey) => {
      const redis = new FakeRedisImpl();
      await redis.hSet(subscriberStatsByUserIdKey, {
        t2_u: "t2_u:Alice:100:1000",
      });
      await redis.hSet(subscriberStatusByUserIdKey, { t2_u: "1" });
      await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
        t2_u: JSON.stringify(["t2_u:Alice:100"]),
      });
      await redis.hSet(subscriberStatsUsernameToUserIdKey, { alice: "t2_u" });
      const hDel = redis.hDel.bind(redis);
      // Fail only the first delete of the chosen key.
      let failed = false;
      vi.spyOn(redis, "hDel").mockImplementation(async (key, fields) => {
        if (key === failingKey && !failed) {
          failed = true;
          throw new Error("request killed");
        }
        return await hDel(key, fields);
      });

      await expect(
        untrackSubscriberById(client(redis), "t2_u"),
      ).rejects.toThrow("request killed");
      await untrackSubscriberById(client(redis), "t2_u");

      for (const key of [
        subscriberStatsByUserIdKey,
        subscriberStatusByUserIdKey,
        subscriberStatsLegacyMembersByUserIdKey,
      ]) {
        expect(await redis.hGet(key, "t2_u")).toBeUndefined();
      }
      expect(
        await redis.hGet(subscriberStatsUsernameToUserIdKey, "alice"),
      ).toBeUndefined();
    },
  );
});

// #382 item 4: each step starts only while its reserve is left.
describe("subscriber erasure budget (#382)", () => {
  it("starts no order-sweep page once a whole page no longer fits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    const pageMs = 1_200;
    const scan = vi.spyOn(redis, "hScan").mockImplementation(async () => {
      vi.setSystemTime(Date.now() + pageMs);
      return { cursor: 1, fieldValues: [] };
    });
    const deadline = Date.now() + 4_000;

    await expect(
      eraseSubscriberOrdersById(client(redis), "t2_u", [], deadline),
    ).rejects.toBeInstanceOf(SubscriberErasureTimeoutError);

    // Pages start at 0, 1.2 s and 2.4 s; at 3.6 s less than a page is left.
    expect(scan).toHaveBeenCalledTimes(3);
    expect(deadline - Date.now()).toBeGreaterThanOrEqual(0);
    expect(deadline - Date.now()).toBeLessThanOrEqual(recentOrderPageReserveMs);
  });

  it("stops the per-post recent cleanup at its deadline and keeps the rest indexed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    const posts = ["t3_a", "t3_b", "t3_c"];
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      alice: JSON.stringify(posts),
    });
    await redis.hSet(
      subscriberGoalsKey,
      Object.fromEntries(
        posts.map((post) => [`${post}${postRecentSubscriberSuffix}`, "Alice"]),
      ),
    );
    const watch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      vi.setSystemTime(Date.now() + 600);
      return await watch(...keys);
    });

    await expect(
      eraseFromRecentSubscribers(
        client(redis),
        "Alice",
        undefined,
        Date.now() + 1_000,
      ),
    ).rejects.toBeInstanceOf(SubscriberErasureTimeoutError);

    expect(
      await redis.hGet(subscriberGoalsKey, `t3_c${postRecentSubscriberSuffix}`),
    ).toBe("Alice");
    expect(
      JSON.parse(
        (await redis.hGet(recentSubscriberPostsByUsernameKey, "alice")) ?? "[]",
      ),
    ).toEqual(["t3_c"]);
  });
});
