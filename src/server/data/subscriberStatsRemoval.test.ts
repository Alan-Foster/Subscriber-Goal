import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  removeRetiredSubscriberStatsLog,
  retiredLogBatchSize,
  retiredLogMaxBatchesPerRun,
  retiredSubscriberLogMayHoldUnindexedMembers,
  subscriberStatsMigrationStateKey,
  subscriberStatsMigrationVersion,
} from "./subscriberStatsRemoval";
import {
  subscriberStatsByUserIdKey,
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  subscriberStatusByUserIdKey,
} from "./subscriberStatsKeys";

const client = (redis: FakeRedisImpl): RedisClient =>
  redis as unknown as RedisClient;

const seedIndexedSubscriber = async (redis: FakeRedisImpl): Promise<void> => {
  await redis.zAdd(subscriberStatsKey, {
    member: "t2_u:Alice:101",
    score: 1_000,
  });
  await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
    t2_u: JSON.stringify(["t2_u:Alice:101"]),
  });
  await redis.hSet(subscriberStatsByUserIdKey, { t2_u: "t2_u:Alice:101:1000" });
  await redis.hSet(subscriberStatusByUserIdKey, { t2_u: "1" });
  await redis.hSet(subscriberStatsUsernameToUserIdKey, { alice: "t2_u" });
};

// A member written before the per-user index existed, never backfilled.
const seedLegacyOnlySubscriber = async (
  redis: FakeRedisImpl,
): Promise<void> => {
  await redis.zAdd(subscriberStatsKey, { member: "t2_old:Bob:50", score: 500 });
};

const setMigrationState = async (
  redis: FakeRedisImpl,
  fields: Record<string, string>,
): Promise<void> => {
  await redis.hSet(subscriberStatsMigrationStateKey, fields);
};

const markMigrationComplete = (redis: FakeRedisImpl): Promise<void> =>
  setMigrationState(redis, {
    version: subscriberStatsMigrationVersion,
    status: "complete",
    cursor: "0",
  });

const retiredKeyCount = (redis: FakeRedisImpl): Promise<number> =>
  redis.exists(subscriberStatsKey, subscriberStatsLegacyMembersByUserIdKey);

const expectReadKeysKept = async (redis: FakeRedisImpl): Promise<void> => {
  expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_u")).toBe(
    "t2_u:Alice:101:1000",
  );
  expect(await redis.hGet(subscriberStatusByUserIdKey, "t2_u")).toBe("1");
  expect(await redis.hGet(subscriberStatsUsernameToUserIdKey, "alice")).toBe(
    "t2_u",
  );
};

const deferralLog = (spy: { mock: { calls: unknown[][] } }): string =>
  spy.mock.calls.map((call) => String(call[0])).join("\n");

