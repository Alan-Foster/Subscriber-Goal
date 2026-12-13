import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  applySubscriberTracking,
  cleanupSubscriberTracking,
  getSubscriberTrackingGeneration,
  persistAcceptedSubscriberTracking,
} from "./subscriberTracking";
import {
  eraseFromRecentSubscribers,
  recentSubscriberPostsByUsernameKey,
} from "./recentSubscribers";
import { subscriberTrackingGenerationKey } from "./subscriberTrackingKeys";
import {
  postRecentSubscriberOrderSuffix,
  postRecentSubscriberSuffix,
  subscriberGoalsKey,
} from "./subGoalStorage";
import {
  parseRecentSubscriberOrder,
  serializeRecentSubscriberOrder,
} from "./recentSubscriberOrder";
import { recentSubscriberOrderPostsByUserIdKey } from "./recentSubscriberOrderIndex";
import {
  processRecentSubscriberOrderBackfill,
  recentSubscriberOrderBackfillKey,
} from "./recentSubscriberOrderBackfill";
import {
  eraseSubscriberOrdersById,
  pruneRetiredRecentSubscriber,
} from "./recentSubscriberErasure";
import { SubscriberErasureTimeoutError } from "./subscriberErasureDeadline";

const client = (redis: FakeRedisImpl) => redis as unknown as RedisClient;
const conflict = () => new Error("2 UNKNOWN: redis: transaction failed");
const orderField = (postId: string) =>
  `${postId}${postRecentSubscriberOrderSuffix}`;
const displayField = (postId: string) =>
  `${postId}${postRecentSubscriberSuffix}`;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function subscribe(
  redis: FakeRedisImpl,
  userId: string,
  username: string,
  postId: string,
  timestamp: number,
) {
  const { operation } = await persistAcceptedSubscriberTracking(client(redis), {
    operationId: `op-${userId}-${postId}`,
    userId,
    postId,
    username,
    subscribers: 100,
    timestamp,
    shareUsername: true,
    erasureGeneration: await getSubscriberTrackingGeneration(
      client(redis),
      userId,
    ),
  });
  expect(await applySubscriberTracking(client(redis), operation)).toBe(
    "applied",
  );
  // As production does after applying, so the user can subscribe again.
  expect(await cleanupSubscriberTracking(client(redis), operation)).toBe(true);
}

/** Order entries and display names, as an older app version left them. */
async function seedOrders(
  redis: FakeRedisImpl,
  entries: { postId: string; userId: string; username: string }[],
) {
  for (const { postId, userId, username } of entries) {
    await redis.hSet(subscriberGoalsKey, {
      [displayField(postId)]: username,
      [orderField(postId)]: serializeRecentSubscriberOrder({
        timestamp: 1_000,
        operationId: `op-${postId}`,
        userId,
        erasureGeneration: "",
      }),
    });
  }
}

const indexed = async (redis: FakeRedisImpl, userId: string) => {
  const raw = await redis.hGet(recentSubscriberOrderPostsByUserIdKey, userId);
  return raw === undefined ? undefined : (JSON.parse(raw) as string[]);
};

const orderOwner = async (redis: FakeRedisImpl, postId: string) =>
  parseRecentSubscriberOrder(
    await redis.hGet(subscriberGoalsKey, orderField(postId)),
  )?.userId;

const completeBackfill = (redis: FakeRedisImpl) =>
  redis.hSet(recentSubscriberOrderBackfillKey, { status: "complete" });

/** A paged hScan: `count` fields per page, cursor is the next offset. */
function pageHScan(redis: FakeRedisImpl) {
  const all = redis.hScan.bind(redis);
  return vi
    .spyOn(redis, "hScan")
    .mockImplementation(async (key, cursor, pattern, count = 10) => {
      const { fieldValues } = await all(key, 0);
      const suffix = pattern?.replace(/^\*/, "") ?? "";
      const page = fieldValues
        .sort((a, b) => a.field.localeCompare(b.field))
        .slice(cursor, cursor + count);
      const next = cursor + count < fieldValues.length ? cursor + count : 0;
      return {
        cursor: next,
        fieldValues: page.filter(({ field }) => field.endsWith(suffix)),
      };
    });
}

