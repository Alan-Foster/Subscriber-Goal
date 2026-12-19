import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { RedisClient } from "../types";
import {
  applySubscriberTracking,
  cleanupSubscriberTracking,
  getPendingSubscriberTracking,
  getSubscriberTrackingGeneration,
  persistAcceptedSubscriberTracking,
  subscriberTrackingPendingByOperationKey,
  subscriberTrackingPendingByUserKey,
  subscriberTrackingQueueKey,
  subscriberTrackingUsernameToUserIdKey,
  invalidateSubscriberTracking,
} from "./subscriberTracking";
import {
  processSubscriberTrackingRepairs,
  subscriberTrackingReadExhaustedRecheckMs,
  subscriberTrackingReadFailuresKey,
  subscriberTrackingRepairMaxAttempts,
} from "./subscriberTrackingRepair";
import {
  subscriberStatsByUserIdKey,
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  untrackSubscriberById,
  untrackSubscriberByUsername,
} from "./subscriberStats";
import {
  eraseFromRecentSubscribers,
  postRecentSubscriberOrderSuffix,
  subscriberGoalsKey,
  recentSubscriberPostsByUsernameKey,
} from "./subGoalData";
import { parseRecentSubscriberOrder } from "./recentSubscriberOrder";
import { pruneRetiredRecentSubscriber } from "./recentSubscriberErasure";
import { subscriberTrackingGenerationKey } from "./subscriberTrackingKeys";

type Entry = { member: string; score: number };

class MemoryRedis {
  strings = new Map<string, string>();
  expirations = new Map<string, number>();
  hashes = new Map<string, Map<string, string>>();
  sorted = new Map<string, Map<string, number>>();
  versions = new Map<string, number>();
  beforeExec: (() => Promise<void>) | undefined;
  pendingReadFailures = new Set<string>();
  readFailureStateReadFailures = new Set<string>();
  readFailureStateWriteFailures = new Set<string>();
  zScoreFailures = new Set<string>();
  txHSetFailures = new Set<string>();
  txZAddFailures = new Set<string>();
  openTransactions = 0;
  execFailures = 0;

  private changed(key: string): void {
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
  }

  async get(key: string): Promise<string | undefined> {
    if ((this.expirations.get(key) ?? Infinity) <= Date.now()) {
      await this.del(key);
    }
    return this.strings.get(key);
  }
  async set(
    key: string,
    value: string,
    options?: { expiration: Date },
  ): Promise<void> {
    this.strings.set(key, value);
    if (options) this.expirations.set(key, options.expiration.getTime());
    else this.expirations.delete(key);
    this.changed(key);
  }
  async del(key: string): Promise<void> {
    this.strings.delete(key);
    this.expirations.delete(key);
    this.changed(key);
  }
  async expire(key: string, seconds: number): Promise<void> {
    this.expirations.set(key, Date.now() + seconds * 1_000);
  }
  // Erasure checks whether the retired subscriber log is gone (#387).
  async exists(...keys: string[]): Promise<number> {
    return keys.filter(
      (key) =>
        this.strings.has(key) ||
        (this.hashes.get(key)?.size ?? 0) > 0 ||
        (this.sorted.get(key)?.size ?? 0) > 0,
    ).length;
  }
  async hMGet(key: string, fields: string[]): Promise<(string | null)[]> {
    return fields.map((field) => this.hashes.get(key)?.get(field) ?? null);
  }
  async hGet(key: string, field: string): Promise<string | undefined> {
    if (
      key === subscriberTrackingPendingByOperationKey &&
      this.pendingReadFailures.delete(field)
    ) {
      throw new Error("transient read failure");
    }
    if (
      key === subscriberTrackingReadFailuresKey &&
      this.readFailureStateReadFailures.delete(field)
    ) {
      throw new Error("read failure counter unavailable");
    }
    return this.hashes.get(key)?.get(field);
  }
  async hSet(key: string, values: Record<string, string>): Promise<void> {
    if (key === subscriberTrackingReadFailuresKey) {
      for (const field of Object.keys(values)) {
        if (this.readFailureStateWriteFailures.delete(field)) {
          throw new Error("read failure counter write failed");
        }
      }
    }
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(values)) hash.set(field, value);
    this.hashes.set(key, hash);
    this.changed(key);
  }
  async hDel(key: string, fields: string[]): Promise<void> {
    for (const field of fields) this.hashes.get(key)?.delete(field);
    this.changed(key);
  }
  async hScan(
    key: string,
    _cursor = 0,
    _pattern?: string,
    _count?: number,
  ): Promise<{
    cursor: number;
    fieldValues: { field: string; value: string }[];
  }> {
    return {
      cursor: 0,
      fieldValues: [...(this.hashes.get(key) ?? [])].map(([field, value]) => ({
        field,
        value,
      })),
    };
  }
  async zAdd(key: string, ...entries: Entry[]): Promise<void> {
    const sorted = this.sorted.get(key) ?? new Map<string, number>();
    for (const entry of entries) sorted.set(entry.member, entry.score);
    this.sorted.set(key, sorted);
    this.changed(key);
  }
  async zScore(key: string, member: string): Promise<number | undefined> {
    if (
      key === subscriberTrackingQueueKey &&
      this.zScoreFailures.delete(member)
    ) {
      throw new Error("zScore failed");
    }
    return this.sorted.get(key)?.get(member);
  }
  async zRange(key: string, start: number, end: number): Promise<Entry[]> {
    const entries = [...(this.sorted.get(key) ?? new Map<string, number>())]
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
    return entries.slice(start, end < 0 ? undefined : end + 1);
  }
  async zRem(key: string, members: string[]): Promise<void> {
    for (const member of members) this.sorted.get(key)?.delete(member);
    this.changed(key);
  }
  async zScan(key: string): Promise<{ cursor: number; members: Entry[] }> {
    return { cursor: 0, members: await this.zRange(key, 0, -1) };
  }
  async watch(...keys: string[]): Promise<MemoryTransaction> {
    this.openTransactions += 1;
    return new MemoryTransaction(this, keys);
  }
}