describe("retired subscriber stats log removal (#361)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("after this install's index migration completed", () => {
    it("deletes the join log and its member list but keeps the keys lookups read", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await markMigrationComplete(redis);

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "removed", keyCount: 2 });

      expect(await retiredKeyCount(redis)).toBe(0);
      await expectReadKeysKept(redis);
    });

    it("logs a skip and changes nothing when it runs twice", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await markMigrationComplete(redis);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      await removeRetiredSubscriberStatsLog(client(redis));
      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "skipped", reason: "already_removed" });

      expect(info).toHaveBeenLastCalledWith(
        expect.stringContaining("reason=already_removed"),
      );
      await expectReadKeysKept(redis);
    });

    it("removes the keys once when two runs overlap", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await markMigrationComplete(redis);

      await Promise.all([
        removeRetiredSubscriberStatsLog(client(redis)),
        removeRetiredSubscriberStatsLog(client(redis)),
      ]);

      expect(await retiredKeyCount(redis)).toBe(0);
      await expectReadKeysKept(redis);
    });

    it("surfaces a failed delete and finishes on the retry", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await markMigrationComplete(redis);
      const del = vi
        .spyOn(redis, "del")
        .mockRejectedValueOnce(new Error("redis unavailable"));

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).rejects.toThrow("redis unavailable");
      expect(await retiredKeyCount(redis)).toBe(2);

      del.mockRestore();
      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "removed", keyCount: 2 });
      expect(await retiredKeyCount(redis)).toBe(0);
      await expectReadKeysKept(redis);
    });
  });

  // #387 (maintainer decision): without confirmed completion some entries may
  // never have been indexed. The log is drained in bounded chunks, never read.
  describe("without confirmed migration completion", () => {
    const seedManyLegacyMembers = async (
      redis: FakeRedisImpl,
      count: number,
    ) => {
      for (let index = 0; index < count; index += 1) {
        await redis.zAdd(subscriberStatsKey, {
          member: `t2_m${index}:User${index}:1`,
          score: index,
        });
      }
    };

    it("drains a legacy-only member when the migration state is missing", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await seedLegacyOnlySubscriber(redis);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "removed", keyCount: 2 });

      expect(await redis.zScore(subscriberStatsKey, "t2_old:Bob:50")).toBe(
        undefined,
      );
      expect(await retiredKeyCount(redis)).toBe(0);
      await expectReadKeysKept(redis);
      expect(deferralLog(info)).toContain("reason=migration_state_missing");
    });

    it.each([
      ["interrupted partway", { status: "running", cursor: "17" }],
      ["initialized but never run", { status: "pending", cursor: "0" }],
      ["with no status", { cursor: "0" }],
    ])(
      "drains the log when the migration was %s",
      async (_label, fields: Record<string, string>) => {
        const redis = new FakeRedisImpl();
        await seedIndexedSubscriber(redis);
        await seedLegacyOnlySubscriber(redis);
        await setMigrationState(redis, {
          version: subscriberStatsMigrationVersion,
          ...fields,
        });
        vi.spyOn(console, "info").mockImplementation(() => {});

        await expect(
          removeRetiredSubscriberStatsLog(client(redis)),
        ).resolves.toEqual({ status: "removed", keyCount: 2 });
        expect(await retiredKeyCount(redis)).toBe(0);
      },
    );

    it("drains without reading the log, a bounded chunk per command", async () => {
      const redis = new FakeRedisImpl();
      await seedManyLegacyMembers(redis, 2_500);
      await seedIndexedSubscriber(redis);
      vi.spyOn(console, "info").mockImplementation(() => {});
      const zRange = vi.spyOn(redis, "zRange");
      const zRemRangeByRank = vi.spyOn(redis, "zRemRangeByRank");

      await removeRetiredSubscriberStatsLog(client(redis));

      // The fake's own zRemRangeByRank uses zRange internally; no other read.
      expect(zRange).toHaveBeenCalledTimes(zRemRangeByRank.mock.calls.length);
      for (const call of zRemRangeByRank.mock.calls) {
        expect(call).toEqual([subscriberStatsKey, 0, retiredLogBatchSize - 1]);
      }
      expect(await retiredKeyCount(redis)).toBe(0);
    });

    it("stops at the per-run cap and finishes on later runs", async () => {
      const redis = new FakeRedisImpl();
      const total = retiredLogBatchSize * retiredLogMaxBatchesPerRun + 1_500;
      await seedManyLegacyMembers(redis, total);
      await seedIndexedSubscriber(redis);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toMatchObject({
        status: "draining",
        removedMembers: retiredLogBatchSize * retiredLogMaxBatchesPerRun,
        removedFields: 0,
      });
      expect(await redis.zCard(subscriberStatsKey)).toBe(1_501);
      expect(deferralLog(info)).toContain("subscriber_stats_drain_progress");

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "removed", keyCount: 2 });
      expect(await retiredKeyCount(redis)).toBe(0);
      await expectReadKeysKept(redis);
    });

    it("stops when the run budget ends", async () => {
      const redis = new FakeRedisImpl();
      await seedManyLegacyMembers(redis, 3_000);
      vi.spyOn(console, "info").mockImplementation(() => {});
      let allowed = 2;

      await expect(
        removeRetiredSubscriberStatsLog(client(redis), () =>
          allowed-- > 0 ? Infinity : 0,
        ),
      ).resolves.toMatchObject({ status: "draining", removedMembers: 2_000 });
      expect(await redis.zCard(subscriberStatsKey)).toBe(1_000);
    });

    it("removes the keys once when two runs overlap", async () => {
      const redis = new FakeRedisImpl();
      await seedManyLegacyMembers(redis, 1_500);
      await seedIndexedSubscriber(redis);
      vi.spyOn(console, "info").mockImplementation(() => {});

      await Promise.all([
        removeRetiredSubscriberStatsLog(client(redis)),
        removeRetiredSubscriberStatsLog(client(redis)),
      ]);

      expect(await retiredKeyCount(redis)).toBe(0);
      await expectReadKeysKept(redis);
    });

    it("surfaces a failed chunk and finishes on the retry", async () => {
      const redis = new FakeRedisImpl();
      await seedManyLegacyMembers(redis, 1_500);
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(redis, "zRemRangeByRank").mockRejectedValueOnce(
        new Error("redis unavailable"),
      );

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).rejects.toThrow("redis unavailable");
      expect(await redis.zCard(subscriberStatsKey)).toBe(1_500);

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "removed", keyCount: 1 });
    });

    it("keeps the member list until the set is drained, and finishes it after a failure", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await seedLegacyOnlySubscriber(redis);
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(redis, "hDel").mockRejectedValueOnce(
        new Error("redis unavailable"),
      );

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).rejects.toThrow("redis unavailable");
      expect(await redis.zCard(subscriberStatsKey)).toBe(0);
      expect(await retiredKeyCount(redis)).toBe(1);
      await expect(
        retiredSubscriberLogMayHoldUnindexedMembers(client(redis)),
      ).resolves.toBe(true);

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "removed", keyCount: 1 });
      expect(await retiredKeyCount(redis)).toBe(0);
    });
  });

  describe("erasure completeness check (#387)", () => {
    it("is clear once both retired keys are gone", async () => {
      const redis = new FakeRedisImpl();
      await expect(
        retiredSubscriberLogMayHoldUnindexedMembers(client(redis)),
      ).resolves.toBe(false);
    });

    it("is clear while the log remains on a completed migration", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await markMigrationComplete(redis);
      await expect(
        retiredSubscriberLogMayHoldUnindexedMembers(client(redis)),
      ).resolves.toBe(false);
    });

    it.each([
      ["missing", {}],
      [
        "running",
        { version: subscriberStatsMigrationVersion, status: "running" },
      ],
      [
        "a wrong version marked complete",
        { version: "user_id_hash_v0", status: "complete" },
      ],
    ])(
      "is not clear while the log remains and the state is %s",
      async (_label, fields: Record<string, string>) => {
        const redis = new FakeRedisImpl();
        await seedLegacyOnlySubscriber(redis);
        if (Object.keys(fields).length > 0)
          await setMigrationState(redis, fields);
        await expect(
          retiredSubscriberLogMayHoldUnindexedMembers(client(redis)),
        ).resolves.toBe(true);
      },
    );

    it("is not clear when the check itself fails", async () => {
      const redis = new FakeRedisImpl();
      await seedLegacyOnlySubscriber(redis);
      await markMigrationComplete(redis);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(redis, "hGet").mockRejectedValueOnce(new Error("redis down"));

      await expect(
        retiredSubscriberLogMayHoldUnindexedMembers(client(redis)),
      ).resolves.toBe(true);
      expect(deferralLog(warn)).toContain(
        "subscriber_stats_retired_log_check_failed",
      );
    });
  });
});