describe("recent-subscriber order index on subscribe (#382)", () => {
  it("indexes the order entry by user ID and moves it to a newer subscriber", async () => {
    const redis = new FakeRedisImpl();

    await subscribe(redis, "t2_a", "Alice", "t3_p", 1_000);
    await subscribe(redis, "t2_a", "Alice", "t3_q", 1_000);
    expect(await indexed(redis, "t2_a")).toEqual(["t3_p", "t3_q"]);

    await subscribe(redis, "t2_b", "Bob", "t3_p", 2_000);
    expect(await indexed(redis, "t2_a")).toEqual(["t3_q"]);
    expect(await indexed(redis, "t2_b")).toEqual(["t3_p"]);
  });
});

describe("order erasure through the per-user index (#382)", () => {
  it("scrubs only the indexed posts and runs no scan once the backfill is complete", async () => {
    const redis = new FakeRedisImpl();
    await subscribe(redis, "t2_u", "Alice", "t3_a", 1_000);
    await subscribe(redis, "t2_u", "Alice", "t3_b", 1_000);
    await subscribe(redis, "t2_other", "Bob", "t3_c", 1_000);
    await completeBackfill(redis);
    const scan = vi.spyOn(redis, "hScan");
    const readAll = vi.spyOn(redis, "hGetAll");

    await eraseSubscriberOrdersById(client(redis), "t2_u");

    expect(scan).not.toHaveBeenCalled();
    expect(readAll).not.toHaveBeenCalled();
    expect(await orderOwner(redis, "t3_a")).toBe("");
    expect(await orderOwner(redis, "t3_b")).toBe("");
    expect(await redis.hGet(subscriberGoalsKey, displayField("t3_a"))).toBe("");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
    expect(
      await redis.hGet(recentSubscriberPostsByUsernameKey, "alice"),
    ).toBeUndefined();
    expect(await orderOwner(redis, "t3_c")).toBe("t2_other");
    expect(await redis.hGet(subscriberGoalsKey, displayField("t3_c"))).toBe(
      "Bob",
    );
  });

  it("still scans for unindexed entries until the backfill is complete", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_old", userId: "t2_u", username: "Alice" },
    ]);
    await subscribe(redis, "t2_u", "Alice", "t3_new", 2_000);
    const scan = vi.spyOn(redis, "hScan");

    await eraseSubscriberOrdersById(client(redis), "t2_u");

    expect(scan).toHaveBeenCalled();
    expect(await orderOwner(redis, "t3_old")).toBe("");
    expect(await orderOwner(redis, "t3_new")).toBe("");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });

  it("drops index entries whose order now names someone else", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_x", userId: "t2_other", username: "Bob" },
    ]);
    await redis.hSet(recentSubscriberOrderPostsByUserIdKey, {
      t2_u: JSON.stringify(["t3_x", "t3_gone"]),
    });
    await completeBackfill(redis);

    await eraseSubscriberOrdersById(client(redis), "t2_u");

    expect(await orderOwner(redis, "t3_x")).toBe("t2_other");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });

  it("stops at its deadline with the rest indexed and finishes on the next submission", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    const posts = Array.from({ length: 60 }, (_, i) => `t3_p${i}`);
    await seedOrders(
      redis,
      posts.map((postId) => ({ postId, userId: "t2_u", username: "Alice" })),
    );
    await redis.hSet(recentSubscriberOrderPostsByUserIdKey, {
      t2_u: JSON.stringify(posts),
    });
    await completeBackfill(redis);
    const watch = redis.watch.bind(redis);
    const slowWatch = vi
      .spyOn(redis, "watch")
      .mockImplementation(async (...keys) => {
        vi.setSystemTime(Date.now() + 1_000);
        return await watch(...keys);
      });

    await expect(
      eraseSubscriberOrdersById(client(redis), "t2_u", [], Date.now() + 2_500),
    ).rejects.toBeInstanceOf(SubscriberErasureTimeoutError);
    const left = (await indexed(redis, "t2_u")) ?? [];
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(posts.length);
    for (const postId of left)
      expect(await orderOwner(redis, postId)).toBe("t2_u");

    slowWatch.mockRestore();
    await eraseSubscriberOrdersById(client(redis), "t2_u");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
    for (const postId of posts)
      expect(await orderOwner(redis, postId)).toBe("");
  });

  it("is a no-op when run twice", async () => {
    const redis = new FakeRedisImpl();
    await subscribe(redis, "t2_u", "Alice", "t3_a", 1_000);
    await completeBackfill(redis);

    await eraseSubscriberOrdersById(client(redis), "t2_u");
    const after = await redis.hGetAll(subscriberGoalsKey);
    await eraseSubscriberOrdersById(client(redis), "t2_u");

    expect(await redis.hGetAll(subscriberGoalsKey)).toEqual(after);
    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });

  it("keeps what it has not scrubbed when a batch fails, and a retry finishes", async () => {
    const redis = new FakeRedisImpl();
    const posts = Array.from({ length: 30 }, (_, i) => `t3_p${i}`);
    await seedOrders(
      redis,
      posts.map((postId) => ({ postId, userId: "t2_u", username: "Alice" })),
    );
    await redis.hSet(recentSubscriberOrderPostsByUserIdKey, {
      t2_u: JSON.stringify(posts),
    });
    await completeBackfill(redis);
    const watch = redis.watch.bind(redis);
    let watches = 0;
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      watches += 1;
      // The fence is the first watch, the first batch the second.
      if (watches === 3) throw new Error("request killed");
      return await watch(...keys);
    });

    await expect(
      eraseSubscriberOrdersById(client(redis), "t2_u"),
    ).rejects.toThrow("request killed");
    expect(await indexed(redis, "t2_u")).toEqual(posts.slice(25));

    await eraseSubscriberOrdersById(client(redis), "t2_u");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
    for (const postId of posts)
      expect(await orderOwner(redis, postId)).toBe("");
  });

  it("re-reads the index after a conflict with an overlapping write", async () => {
    const redis = new FakeRedisImpl();
    await subscribe(redis, "t2_u", "Alice", "t3_a", 1_000);
    await completeBackfill(redis);
    const watch = redis.watch.bind(redis);
    let failed = false;
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      const tx = await watch(...keys);
      if (!keys.includes(recentSubscriberOrderPostsByUserIdKey) || failed)
        return tx;
      failed = true;
      return {
        ...tx,
        exec: async () => {
          // An overlapping backfill page indexed one more entry.
          await seedOrders(redis, [
            { postId: "t3_b", userId: "t2_u", username: "Alice" },
          ]);
          await redis.hSet(recentSubscriberOrderPostsByUserIdKey, {
            t2_u: JSON.stringify(["t3_a", "t3_b"]),
          });
          throw conflict();
        },
      };
    });

    await eraseSubscriberOrdersById(client(redis), "t2_u");

    expect(await orderOwner(redis, "t3_a")).toBe("");
    expect(await orderOwner(redis, "t3_b")).toBe("");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });
});

