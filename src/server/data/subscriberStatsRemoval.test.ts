import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  removeRetiredSubscriberStatsLog,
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

  describe("without confirmed migration completion", () => {
    it("keeps a legacy-only member and logs the deferral when the migration state is missing", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await seedLegacyOnlySubscriber(redis);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({
        status: "deferred",
        reason: "migration_state_missing",
      });

      expect(await redis.zScore(subscriberStatsKey, "t2_old:Bob:50")).toBe(500);
      expect(await retiredKeyCount(redis)).toBe(2);
      expect(deferralLog(warn)).toContain("subscriber_stats_removal_deferred");
      expect(deferralLog(warn)).toContain("migration_state_missing");
    });

    it.each([
      ["interrupted partway", { status: "running", cursor: "17" }],
      ["initialized but never run", { status: "pending", cursor: "0" }],
      ["with no status", { cursor: "0" }],
    ])(
      "keeps the log when the migration was %s",
      async (_label, fields: Record<string, string>) => {
        const redis = new FakeRedisImpl();
        await seedIndexedSubscriber(redis);
        await seedLegacyOnlySubscriber(redis);
        await setMigrationState(redis, {
          version: subscriberStatsMigrationVersion,
          ...fields,
        });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await expect(
          removeRetiredSubscriberStatsLog(client(redis)),
        ).resolves.toEqual({
          status: "deferred",
          reason: "migration_not_complete",
        });

        expect(await redis.zScore(subscriberStatsKey, "t2_old:Bob:50")).toBe(
          500,
        );
        expect(await retiredKeyCount(redis)).toBe(2);
        expect(deferralLog(warn)).toContain("migration_not_complete");
      },
    );

    it("keeps the log when a different migration version reports complete", async () => {
      const redis = new FakeRedisImpl();
      await seedLegacyOnlySubscriber(redis);
      await setMigrationState(redis, {
        version: "user_id_hash_v0",
        status: "complete",
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({
        status: "deferred",
        reason: "migration_not_complete",
      });
      expect(await redis.zScore(subscriberStatsKey, "t2_old:Bob:50")).toBe(500);
    });

    it("deletes on a later run once the migration state reads complete", async () => {
      const redis = new FakeRedisImpl();
      await seedIndexedSubscriber(redis);
      await setMigrationState(redis, {
        version: subscriberStatsMigrationVersion,
        status: "running",
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toMatchObject({ status: "deferred" });
      await markMigrationComplete(redis);
      await expect(
        removeRetiredSubscriberStatsLog(client(redis)),
      ).resolves.toEqual({ status: "removed", keyCount: 2 });
      expect(await retiredKeyCount(redis)).toBe(0);
    });
  });
});