class MemoryTransaction {
  private queued: (() => Promise<unknown>)[] = [];
  private inMulti = false;
  private closed = false;
  private readonly watchedVersions: Map<string, number>;
  constructor(
    private readonly redis: MemoryRedis,
    keys: string[],
  ) {
    this.watchedVersions = new Map(
      keys.map((key) => [key, redis.versions.get(key) ?? 0]),
    );
  }
  private close(): void {
    if (!this.closed) {
      this.closed = true;
      this.redis.openTransactions -= 1;
    }
  }
  async multi(): Promise<void> {
    this.inMulti = true;
  }
  async unwatch(): Promise<this> {
    this.close();
    return this;
  }
  private async command(action: () => Promise<unknown>): Promise<this> {
    if (this.inMulti) this.queued.push(action);
    else await action();
    return this;
  }
  async discard(): Promise<this> {
    this.queued = [];
    this.close();
    return this;
  }
  async set(
    key: string,
    value: string,
    options?: { expiration: Date },
  ): Promise<this> {
    return await this.command(() => this.redis.set(key, value, options));
  }
  async del(key: string): Promise<this> {
    return await this.command(() => this.redis.del(key));
  }
  async expire(key: string, seconds: number): Promise<this> {
    return await this.command(() => this.redis.expire(key, seconds));
  }
  async hSet(key: string, values: Record<string, string>): Promise<this> {
    if (key === subscriberTrackingReadFailuresKey) {
      for (const field of Object.keys(values)) {
        if (this.redis.txHSetFailures.delete(field)) {
          throw new Error("tx.hSet failed before exec");
        }
      }
    }
    return await this.command(() => this.redis.hSet(key, values));
  }
  async hDel(key: string, fields: string[]): Promise<this> {
    return await this.command(() => this.redis.hDel(key, fields));
  }
  async zAdd(key: string, ...entries: Entry[]): Promise<this> {
    if (key === subscriberTrackingQueueKey) {
      for (const entry of entries) {
        if (this.redis.txZAddFailures.delete(entry.member)) {
          throw new Error("tx.zAdd failed before exec");
        }
      }
    }
    return await this.command(() => this.redis.zAdd(key, ...entries));
  }
  async zRem(key: string, members: string[]): Promise<this> {
    return await this.command(() => this.redis.zRem(key, members));
  }
  async exec(): Promise<unknown[]> {
    const hook = this.redis.beforeExec;
    this.redis.beforeExec = undefined;
    if (hook) await hook();
    if (this.redis.execFailures > 0) {
      this.redis.execFailures -= 1;
      throw new Error("transaction unavailable");
    }
    if (
      [...this.watchedVersions].some(
        ([key, version]) => (this.redis.versions.get(key) ?? 0) !== version,
      )
    ) {
      // Devvit 0.15.7 throws on a WATCH conflict instead of returning [].
      throw new Error("2 UNKNOWN: redis: transaction failed");
    }
    const results: unknown[] = [];
    for (const action of this.queued) results.push(await action());
    this.close();
    return results;
  }
}

const client = (redis: MemoryRedis): RedisClient =>
  redis as unknown as RedisClient;