describe("order index edge cases from self-review (#382)", () => {
  it("removes scrubbed posts from the user's order index on a username-only erasure", async () => {
    const redis = new FakeRedisImpl();
    await subscribe(redis, "t2_u", "Alice", "t3_a", 1_000);
    await subscribe(redis, "t2_u", "Alice", "t3_b", 1_000);
    await subscribe(redis, "t2_other", "Bob", "t3_c", 1_000);

    // An earlier erasure moved the user to a new generation, so their
    // entries are stale. The cleanup gets no user ID, as when the erase-data
    // route can resolve only a username.
    await redis.set(subscriberTrackingGenerationKey("t2_u"), "fenced");
    await eraseFromRecentSubscribers(client(redis), "Alice");

    expect(await orderOwner(redis, "t3_a")).toBe("");
    expect(await orderOwner(redis, "t3_b")).toBe("");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
    expect(await indexed(redis, "t2_other")).toEqual(["t3_c"]);
  });

  it("finishes when more than one batch of posts are new subscriptions it keeps", async () => {
    const redis = new FakeRedisImpl();
    // A resumed erasure keeps its generation; entries under it are kept.
    await redis.set(subscriberTrackingGenerationKey("t2_u"), "g1");
    await redis.set("subscriber_recent_order_erasure_cursor_v1:g1", "5");
    const posts = Array.from({ length: 30 }, (_, i) => `t3_p${i}`);
    for (const postId of posts)
      await redis.hSet(subscriberGoalsKey, {
        [orderField(postId)]: serializeRecentSubscriberOrder({
          timestamp: 1_000,
          operationId: `op-${postId}`,
          userId: "t2_u",
          erasureGeneration: "g1",
        }),
      });
    await redis.hSet(recentSubscriberOrderPostsByUserIdKey, {
      t2_u: JSON.stringify(posts),
    });
    await completeBackfill(redis);

    await eraseSubscriberOrdersById(client(redis), "t2_u");

    expect([...((await indexed(redis, "t2_u")) ?? [])].sort()).toEqual(
      [...posts].sort(),
    );
  });

  it("does not fail a finished scan for want of time when the user has no indexed posts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const redis = new FakeRedisImpl();
    vi.spyOn(redis, "hScan").mockImplementation(async () => {
      // The last page ends with less than a page reserve left.
      vi.setSystemTime(Date.now() + 3_500);
      return { cursor: 0, fieldValues: [] };
    });

    await expect(
      eraseSubscriberOrdersById(client(redis), "t2_u", [], Date.now() + 4_000),
    ).resolves.toBeUndefined();
  });
});

