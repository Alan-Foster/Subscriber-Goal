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
  untrackSubscriberByUsername,
} from "./subscriberStats";
import {
  eraseFromRecentSubscribers,
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "./subGoalData";
import { postRecentSubscriberSuffix } from "./subGoalStorage";
import { eraseSubscriberOrdersById } from "./recentSubscriberErasure";
import { recentSubscriberOrderPostsByUserIdKey } from "./recentSubscriberOrderIndex";
import { subscriberTrackingGenerationKey } from "./subscriberTrackingKeys";
import {
  recentOrderPageReserveMs,
  recentPostStepReserveMs,
  subscriberErasureBudgetMs,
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

  const seedIndexedSubscriber = async (redis: FakeRedisImpl) => {
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_u: "t2_u:Alice:100:1000",
    });
    await redis.hSet(subscriberStatusByUserIdKey, { t2_u: "1" });
    await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
      t2_u: JSON.stringify(["t2_u:Alice:100"]),
    });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, { alice: "t2_u" });
  };

  // Fails the first delete of one key, whether it is sent directly or queued
  // in a transaction, as a request killed at that point would.
  const failFirstDeleteOf = (redis: FakeRedisImpl, failingKey: string) => {
    let failed = false;
    const failOnce = (key: string) => {
      if (key !== failingKey || failed) return;
      failed = true;
      throw new Error("request killed");
    };
    const hDel = redis.hDel.bind(redis);
    vi.spyOn(redis, "hDel").mockImplementation(async (key, fields) => {
      failOnce(key);
      return await hDel(key, fields);
    });
    const watch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      const tx = await watch(...keys);
      const txDel = tx.hDel;
      tx.hDel = async (key: string, fields: string[]) => {
        failOnce(key);
        await txDel(key, fields);
      };
      return tx;
    });
  };

  const indexKeys = [
    ["username index", subscriberStatsUsernameToUserIdKey],
    ["status", subscriberStatusByUserIdKey],
    ["legacy member list", subscriberStatsLegacyMembersByUserIdKey],
    ["by-ID record", subscriberStatsByUserIdKey],
  ] as const;

  const expectNoIndexes = async (redis: FakeRedisImpl) => {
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
  };

  it.each(indexKeys)(
    "removes every index on a user-ID retry when the %s delete fails",
    async (_label, failingKey) => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      failFirstDeleteOf(redis, failingKey);

      await expect(
        untrackSubscriberById(client(redis), "t2_u"),
      ).rejects.toThrow("request killed");
      await untrackSubscriberById(client(redis), "t2_u");

      await expectNoIndexes(redis);
    },
  );

  // The moderator form may have only a username, with Reddit's identity
  // lookup unavailable and no pending or recent-subscriber match.
  it.each(indexKeys)(
    "removes every index on a username-only retry when the %s delete fails",
    async (_label, failingKey) => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      failFirstDeleteOf(redis, failingKey);

      await expect(
        untrackSubscriberByUsername(client(redis), "Alice"),
      ).rejects.toThrow("request killed");
      const retry = await untrackSubscriberByUsername(client(redis), "Alice");

      // The retry still finds the user. (Partial only because this fake has
      // no completed index migration, so the retired-log check stays on.)
      expect(retry.userIds).toEqual(["t2_u"]);
      await expectNoIndexes(redis);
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

  const conflict = () => new Error("2 UNKNOWN: redis: transaction failed");

  it("does not retry an order-sweep page after a conflict past the cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    const deadline = Date.now() + 4_000;
    const scan = vi.spyOn(redis, "hScan").mockResolvedValue({
      cursor: 1,
      fieldValues: [],
    });
    const watch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      const tx = await watch(...keys);
      // The page's first attempt runs past the cutoff, then loses its WATCH.
      if (keys.includes(subscriberGoalsKey)) {
        tx.exec = async () => {
          vi.setSystemTime(deadline - recentOrderPageReserveMs + 1);
          throw conflict();
        };
      }
      return tx;
    });

    await expect(
      eraseSubscriberOrdersById(client(redis), "t2_u", [], deadline),
    ).rejects.toBeInstanceOf(SubscriberErasureTimeoutError);

    expect(scan).toHaveBeenCalledOnce();
  });

  it("does not retry a recent-subscriber post after a conflict past the cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      alice: JSON.stringify(["t3_a"]),
    });
    await redis.hSet(subscriberGoalsKey, {
      [`t3_a${postRecentSubscriberSuffix}`]: "Alice",
    });
    const deadline = Date.now() + 1_000;
    const watch = redis.watch.bind(redis);
    const watched = vi
      .spyOn(redis, "watch")
      .mockImplementation(async (...keys) => {
        const tx = await watch(...keys);
        tx.exec = async () => {
          vi.setSystemTime(deadline - recentPostStepReserveMs + 1);
          throw conflict();
        };
        return tx;
      });

    await expect(
      eraseFromRecentSubscribers(client(redis), "Alice", undefined, deadline),
    ).rejects.toBeInstanceOf(SubscriberErasureTimeoutError);

    expect(watched).toHaveBeenCalledOnce();
    expect(
      await redis.hGet(subscriberGoalsKey, `t3_a${postRecentSubscriberSuffix}`),
    ).toBe("Alice");
  });

  it("starts no index delete after a last recent-subscriber step ran past the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    // One username step only (from the caller), so that step is the last one
    // before the index deletes.
    await redis.hSet(subscriberStatusByUserIdKey, { t2_u: "1" });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, { alice: "t2_u" });
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      alice: JSON.stringify(["t3_a"]),
    });
    await redis.hSet(subscriberGoalsKey, {
      [`t3_a${postRecentSubscriberSuffix}`]: "Alice",
    });
    const deadline = Date.now() + subscriberErasureBudgetMs;
    // The post step starts inside its window and ends past the deadline.
    const watch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      const tx = await watch(...keys);
      // The per-post step watches the goals hash, the username index and the
      // order index (#382); no other step watches exactly those.
      if (
        keys.includes(recentSubscriberPostsByUsernameKey) &&
        keys.includes(recentSubscriberOrderPostsByUserIdKey) &&
        keys.length === 3
      ) {
        const exec = tx.exec.bind(tx);
        tx.exec = async () => {
          vi.setSystemTime(deadline + 1);
          return await exec();
        };
      }
      return tx;
    });

    await expect(
      untrackSubscriberById(client(redis), "t2_u", "Alice", deadline),
    ).rejects.toMatchObject({ phase: "subscriber_indexes" });

    expect(await redis.hGet(subscriberStatusByUserIdKey, "t2_u")).toBe("1");
    expect(await redis.hGet(subscriberStatsUsernameToUserIdKey, "alice")).toBe(
      "t2_u",
    );
  });

  it("does not retry the final index deletes after a conflict past the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_u: "t2_u:Alice:100:1000",
    });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, { alice: "t2_u" });
    const deadline = Date.now() + subscriberErasureBudgetMs;
    const indexWatchKey = subscriberTrackingGenerationKey("t2_u");
    let indexAttempts = 0;
    const watch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      const tx = await watch(...keys);
      // Only the final index transaction watches the generation key alone.
      if (keys.length === 1 && keys[0] === indexWatchKey) {
        indexAttempts += 1;
        tx.exec = async () => {
          vi.setSystemTime(deadline + 1);
          throw conflict();
        };
      }
      return tx;
    });

    await expect(
      untrackSubscriberById(client(redis), "t2_u", undefined, deadline),
    ).rejects.toMatchObject({ phase: "subscriber_indexes" });

    expect(indexAttempts).toBe(1);
    expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_u")).toBeDefined();
    expect(await redis.hGet(subscriberStatsUsernameToUserIdKey, "alice")).toBe(
      "t2_u",
    );
  });
});