describe("durable subscriber tracking", () => {
  it("sweeps a community with 100 goal posts in one erasure request", async () => {
    const redis = new MemoryRedis();
    const orderFields = Array.from(
      { length: 100 },
      (_, index) => `t3_${index}${postRecentSubscriberOrderSuffix}`,
    );
    const fields = Object.fromEntries(
      orderFields.flatMap((field, index) => [
        ...Array.from({ length: 13 }, (_, other) => [
          `t3_${index}_field_${other}`,
          "0",
        ]),
        [
          field,
          JSON.stringify({
            timestamp: index,
            operationId: `op-${index}`,
            userId: "t2_u",
            erasureGeneration: "",
          }),
        ],
      ]),
    );
    await redis.hSet(subscriberGoalsKey, fields);
    const scan = redis.hScan.bind(redis);
    vi.spyOn(redis, "hScan").mockImplementation(
      async (key, cursor = 0, pattern, count = 10) => {
        const page = await scan(key);
        if (key !== subscriberGoalsKey) return page;
        expect(pattern).toBe(`*${postRecentSubscriberOrderSuffix}`);
        const end = cursor + count;
        return {
          cursor: end < page.fieldValues.length ? end : 0,
          fieldValues: page.fieldValues
            .slice(cursor, end)
            .filter(({ field }) =>
              field.endsWith(postRecentSubscriberOrderSuffix),
            ),
        };
      },
    );

    // A username, so this test sees only the order sweep (09A).
    await expect(
      untrackSubscriberById(client(redis), "t2_u", "Alice"),
    ).resolves.toMatchObject({ status: "complete" });
    const values = await redis.hMGet(subscriberGoalsKey, orderFields);
    expect(
      values.map(
        (value) => parseRecentSubscriberOrder(value ?? undefined)?.userId,
      ),
    ).toEqual(orderFields.map(() => ""));
  });

  it.each([false, true])(
    "erases an ordering record when shareUsername is %s",
    async (shareUsername) => {
      const redis = new MemoryRedis();
      const operation = (
        await persistAcceptedSubscriberTracking(client(redis), {
          operationId: "op-erased",
          userId: "t2_u",
          postId: "t3_post",
          username: "Alice",
          subscribers: 101,
          timestamp: 2_000,
          shareUsername,
          erasureGeneration: "",
        })
      ).operation;
      await applySubscriberTracking(client(redis), operation);
      await cleanupSubscriberTracking(client(redis), {
        ...operation,
        phase: "complete",
      });

      await expect(
        untrackSubscriberById(client(redis), "t2_u"),
      ).resolves.toMatchObject({ status: "complete" });

      const field = `t3_post${postRecentSubscriberOrderSuffix}`;
      const order = await redis.hGet(subscriberGoalsKey, field);
      expect(JSON.parse(order ?? "null")).toEqual({
        timestamp: 2_000,
        operationId: "op-erased",
        userId: "",
        erasureGeneration: "",
      });
      expect(
        [...redis.hashes.get(subscriberGoalsKey)!.values()].join(),
      ).not.toContain("t2_u");
      expect(
        await redis.hGet(recentSubscriberPostsByUsernameKey, "alice"),
      ).toBeUndefined();

      const stale = (
        await persistAcceptedSubscriberTracking(client(redis), {
          ...operation,
          operationId: "op-older",
          userId: "t2_other",
          username: "Bob",
          timestamp: 1_000,
          shareUsername: true,
        })
      ).operation;
      await applySubscriberTracking(client(redis), stale);
      expect(await redis.hGet(subscriberGoalsKey, field)).toBe(order);
    },
  );

  it("refreshes a live erasure fence and applies a pending join after it expires", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-24T12:00:00Z"));
      const redis = new MemoryRedis();
      const key = subscriberTrackingGenerationKey("t2_u");
      const generation = await invalidateSubscriberTracking(
        client(redis),
        "t2_u",
      );
      const initialExpiry = Date.now() + 24 * 60 * 60 * 1000;
      expect(redis.expirations.get(key)).toBe(initialExpiry);
      const operation = (
        await persistAcceptedSubscriberTracking(client(redis), {
          operationId: "op-fresh",
          userId: "t2_u",
          postId: "t3_post",
          username: "Alice",
          subscribers: 101,
          timestamp: Date.now(),
          shareUsername: true,
          erasureGeneration: generation,
        })
      ).operation;
      vi.setSystemTime(Date.now() + 60_000);
      redis.execFailures = 1;
      await processSubscriberTrackingRepairs(client(redis), {
        nowMs: Date.now(),
      });
      const expiry = initialExpiry + 60_000;
      expect(redis.expirations.get(key)).toBe(expiry);
      vi.setSystemTime(expiry + 1);
      expect(await redis.get(key)).toBeUndefined();
      await processSubscriberTrackingRepairs(client(redis), {
        nowMs: Date.now(),
      });
      expect(
        await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
      ).toBe("Alice");
      expect(
        await redis.hGet(
          subscriberTrackingPendingByOperationKey,
          operation.operationId,
        ),
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["stats index", "post order only"])(
    "erases a username recovered from %s and fences stale work",
    async (source) => {
      const redis = new MemoryRedis();
      const generation = await getSubscriberTrackingGeneration(
        client(redis),
        "t2_u",
      );
      const old = (
        await persistAcceptedSubscriberTracking(client(redis), {
          operationId: "op-old",
          userId: "t2_u",
          postId: "t3_post",
          username: "Alice",
          subscribers: 101,
          timestamp: 1000,
          shareUsername: true,
          erasureGeneration: generation,
        })
      ).operation;
      await applySubscriberTracking(client(redis), old);
      // The pending username lookup cannot help the moderator route.
      await redis.hDel(subscriberTrackingUsernameToUserIdKey, ["alice"]);
      if (source === "post order only") {
        await redis.hDel(subscriberStatsByUserIdKey, ["t2_u"]);
        await redis.hDel(subscriberStatsUsernameToUserIdKey, ["alice"]);
        await redis.zRem(subscriberStatsKey, ["t2_u:Alice:101"]);
      }
      const order = await redis.hGet(
        subscriberGoalsKey,
        `t3_post${postRecentSubscriberOrderSuffix}`,
      );
      await redis.hSet(subscriberGoalsKey, {
        t3_second_recent_subscriber: "ALICE",
        [`t3_second${postRecentSubscriberOrderSuffix}`]: order!,
        t3_legacy_recent_subscriber: "aLiCe",
        t3_other_recent_subscriber: "Bob",
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        alice: JSON.stringify([
          "t3_post",
          "t3_second",
          "t3_legacy",
          "t3_other",
        ]),
      });
      await expect(
        untrackSubscriberByUsername(client(redis), "aLiCe"),
      ).resolves.toEqual({
        status: "complete",
        userIds: ["t2_u"],
      });
      for (const postId of ["t3_post", "t3_second", "t3_legacy"]) {
        expect(
          await redis.hGet(subscriberGoalsKey, `${postId}_recent_subscriber`),
        ).toBe("");
      }
      expect(
        await redis.hGet(subscriberGoalsKey, "t3_other_recent_subscriber"),
      ).toBe("Bob");
      expect(
        await getSubscriberTrackingGeneration(client(redis), "t2_u"),
      ).not.toBe(generation);
      expect(
        await redis.hGet(subscriberStatsByUserIdKey, "t2_u"),
      ).toBeUndefined();
      expect(
        await getPendingSubscriberTracking(client(redis), "t2_u"),
      ).toBeUndefined();
      expect(await redis.zRange(subscriberTrackingQueueKey, 0, -1)).toEqual([]);
      await expect(applySubscriberTracking(client(redis), old)).resolves.toBe(
        "invalidated",
      );
      expect(
        await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
      ).toBe("");
    },
  );

  it("retains ID evidence when pending cleanup fails and retries safely", async () => {
    const redis = new MemoryRedis();
    await redis.hSet(subscriberStatsUsernameToUserIdKey, { alice: "t2_u" });
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_u: "t2_u:Alice:101:1000",
    });
    redis.execFailures = 1;
    await expect(
      untrackSubscriberByUsername(client(redis), "Alice"),
    ).rejects.toThrow("transaction unavailable");
    expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_u")).toBeDefined();
    await expect(
      untrackSubscriberByUsername(client(redis), "Alice"),
    ).resolves.toMatchObject({ status: "complete" });
    expect(
      await redis.hGet(subscriberStatsByUserIdKey, "t2_u"),
    ).toBeUndefined();
  });

  it("retries a partial display erasure using the remaining post ordering evidence", async () => {
    const redis = new MemoryRedis();
    const order = JSON.stringify({
      userId: "t2_u",
      timestamp: 1000,
      operationId: "old",
      erasureGeneration: "",
    });
    await redis.hSet(subscriberGoalsKey, {
      t3_first_recent_subscriber: "Alice",
      [`t3_first${postRecentSubscriberOrderSuffix}`]: order,
      t3_second_recent_subscriber: "Alice",
      [`t3_second${postRecentSubscriberOrderSuffix}`]: order,
    });
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      alice: JSON.stringify(["t3_first", "t3_second"]),
    });
    const originalScan = redis.hScan.bind(redis);
    let fail = true;
    vi.spyOn(redis, "hScan").mockImplementation(async (key, cursor = 0) => {
      const page = await originalScan(key);
      if (key !== subscriberGoalsKey) return page;
      if (cursor === 17 && fail) {
        fail = false;
        throw new Error("second page unavailable");
      }
      return cursor === 17
        ? {
            ...page,
            fieldValues: page.fieldValues.filter(({ field }) =>
              field.startsWith("t3_second"),
            ),
          }
        : {
            cursor: 17,
            fieldValues: page.fieldValues.filter(({ field }) =>
              field.startsWith("t3_first"),
            ),
          };
    });
    await expect(
      untrackSubscriberByUsername(client(redis), "Alice"),
    ).rejects.toThrow("second page unavailable");
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_first_recent_subscriber"),
    ).toBe("");
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_second_recent_subscriber"),
    ).toBe("Alice");
    await expect(
      untrackSubscriberByUsername(client(redis), "Alice"),
    ).resolves.toMatchObject({ status: "complete" });
    expect(await getSubscriberTrackingGeneration(client(redis), "t2_u")).toBe(
      generation,
    );
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_second_recent_subscriber"),
    ).toBe("");
    expect(
      await redis.hGet(recentSubscriberPostsByUsernameKey, "alice"),
    ).toBeUndefined();
  });

  it("preserves a fresh authorized join that conflicts with display erasure", async () => {
    const redis = new MemoryRedis();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    const old = (
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "old",
        userId: "t2_u",
        postId: "t3_post",
        username: "Alice",
        subscribers: 101,
        timestamp: 1000,
        shareUsername: true,
        erasureGeneration: generation,
      })
    ).operation;
    await applySubscriberTracking(client(redis), old);
    await invalidateSubscriberTracking(client(redis), "t2_u");
    await redis.hDel(subscriberStatsByUserIdKey, ["t2_u"]);
    const fresh = (
      await persistAcceptedSubscriberTracking(client(redis), {
        ...old,
        operationId: "fresh",
        timestamp: 2000,
        erasureGeneration: await getSubscriberTrackingGeneration(
          client(redis),
          "t2_u",
        ),
      })
    ).operation;
    redis.beforeExec = async () => {
      await applySubscriberTracking(client(redis), fresh);
    };
    await eraseFromRecentSubscribers(client(redis), "Alice", "t2_u");
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
    ).toBe("Alice");
    expect(
      parseRecentSubscriberOrder(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post${postRecentSubscriberOrderSuffix}`,
        ),
      )?.operationId,
    ).toBe("fresh");
    expect(await redis.hGet(recentSubscriberPostsByUsernameKey, "alice")).toBe(
      JSON.stringify(["t3_post"]),
    );
    await expect(applySubscriberTracking(client(redis), old)).resolves.toBe(
      "invalidated",
    );
  });

  it("retries a retired-post index prune after a WATCH conflict", async () => {
    const redis = new MemoryRedis();
    await redis.hSet(subscriberGoalsKey, { t3_old_recent_subscriber: "Alice" });
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      alice: JSON.stringify(["t3_old", "t3_keep"]),
    });
    redis.beforeExec = async () => {
      await redis.hSet(subscriberGoalsKey, { t3_new_recent_subscriber: "Bob" });
    };

    await expect(
      pruneRetiredRecentSubscriber(client(redis), "t3_old"),
    ).resolves.toBeUndefined();
    expect(await redis.hGet(recentSubscriberPostsByUsernameKey, "alice")).toBe(
      JSON.stringify(["t3_keep"]),
    );
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_new_recent_subscriber"),
    ).toBe("Bob");
  });

  it("retries display transaction conflicts and preserves another ID with the same name", async () => {
    const redis = new MemoryRedis();
    await redis.hSet(subscriberGoalsKey, {
      t3_post_recent_subscriber: "Alice",
      [`t3_post${postRecentSubscriberOrderSuffix}`]: JSON.stringify({
        userId: "t2_other",
        timestamp: 1000,
        operationId: "other",
        erasureGeneration: "old",
      }),
      t3_legacy_recent_subscriber: "Alice",
    });
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      alice: JSON.stringify(["t3_post", "t3_legacy"]),
    });
    redis.beforeExec = async () => {
      await redis.hSet(subscriberGoalsKey, { unrelated: "conflict" });
    };
    await eraseFromRecentSubscribers(client(redis), "Alice", "t2_u");
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
    ).toBe("Alice");
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_legacy_recent_subscriber"),
    ).toBe("");
    expect(await redis.hGet(recentSubscriberPostsByUsernameKey, "alice")).toBe(
      JSON.stringify(["t3_post"]),
    );
  });

  it.each([
    {
      name: "newer public join",
      olderShares: true,
      newerShares: true,
      expectedName: "NewUser",
    },
    {
      name: "newer private join",
      olderShares: true,
      newerShares: false,
      expectedName: "",
    },
    {
      name: "older private join",
      olderShares: false,
      newerShares: true,
      expectedName: "NewUser",
    },
  ])(
    "keeps display order when a paused $name repair resumes",
    async ({ olderShares, newerShares, expectedName }) => {
      const redis = new MemoryRedis();
      const oldGeneration = await getSubscriberTrackingGeneration(
        client(redis),
        "t2_old",
      );
      const oldOperation = (
        await persistAcceptedSubscriberTracking(client(redis), {
          operationId: "op-old",
          userId: "t2_old",
          postId: "t3_post",
          username: "OldUser",
          subscribers: 101,
          timestamp: 1_000,
          shareUsername: olderShares,
          erasureGeneration: oldGeneration,
        })
      ).operation;

      redis.beforeExec = async () => {
        const newGeneration = await getSubscriberTrackingGeneration(
          client(redis),
          "t2_new",
        );
        const newOperation = (
          await persistAcceptedSubscriberTracking(client(redis), {
            operationId: "op-new",
            userId: "t2_new",
            postId: "t3_post",
            username: "NewUser",
            subscribers: 102,
            timestamp: 2_000,
            shareUsername: newerShares,
            erasureGeneration: newGeneration,
          })
        ).operation;
        await applySubscriberTracking(client(redis), newOperation);
      };

      await expect(
        applySubscriberTracking(client(redis), oldOperation),
      ).rejects.toThrow("subscriber_tracking_apply_conflict");
      await expect(
        applySubscriberTracking(client(redis), oldOperation),
      ).resolves.toBe("applied");

      expect(
        await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
      ).toBe(expectedName);
      expect(
        parseRecentSubscriberOrder(
          await redis.hGet(
            subscriberGoalsKey,
            `t3_post${postRecentSubscriberOrderSuffix}`,
          ),
        ),
      ).toMatchObject({ timestamp: 2_000, operationId: "op-new" });
      expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_old")).toBe(
        "t2_old:OldUser:101:1000",
      );
    },
  );

  it("uses the operation ID as a deterministic timestamp tie-breaker", async () => {
    const redis = new MemoryRedis();
    for (const [userId, operationId, username] of [
      ["t2_z", "op-z", "Zulu"],
      ["t2_a", "op-a", "Alpha"],
    ] as const) {
      const generation = await getSubscriberTrackingGeneration(
        client(redis),
        userId,
      );
      const operation = (
        await persistAcceptedSubscriberTracking(client(redis), {
          operationId,
          userId,
          postId: "t3_post",
          username,
          subscribers: 101,
          timestamp: 1_000,
          shareUsername: true,
          erasureGeneration: generation,
        })
      ).operation;
      await applySubscriberTracking(client(redis), operation);
    }

    expect(
      await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
    ).toBe("Zulu");
  });

  it("keeps the winning join inputs across overlapping accepted requests", async () => {
    const redis = new MemoryRedis();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    const first = await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-first",
      userId: "t2_u",
      postId: "t3_first",
      username: "Alice",
      subscribers: 101,
      timestamp: 1_000,
      shareUsername: true,
      erasureGeneration: generation,
    });
    const second = await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-second",
      userId: "t2_u",
      postId: "t3_second",
      username: "Alice",
      subscribers: 102,
      timestamp: 1_001,
      shareUsername: false,
      erasureGeneration: generation,
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.operation).toMatchObject({
      operationId: "op-first",
      postId: "t3_first",
      subscribers: 101,
      timestamp: 1_000,
      shareUsername: true,
    });

    await expect(
      applySubscriberTracking(client(redis), second.operation),
    ).resolves.toBe("applied");
    expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_u")).toBe(
      "t2_u:Alice:101:1000",
    );
    // #361: joins no longer write the retired join log or its member list.
    expect(await redis.zRange(subscriberStatsKey, 0, -1)).toEqual([]);
    expect(
      await redis.hGet(subscriberStatsLegacyMembersByUserIdKey, "t2_u"),
    ).toBeUndefined();
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_first_recent_subscriber"),
    ).toBe("Alice");
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_second_recent_subscriber"),
    ).toBeUndefined();
  });

  it("accepts one join when two requests from the same attempt land at once (#436)", async () => {
    const redis = new MemoryRedis();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    const accept = (operationId: string) =>
      persistAcceptedSubscriberTracking(client(redis), {
        operationId,
        userId: "t2_u",
        postId: "t3_goal",
        username: "Alice",
        subscribers: 101,
        timestamp: 1_000,
        shareUsername: true,
        erasureGeneration: generation,
      });

    const results = await Promise.all([accept("op-a"), accept("op-b")]);

    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(results[0].operation.operationId).toBe(
      results[1].operation.operationId,
    );
    const loser = results[0].created ? "op-b" : "op-a";
    expect(
      await redis.hGet(subscriberTrackingPendingByOperationKey, loser),
    ).toBeUndefined();
    expect(
      await redis.hGet(
        subscriberTrackingPendingByOperationKey,
        results[0].operation.operationId,
      ),
    ).toBeDefined();
  });

  it("does not let stale cleanup remove a newer operation", async () => {
    const redis = new MemoryRedis();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    const first = (
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "op-first",
        userId: "t2_u",
        postId: "t3_first",
        username: "Alice",
        subscribers: 101,
        timestamp: 1_000,
        shareUsername: true,
        erasureGeneration: generation,
      })
    ).operation;
    await applySubscriberTracking(client(redis), first);
    await cleanupSubscriberTracking(client(redis), {
      ...first,
      phase: "complete",
    });
    expect(
      await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
    ).toBeUndefined();

    await redis.hSet(subscriberTrackingPendingByUserKey, { t2_u: "op-first" });
    await redis.hSet(subscriberTrackingPendingByOperationKey, {
      "op-first": JSON.stringify({ ...first, phase: "complete" }),
    });
    await redis.hSet(subscriberTrackingPendingByUserKey, { t2_u: "op-new" });
    await redis.hSet(subscriberTrackingPendingByOperationKey, {
      "op-new": JSON.stringify({ ...first, operationId: "op-new" }),
    });
    await redis.zAdd(subscriberTrackingQueueKey, {
      member: "op-new",
      score: 2_000,
    });

    await expect(
      cleanupSubscriberTracking(client(redis), { ...first, phase: "complete" }),
    ).resolves.toBe(false);
    expect(
      await getPendingSubscriberTracking(client(redis), "t2_u"),
    ).toMatchObject({
      operationId: "op-new",
    });
  });

  it("removes a leftover username mapping even when no pending item remains", async () => {
    const redis = new MemoryRedis();
    await redis.hSet(subscriberTrackingUsernameToUserIdKey, {
      alice: "t2_u",
      bob: "t2_other",
    });

    // Erasure passes the user's known usernames; nothing scans every
    // pending username any more (#357).
    await invalidateSubscriberTracking(client(redis), "t2_u", ["Alice"]);

    expect(
      await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
    ).toBeUndefined();
    expect(await redis.hGet(subscriberTrackingUsernameToUserIdKey, "bob")).toBe(
      "t2_other",
    );
  });

  it("erasure preserves the ordering token and does not clear a fresh join", async () => {
    const redis = new MemoryRedis();
    const initialGeneration = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    const old = (
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "op-old",
        userId: "t2_u",
        postId: "t3_post",
        username: "Alice",
        subscribers: 101,
        timestamp: 1_000,
        shareUsername: true,
        erasureGeneration: initialGeneration,
      })
    ).operation;
    await applySubscriberTracking(client(redis), old);
    await cleanupSubscriberTracking(client(redis), {
      ...old,
      phase: "complete",
    });
    await invalidateSubscriberTracking(client(redis), "t2_u");
    const freshGeneration = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    const fresh = (
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "op-fresh",
        userId: "t2_u",
        postId: "t3_post",
        username: "Alice",
        subscribers: 102,
        timestamp: 2_000,
        shareUsername: true,
        erasureGeneration: freshGeneration,
      })
    ).operation;
    // Simulate subscriber-record erasure before the genuinely fresh join is
    // applied, then let the delayed display erasure race with that join.
    await redis.hDel(subscriberStatsByUserIdKey, ["t2_u"]);
    await applySubscriberTracking(client(redis), fresh);
    const orderBeforeErasure = await redis.hGet(
      subscriberGoalsKey,
      `t3_post${postRecentSubscriberOrderSuffix}`,
    );

    await eraseFromRecentSubscribers(client(redis), "Alice");

    expect(
      await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
    ).toBe("Alice");
    expect(
      await redis.hGet(
        subscriberGoalsKey,
        `t3_post${postRecentSubscriberOrderSuffix}`,
      ),
    ).toBe(orderBeforeErasure);
  });

  it("does not recreate erased work while a failed repair is rescheduling", async () => {
    const redis = new MemoryRedis();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-old",
      userId: "t2_u",
      postId: "t3_post",
      username: "Alice",
      subscribers: 101,
      timestamp: 1_000,
      shareUsername: true,
      erasureGeneration: generation,
    });
    redis.beforeExec = async () => {
      await invalidateSubscriberTracking(client(redis), "t2_u");
    };

    await processSubscriberTrackingRepairs(client(redis), { nowMs: 2_000 });

    expect(
      await redis.hGet(subscriberTrackingPendingByOperationKey, "op-old"),
    ).toBeUndefined();
    expect(await redis.zRange(subscriberTrackingQueueKey, 0, -1)).toEqual([]);
    expect(
      await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
    ).toBeUndefined();
  });

  it("leaves a fresh post-erasure join intact when stale repair resumes", async () => {
    const redis = new MemoryRedis();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-old",
      userId: "t2_u",
      postId: "t3_old",
      username: "Alice",
      subscribers: 101,
      timestamp: 1_000,
      shareUsername: true,
      erasureGeneration: generation,
    });
    redis.beforeExec = async () => {
      await invalidateSubscriberTracking(client(redis), "t2_u");
      const freshGeneration = await getSubscriberTrackingGeneration(
        client(redis),
        "t2_u",
      );
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "op-fresh",
        userId: "t2_u",
        postId: "t3_fresh",
        username: "Alice",
        subscribers: 102,
        timestamp: 2_000,
        shareUsername: false,
        erasureGeneration: freshGeneration,
      });
    };

    await processSubscriberTrackingRepairs(client(redis), { nowMs: 3_000 });

    expect(await redis.hGet(subscriberTrackingPendingByUserKey, "t2_u")).toBe(
      "op-fresh",
    );
    expect(
      await redis.hGet(subscriberTrackingPendingByOperationKey, "op-fresh"),
    ).toBeDefined();
    expect(
      await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
    ).toContain("op-fresh");
  });

  it.each(["missing", "malformed"])(
    "advances past a full batch of %s queue entries",
    async (kind) => {
      const redis = new MemoryRedis();
      for (let index = 0; index < 25; index += 1) {
        const operationId = `bad-${String(index).padStart(2, "0")}`;
        await redis.zAdd(subscriberTrackingQueueKey, {
          member: operationId,
          score: index,
        });
        if (kind === "malformed") {
          await redis.hSet(subscriberTrackingPendingByOperationKey, {
            [operationId]: "not-json",
          });
        }
      }
      const generation = await getSubscriberTrackingGeneration(
        client(redis),
        "t2_valid",
      );
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "valid",
        userId: "t2_valid",
        postId: "t3_post",
        username: "ValidUser",
        subscribers: 126,
        timestamp: 25,
        shareUsername: true,
        erasureGeneration: generation,
      });

      const first = await processSubscriberTrackingRepairs(client(redis), {
        nowMs: 1_000,
      });
      const second = await processSubscriberTrackingRepairs(client(redis), {
        nowMs: 1_000,
      });

      expect(first.read).toBe(25);
      expect(second.read).toBe(1);
      expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_valid")).toBe(
        "t2_valid:ValidUser:126:25",
      );
      expect(await redis.zRange(subscriberTrackingQueueKey, 0, -1)).toEqual([]);
    },
  );

  it("defers transient read failures so later due work progresses", async () => {
    const redis = new MemoryRedis();
    for (let index = 0; index < 25; index += 1) {
      const operationId = `transient-${String(index).padStart(2, "0")}`;
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: operationId,
        score: index,
      });
      redis.pendingReadFailures.add(operationId);
    }
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_valid",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "valid",
      userId: "t2_valid",
      postId: "t3_post",
      username: "ValidUser",
      subscribers: 126,
      timestamp: 25,
      shareUsername: true,
      erasureGeneration: generation,
    });

    await processSubscriberTrackingRepairs(client(redis), { nowMs: 1_000 });
    await processSubscriberTrackingRepairs(client(redis), { nowMs: 1_000 });

    expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_valid")).toBe(
      "t2_valid:ValidUser:126:25",
    );
    expect(await redis.zRange(subscriberTrackingQueueKey, 0, -1)).toHaveLength(
      25,
    );
  });

  it("keeps valid work discoverable after rescheduling fails", async () => {
    const redis = new MemoryRedis();
    const failingGeneration = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_failing",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "failing",
      userId: "t2_failing",
      postId: "t3_fail",
      username: "FailingUser",
      subscribers: 101,
      timestamp: 0,
      shareUsername: true,
      erasureGeneration: failingGeneration,
    });
    for (let index = 1; index < 25; index += 1) {
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: `orphan-${index}`,
        score: index,
      });
    }
    const validGeneration = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_valid",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "valid",
      userId: "t2_valid",
      postId: "t3_valid",
      username: "ValidUser",
      subscribers: 126,
      timestamp: 25,
      shareUsername: true,
      erasureGeneration: validGeneration,
    });
    redis.execFailures = 2;

    await processSubscriberTrackingRepairs(client(redis), { nowMs: 1_000 });
    expect(
      (await redis.zRange(subscriberTrackingQueueKey, 0, -1)).map(
        ({ member }) => member,
      ),
    ).toContain("failing");
    await processSubscriberTrackingRepairs(client(redis), { nowMs: 1_000 });
    await processSubscriberTrackingRepairs(client(redis), { nowMs: 1_000 });

    expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_valid")).toBe(
      "t2_valid:ValidUser:126:25",
    );
  });

  it.each([
    ["under the cap", subscriberTrackingRepairMaxAttempts - 2, false],
    ["at the cap", subscriberTrackingRepairMaxAttempts - 1, true],
  ])(
    "counts a failed repair %s and stops retrying only at the cap (#349)",
    async (_label, priorAttempts, exhausted) => {
      const redis = new MemoryRedis();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => error.mockRestore());
      const generation = await getSubscriberTrackingGeneration(
        client(redis),
        "t2_u",
      );
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "op",
        userId: "t2_u",
        postId: "t3_post",
        username: "Alice",
        subscribers: 101,
        timestamp: 500,
        shareUsername: true,
        erasureGeneration: generation,
      });
      const stored = JSON.parse(
        (await redis.hGet(subscriberTrackingPendingByOperationKey, "op"))!,
      ) as Record<string, unknown>;
      await redis.hSet(subscriberTrackingPendingByOperationKey, {
        op: JSON.stringify({ ...stored, attempts: priorAttempts }),
      });
      redis.execFailures = 1;

      await processSubscriberTrackingRepairs(client(redis), { nowMs: 2_000 });

      const repeat = `"repeatCount":${priorAttempts + 1}`;
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `subscriber_tracking_repair_failed.*${repeat}.*"firstSeenAt":500`,
          ),
        ),
      );
      const pending = await getPendingSubscriberTracking(client(redis), "t2_u");
      if (exhausted) {
        expect(pending).toBeUndefined();
      } else {
        expect(pending).toMatchObject({
          operationId: "op",
          attempts: priorAttempts + 1,
          phase: "pending",
        });
      }
      const queued = await redis.zRange(subscriberTrackingQueueKey, 0, -1);
      expect(queued.map(({ member }) => member)).toEqual(
        exhausted ? [] : ["op"],
      );
      const exhaustedLogs = () =>
        error.mock.calls.filter(([line]) =>
          String(line).includes("subscriber_tracking_repair_exhausted"),
        );
      expect(exhaustedLogs()).toHaveLength(exhausted ? 1 : 0);

      // Replay: exhausted work is not retried or logged again.
      await processSubscriberTrackingRepairs(client(redis), {
        nowMs: 10 * 60 * 60_000,
      });
      expect(exhaustedLogs()).toHaveLength(exhausted ? 1 : 0);
      if (exhausted) {
        expect(
          await redis.hGet(subscriberStatsByUserIdKey, "t2_u"),
        ).toBeUndefined();
        expect(
          await redis.hGet(subscriberTrackingPendingByOperationKey, "op"),
        ).toBeUndefined();
        expect(
          await redis.hGet(subscriberTrackingPendingByUserKey, "t2_u"),
        ).toBeUndefined();
        expect(
          await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
        ).toBeUndefined();
      } else {
        expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_u")).toBe(
          "t2_u:Alice:101:500",
        );
      }
    },
  );

  it("preserves a username mapping owned by another user when a repair exhausts (#206 F-06-3)", async () => {
    const redis = new MemoryRedis();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const generation = await getSubscriberTrackingGeneration(
        client(redis),
        "t2_u",
      );
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "op",
        userId: "t2_u",
        postId: "t3_post",
        username: "Alice",
        subscribers: 101,
        timestamp: 500,
        shareUsername: true,
        erasureGeneration: generation,
      });
      const staged = JSON.parse(
        (await redis.hGet(subscriberTrackingPendingByOperationKey, "op")) ??
          "{}",
      ) as Record<string, unknown>;
      await redis.hSet(subscriberTrackingPendingByOperationKey, {
        op: JSON.stringify({
          ...staged,
          attempts: subscriberTrackingRepairMaxAttempts - 1,
        }),
      });
      const otherOwnership = JSON.stringify({
        userId: "t2_other",
        operationId: "op-other",
        erasureGeneration: "",
      });
      await redis.hSet(subscriberTrackingUsernameToUserIdKey, {
        alice: otherOwnership,
      });
      redis.execFailures = 1;

      await processSubscriberTrackingRepairs(client(redis), { nowMs: 2_000 });

      expect(
        await redis.hGet(subscriberTrackingPendingByOperationKey, "op"),
      ).toBeUndefined();
      expect(
        await redis.hGet(subscriberTrackingPendingByUserKey, "t2_u"),
      ).toBeUndefined();
      expect(
        await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
      ).toBe(otherOwnership);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("does not count or log removal when an unusable queue entry is replaced concurrently before WATCH", async () => {
    const redis = new MemoryRedis();
    await redis.zAdd(subscriberTrackingQueueKey, {
      member: "op-race",
      score: 100,
    });
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_alice",
    );
    const originalWatch = redis.watch.bind(redis);
    let injected = false;
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      if (!injected) {
        injected = true;
        await persistAcceptedSubscriberTracking(client(redis), {
          operationId: "op-race",
          userId: "t2_alice",
          postId: "t3_post",
          username: "Alice",
          subscribers: 101,
          timestamp: 200,
          shareUsername: true,
          erasureGeneration: generation,
        });
      }
      return originalWatch(...keys);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await processSubscriberTrackingRepairs(client(redis), {
        nowMs: 1_000,
      });
      expect(result).toEqual({ read: 1, completed: 0, failed: 0 });
      expect(
        warn.mock.calls.some((args) =>
          String(args[0]).includes("subscriber_tracking_unusable_removed"),
        ),
      ).toBe(false);
      expect(
        info.mock.calls.some((args) =>
          String(args[0]).includes("subscriber_tracking_unusable_skipped"),
        ),
      ).toBe(true);
      expect(
        await redis.hGet(subscriberTrackingPendingByOperationKey, "op-race"),
      ).toBeDefined();
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("preserves queued work and logs when a pending read fails alongside a valid repair", async () => {
    const redis = new MemoryRedis();
    await redis.zAdd(subscriberTrackingQueueKey, {
      member: "op-bad-read",
      score: 10,
    });
    redis.pendingReadFailures.add("op-bad-read");
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_good",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-good",
      userId: "t2_good",
      postId: "t3_post",
      username: "GoodUser",
      subscribers: 110,
      timestamp: 20,
      shareUsername: true,
      erasureGeneration: generation,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await processSubscriberTrackingRepairs(client(redis), {
        nowMs: 1_000,
      });
      expect(result).toEqual({ read: 2, completed: 1, failed: 1 });
      expect(
        warn.mock.calls.some((args) =>
          String(args[0]).includes("subscriber_tracking_pending_read_failed"),
        ),
      ).toBe(true);
      expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_good")).toBe(
        "t2_good:GoodUser:110:20",
      );
      expect(
        (await redis.zRange(subscriberTrackingQueueKey, 0, -1)).map(
          ({ member }) => member,
        ),
      ).toEqual(["op-bad-read"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("caps repeated hGet read failures with exponential backoff, switches to daily recheck at max attempts, and recovers when reads return (#508)", async () => {
    const redis = new MemoryRedis();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1) Persistent hGet failure backs off [1m, 5m, 15m, 60m], logs exhausted once at attempt 27,
      // keeps the entry queued for daily recheck, and finishes cleanly once reads recover.
      const generation = await getSubscriberTrackingGeneration(
        client(redis),
        "t2_exhaust_recover",
      );
      await persistAcceptedSubscriberTracking(client(redis), {
        operationId: "op-perm-read-fail",
        userId: "t2_exhaust_recover",
        postId: "t3_post",
        username: "ExhaustRecoverUser",
        subscribers: 150,
        timestamp: 50,
        shareUsername: true,
        erasureGeneration: generation,
      });
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-perm-read-fail",
        score: 1_000,
      });
      let nowMs = 1_000;
      const expectedBackoffMs = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
      for (
        let attempt = 0;
        attempt < subscriberTrackingRepairMaxAttempts;
        attempt += 1
      ) {
        redis.pendingReadFailures.add("op-perm-read-fail");
        await processSubscriberTrackingRepairs(client(redis), { nowMs });
        const queued = await redis.zRange(subscriberTrackingQueueKey, 0, -1);
        const score = queued.find(
          (entry) => entry.member === "op-perm-read-fail",
        )?.score;
        if (attempt < expectedBackoffMs.length) {
          expect(score).toBe(nowMs + expectedBackoffMs[attempt]!);
          expect(redis.expirations.has(subscriberTrackingReadFailuresKey)).toBe(
            true,
          );
        } else if (attempt === subscriberTrackingRepairMaxAttempts - 1) {
          expect(score).toBe(nowMs + subscriberTrackingReadExhaustedRecheckMs);
        }
        nowMs += 60 * 60_000;
      }

      const exhaustedLogs = () =>
        error.mock.calls.filter(([line]) =>
          String(line).includes("subscriber_tracking_pending_read_exhausted"),
        );
      expect(exhaustedLogs()).toHaveLength(1);
      expect(String(exhaustedLogs()[0]![0])).toContain(
        `"repeatCount":${subscriberTrackingRepairMaxAttempts}`,
      );

      // Next daily recheck still failing stays on daily cadence and does not re-log exhausted.
      nowMs += subscriberTrackingReadExhaustedRecheckMs;
      redis.pendingReadFailures.add("op-perm-read-fail");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(exhaustedLogs()).toHaveLength(1);
      expect(
        (await redis.zRange(subscriberTrackingQueueKey, 0, -1)).find(
          (entry) => entry.member === "op-perm-read-fail",
        )?.score,
      ).toBe(nowMs + subscriberTrackingReadExhaustedRecheckMs);

      // When reads recover on the following daily recheck, tracking completes and failure state clears.
      nowMs += subscriberTrackingReadExhaustedRecheckMs;
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(await redis.zRange(subscriberTrackingQueueKey, 0, -1)).toEqual([]);
      expect(
        await redis.hGet(
          subscriberTrackingReadFailuresKey,
          "op-perm-read-fail",
        ),
      ).toBeUndefined();
      expect(
        await redis.hGet(subscriberStatsByUserIdKey, "t2_exhaust_recover"),
      ).toBe("t2_exhaust_recover:ExhaustRecoverUser:150:50");
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("does not overwrite read-failure state when counter reads fail, and still reschedules when counter writes fail (#508)", async () => {
    const redis = new MemoryRedis();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const nowMs = 10_000;
      // 1) Counter hGet fails: preserves existing count=5 and defers by 60 minutes.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-counter-read-fail",
        score: nowMs,
      });
      await redis.hSet(subscriberTrackingReadFailuresKey, {
        "op-counter-read-fail": JSON.stringify({
          count: 5,
          firstSeenAt: 1_000,
        }),
      });
      redis.pendingReadFailures.add("op-counter-read-fail");
      redis.readFailureStateReadFailures.add("op-counter-read-fail");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(
        await redis.hGet(
          subscriberTrackingReadFailuresKey,
          "op-counter-read-fail",
        ),
      ).toBe(JSON.stringify({ count: 5, firstSeenAt: 1_000 }));
      expect(
        (await redis.zRange(subscriberTrackingQueueKey, 0, -1)).find(
          (entry) => entry.member === "op-counter-read-fail",
        )?.score,
      ).toBe(nowMs + 60 * 60_000);

      // 2) Counter hSet fails: still reschedules queue entry by 60 minutes instead of spinning every minute.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-counter-write-fail",
        score: nowMs,
      });
      redis.pendingReadFailures.add("op-counter-write-fail");
      redis.readFailureStateWriteFailures.add("op-counter-write-fail");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(
        (await redis.zRange(subscriberTrackingQueueKey, 0, -1)).find(
          (entry) => entry.member === "op-counter-write-fail",
        )?.score,
      ).toBe(nowMs + 60 * 60_000);

      // 3) Counter hSet fails at count 26: does NOT emit exhausted until a write commits,
      // defers safely by 60 minutes, then emits exhausted once when the next write commits.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-save-fail-exhaust",
        score: nowMs,
      });
      await redis.hSet(subscriberTrackingReadFailuresKey, {
        "op-save-fail-exhaust": JSON.stringify({
          count: subscriberTrackingRepairMaxAttempts - 1,
          firstSeenAt: 1_000,
        }),
      });
      redis.pendingReadFailures.add("op-save-fail-exhaust");
      redis.readFailureStateWriteFailures.add("op-save-fail-exhaust");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      const exhaustedFor = (opId: string) =>
        error.mock.calls.filter(
          ([line]) =>
            String(line).includes(
              "subscriber_tracking_pending_read_exhausted",
            ) && String(line).includes(opId),
        );
      expect(exhaustedFor("op-save-fail-exhaust")).toHaveLength(0);
      expect(
        (await redis.zRange(subscriberTrackingQueueKey, 0, -1)).find(
          (entry) => entry.member === "op-save-fail-exhaust",
        )?.score,
      ).toBe(nowMs + 60 * 60_000);

      // Next attempt saves cleanly and commits the single exhausted transition.
      const retryAt = nowMs + 60 * 60_000;
      redis.pendingReadFailures.add("op-save-fail-exhaust");
      await processSubscriberTrackingRepairs(client(redis), { nowMs: retryAt });
      expect(exhaustedFor("op-save-fail-exhaust")).toHaveLength(1);
      expect(
        (await redis.zRange(subscriberTrackingQueueKey, 0, -1)).find(
          (entry) => entry.member === "op-save-fail-exhaust",
        )?.score,
      ).toBe(retryAt + subscriberTrackingReadExhaustedRecheckMs);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("prevents stale read-failure workers from recreating removed/rescheduled entries or double-reporting exhaustion (#508)", async () => {
    const redis = new MemoryRedis();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const nowMs = 1_000;
      const exhaustedLogs = (opId: string) =>
        error.mock.calls.filter(
          ([line]) =>
            String(line).includes(
              "subscriber_tracking_pending_read_exhausted",
            ) && String(line).includes(opId),
        );

      // Interleaving 1 (F1): Worker A fails pending read on an orphan at count 26;
      // before A commits, Worker B reads successfully, removes the orphan, and clears state.
      // A must NOT recreate the queue member, restore the counter, or log exhausted.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-stale-orphan",
        score: nowMs,
      });
      await redis.hSet(subscriberTrackingReadFailuresKey, {
        "op-stale-orphan": JSON.stringify({
          count: subscriberTrackingRepairMaxAttempts - 1,
          firstSeenAt: 100,
        }),
      });
      redis.pendingReadFailures.add("op-stale-orphan");
      redis.beforeExec = async () => {
        await processSubscriberTrackingRepairs(client(redis), { nowMs });
      };
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(
        await redis.zScore(subscriberTrackingQueueKey, "op-stale-orphan"),
      ).toBeUndefined();
      expect(
        await redis.hGet(subscriberTrackingReadFailuresKey, "op-stale-orphan"),
      ).toBeUndefined();
      expect(exhaustedLogs("op-stale-orphan")).toHaveLength(0);
      // F5: primary stale path logs BOTH the original read failure and the stale skip.
      expect(
        warn.mock.calls.filter(
          ([line]) =>
            String(line).includes("subscriber_tracking_pending_read_failed") &&
            String(line).includes("op-stale-orphan") &&
            String(line).includes("transient read failure"),
        ),
      ).toHaveLength(1);
      expect(
        info.mock.calls.filter(
          ([line]) =>
            String(line).includes("subscriber_tracking_pending_read_stale") &&
            String(line).includes("op-stale-orphan"),
        ),
      ).toHaveLength(1);

      // Interleaving 2 (F1 + F2): Two overlapping workers both fail at count 26.
      // Only the winning transaction commits count 27 and logs exhausted once.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-race-exhaust",
        score: nowMs,
      });
      await redis.hSet(subscriberTrackingReadFailuresKey, {
        "op-race-exhaust": JSON.stringify({
          count: subscriberTrackingRepairMaxAttempts - 1,
          firstSeenAt: 100,
        }),
      });
      redis.pendingReadFailures.add("op-race-exhaust");
      redis.beforeExec = async () => {
        redis.pendingReadFailures.add("op-race-exhaust");
        await processSubscriberTrackingRepairs(client(redis), { nowMs });
      };
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(exhaustedLogs("op-race-exhaust")).toHaveLength(1);
      expect(
        await redis.zScore(subscriberTrackingQueueKey, "op-race-exhaust"),
      ).toBe(nowMs + subscriberTrackingReadExhaustedRecheckMs);

      // Subsequent daily recheck does not re-emit exhausted.
      const nextDay = nowMs + subscriberTrackingReadExhaustedRecheckMs;
      redis.pendingReadFailures.add("op-race-exhaust");
      await processSubscriberTrackingRepairs(client(redis), { nowMs: nextDay });
      expect(exhaustedLogs("op-race-exhaust")).toHaveLength(1);
      expect(redis.openTransactions).toBe(0);
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("cleans up transactions on command errors and guards the fallback deferral against races (F4, F5, F6)", async () => {
    const redis = new MemoryRedis();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const nowMs = 5_000;
      const staleLogsFor = (opId: string) =>
        info.mock.calls.filter(
          ([line]) =>
            String(line).includes("subscriber_tracking_pending_read_stale") &&
            String(line).includes(opId),
        );
      const readFailedLogsFor = (opId: string) =>
        warn.mock.calls.filter(
          ([line]) =>
            String(line).includes("subscriber_tracking_pending_read_failed") &&
            String(line).includes(opId),
        );

      // F4a: zScore throws after WATCH -> UNWATCH cleans up, fallback defers safely, retry works.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-zscore-fail",
        score: nowMs,
      });
      redis.pendingReadFailures.add("op-zscore-fail");
      redis.zScoreFailures.add("op-zscore-fail");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(redis.openTransactions).toBe(0);
      expect(readFailedLogsFor("op-zscore-fail")).toHaveLength(1);
      expect(staleLogsFor("op-zscore-fail")).toHaveLength(0);
      expect(
        await redis.zScore(subscriberTrackingQueueKey, "op-zscore-fail"),
      ).toBe(nowMs + 60 * 60_000);

      // F4b: tx.hSet throws after MULTI before EXEC -> DISCARD cleans up, fallback defers safely.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-tx-hset-fail",
        score: nowMs,
      });
      redis.pendingReadFailures.add("op-tx-hset-fail");
      redis.txHSetFailures.add("op-tx-hset-fail");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(redis.openTransactions).toBe(0);
      expect(readFailedLogsFor("op-tx-hset-fail")).toHaveLength(1);
      expect(staleLogsFor("op-tx-hset-fail")).toHaveLength(0);
      expect(
        await redis.zScore(subscriberTrackingQueueKey, "op-tx-hset-fail"),
      ).toBe(nowMs + 60 * 60_000);

      // F4c: fallback tx.zAdd throws after MULTI before EXEC -> DISCARD cleans up, error logged, retry succeeds.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-tx-zadd-fail",
        score: nowMs,
      });
      redis.pendingReadFailures.add("op-tx-zadd-fail");
      redis.readFailureStateReadFailures.add("op-tx-zadd-fail");
      redis.txZAddFailures.add("op-tx-zadd-fail");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(redis.openTransactions).toBe(0);
      expect(
        error.mock.calls.some(
          ([line]) =>
            String(line).includes("subscriber_tracking_reschedule_failed") &&
            String(line).includes("op-tx-zadd-fail"),
        ),
      ).toBe(true);
      // Retry succeeds when Redis recovers.
      redis.pendingReadFailures.add("op-tx-zadd-fail");
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(redis.openTransactions).toBe(0);
      expect(
        await redis.zScore(subscriberTrackingQueueKey, "op-tx-zadd-fail"),
      ).toBe(nowMs + 60_000);

      // F6 + F5: counter read fails, then member is removed before fallback EXEC ->
      // removal survives, read failure logged once, stale skip logged once.
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-fallback-stale-removed",
        score: nowMs,
      });
      redis.pendingReadFailures.add("op-fallback-stale-removed");
      redis.readFailureStateReadFailures.add("op-fallback-stale-removed");
      redis.beforeExec = async () => {
        await redis.zRem(subscriberTrackingQueueKey, [
          "op-fallback-stale-removed",
        ]);
      };
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(redis.openTransactions).toBe(0);
      expect(
        await redis.zScore(
          subscriberTrackingQueueKey,
          "op-fallback-stale-removed",
        ),
      ).toBeUndefined();
      expect(readFailedLogsFor("op-fallback-stale-removed")).toHaveLength(1);
      expect(staleLogsFor("op-fallback-stale-removed")).toHaveLength(1);

      // F6 + F5: counter read fails, then member is rescheduled before fallback EXEC ->
      // newer score survives, stale skip logged once.
      const newerScore = nowMs + 999_000;
      await redis.zAdd(subscriberTrackingQueueKey, {
        member: "op-fallback-stale-moved",
        score: nowMs,
      });
      redis.pendingReadFailures.add("op-fallback-stale-moved");
      redis.readFailureStateReadFailures.add("op-fallback-stale-moved");
      redis.beforeExec = async () => {
        await redis.zAdd(subscriberTrackingQueueKey, {
          member: "op-fallback-stale-moved",
          score: newerScore,
        });
      };
      await processSubscriberTrackingRepairs(client(redis), { nowMs });
      expect(redis.openTransactions).toBe(0);
      expect(
        await redis.zScore(
          subscriberTrackingQueueKey,
          "op-fallback-stale-moved",
        ),
      ).toBe(newerScore);
      expect(readFailedLogsFor("op-fallback-stale-moved")).toHaveLength(1);
      expect(staleLogsFor("op-fallback-stale-moved")).toHaveLength(1);
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });
});