describe("order index review findings (#382)", () => {
  it("scrubs an entry the backfill indexes and completes on between the erasure's reads", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_late", userId: "t2_u", username: "Alice" },
    ]);
    const hGet = redis.hGet.bind(redis);
    let raced = false;
    vi.spyOn(redis, "hGet").mockImplementation(async (key, field) => {
      const value = await hGet(key, field);
      if (
        !raced &&
        key === recentSubscriberOrderPostsByUserIdKey &&
        field === "t2_u"
      ) {
        raced = true;
        // The backfill's last page lands right after the index read.
        await redis.hSet(recentSubscriberOrderPostsByUserIdKey, {
          t2_u: JSON.stringify(["t3_late"]),
        });
        await completeBackfill(redis);
      }
      return value;
    });

    await eraseSubscriberOrdersById(client(redis), "t2_u");

    expect(raced).toBe(true);
    expect(await orderOwner(redis, "t3_late")).toBe("");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });

  it("drops a retired post from its owner's order index", async () => {
    const redis = new FakeRedisImpl();
    await subscribe(redis, "t2_u", "Alice", "t3_old", 1_000);
    await subscribe(redis, "t2_u", "Alice", "t3_live", 1_000);

    await pruneRetiredRecentSubscriber(client(redis), "t3_old");

    expect(await indexed(redis, "t2_u")).toEqual(["t3_live"]);
    expect(await redis.hGet(recentSubscriberPostsByUsernameKey, "alice")).toBe(
      JSON.stringify(["t3_live"]),
    );
  });

  it("drops a retired post from the order index when the username was not shared", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_old", userId: "t2_u", username: "" },
    ]);
    await redis.hSet(recentSubscriberOrderPostsByUserIdKey, {
      t2_u: JSON.stringify(["t3_old"]),
    });

    await pruneRetiredRecentSubscriber(client(redis), "t3_old");
    await pruneRetiredRecentSubscriber(client(redis), "t3_old");

    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });
});

describe("recent-subscriber order backfill (#382)", () => {
  const always = () => true;

  it("indexes entries written before the index, across two passes, then reports complete", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_a", userId: "t2_u", username: "Alice" },
      { postId: "t3_b", userId: "t2_u", username: "Alice" },
      { postId: "t3_c", userId: "t2_v", username: "Vee" },
      { postId: "t3_d", userId: "", username: "" },
    ]);

    const first = await processRecentSubscriberOrderBackfill(
      client(redis),
      always,
    );

    expect(first).toEqual({
      pages: 2,
      indexed: 2,
      pass: 2,
      status: "complete",
    });
    expect(await indexed(redis, "t2_u")).toEqual(["t3_a", "t3_b"]);
    expect(await indexed(redis, "t2_v")).toEqual(["t3_c"]);
    expect(await redis.hLen(recentSubscriberOrderPostsByUserIdKey)).toBe(2);
    const scan = vi.spyOn(redis, "hScan");
    expect(
      await processRecentSubscriberOrderBackfill(client(redis), always),
    ).toEqual({ skipped: "complete" });
    expect(scan).not.toHaveBeenCalled();
  });

  it("finds an entry written behind the first pass's cursor on the second pass", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_b", userId: "t2_u", username: "Alice" },
    ]);
    const scan = pageHScan(redis);
    scan.mockImplementationOnce(async () => {
      // An older app version writes behind the cursor during pass 1.
      await seedOrders(redis, [
        { postId: "t3_a", userId: "t2_late", username: "Late" },
      ]);
      return { cursor: 0, fieldValues: [] };
    });

    await processRecentSubscriberOrderBackfill(client(redis), always);

    expect(await indexed(redis, "t2_late")).toEqual(["t3_a"]);
    expect(await indexed(redis, "t2_u")).toEqual(["t3_b"]);
  });

  it("saves its cursor, stops when time runs out, and resumes after a failed page", async () => {
    const redis = new FakeRedisImpl();
    const posts = Array.from({ length: 6 }, (_, i) => `t3_p${i}`);
    await seedOrders(
      redis,
      posts.map((postId, i) => ({
        postId,
        userId: `t2_u${i}`,
        username: `user${i}`,
      })),
    );
    const scan = pageHScan(redis);
    const paged = scan.getMockImplementation()!;
    // 12 fields at 500 per page fit in one page; use 4 per page instead.
    scan.mockImplementation(async (key, cursor, pattern) =>
      paged(key, cursor, pattern, 4),
    );
    let pages = 0;
    const onePage = () => pages++ < 1;

    await processRecentSubscriberOrderBackfill(client(redis), onePage);
    expect(await redis.hGet(recentSubscriberOrderBackfillKey, "cursor")).toBe(
      "4",
    );

    scan.mockRejectedValueOnce(new Error("scan failed"));
    await expect(
      processRecentSubscriberOrderBackfill(client(redis), always),
    ).rejects.toThrow("scan failed");
    expect(await redis.hGet(recentSubscriberOrderBackfillKey, "cursor")).toBe(
      "4",
    );

    await processRecentSubscriberOrderBackfill(client(redis), always);
    await processRecentSubscriberOrderBackfill(client(redis), always);
    expect(await redis.hGet(recentSubscriberOrderBackfillKey, "status")).toBe(
      "complete",
    );
    for (const [i, postId] of posts.entries())
      expect(await indexed(redis, `t2_u${i}`)).toEqual([postId]);
  });

  it("gives two overlapping runs one index with no duplicates", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_a", userId: "t2_u", username: "Alice" },
      { postId: "t3_b", userId: "t2_u", username: "Alice" },
    ]);

    await Promise.all([
      processRecentSubscriberOrderBackfill(client(redis), always),
      processRecentSubscriberOrderBackfill(client(redis), always),
    ]);

    expect(await indexed(redis, "t2_u")).toEqual(["t3_a", "t3_b"]);
    expect(await redis.hGet(recentSubscriberOrderBackfillKey, "status")).toBe(
      "complete",
    );
  });

  it("does not index a user an erasure scrubbed while the page ran", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_a", userId: "t2_u", username: "Alice" },
    ]);
    const watch = redis.watch.bind(redis);
    let raced = false;
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      const tx = await watch(...keys);
      if (raced) return tx;
      raced = true;
      return {
        ...tx,
        exec: async () => {
          await eraseSubscriberOrdersById(client(redis), "t2_u");
          throw conflict();
        },
      };
    });

    await processRecentSubscriberOrderBackfill(client(redis), always);

    expect(await orderOwner(redis, "t3_a")).toBe("");
    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });

  it("throws after three conflicts and keeps its saved state", async () => {
    const redis = new FakeRedisImpl();
    await seedOrders(redis, [
      { postId: "t3_a", userId: "t2_u", username: "Alice" },
    ]);
    await redis.hSet(recentSubscriberOrderBackfillKey, {
      cursor: "0",
      pass: "2",
    });
    const watch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => ({
      ...(await watch(...keys)),
      exec: async () => {
        throw conflict();
      },
    }));

    await expect(
      processRecentSubscriberOrderBackfill(client(redis), always),
    ).rejects.toThrow("recent_subscriber_order_backfill_conflict");
    expect(await redis.hGetAll(recentSubscriberOrderBackfillKey)).toEqual({
      cursor: "0",
      pass: "2",
    });
    expect(await indexed(redis, "t2_u")).toBeUndefined();
  });
});
