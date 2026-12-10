import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import { removeRetiredSubscriberStatsLog } from "./subscriberStatsRemoval";
import {
  subscriberStatsByUserIdKey,
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  subscriberStatusByUserIdKey,
} from "./subscriberStatsKeys";

const seed = async (redis: FakeRedisImpl): Promise<void> => {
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

const client = (redis: FakeRedisImpl): RedisClient =>
  redis as unknown as RedisClient;

const expectReadKeysKept = async (redis: FakeRedisImpl): Promise<void> => {
  expect(await redis.hGet(subscriberStatsByUserIdKey, "t2_u")).toBe(
    "t2_u:Alice:101:1000",
  );
  expect(await redis.hGet(subscriberStatusByUserIdKey, "t2_u")).toBe("1");
  expect(await redis.hGet(subscriberStatsUsernameToUserIdKey, "alice")).toBe(
    "t2_u",
  );
};

describe("retired subscriber stats log removal (#361)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deletes the join log and its member list but keeps the keys lookups read", async () => {
    const redis = new FakeRedisImpl();
    await seed(redis);

    await expect(removeRetiredSubscriberStatsLog(client(redis))).resolves.toBe(
      2,
    );

    expect(
      await redis.exists(
        subscriberStatsKey,
        subscriberStatsLegacyMembersByUserIdKey,
      ),
    ).toBe(0);
    await expectReadKeysKept(redis);
  });

  it("logs a skip and changes nothing when it runs twice", async () => {
    const redis = new FakeRedisImpl();
    await seed(redis);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    await removeRetiredSubscriberStatsLog(client(redis));
    await expect(removeRetiredSubscriberStatsLog(client(redis))).resolves.toBe(
      0,
    );

    expect(info).toHaveBeenLastCalledWith(
      expect.stringContaining("reason=already_removed"),
    );
    await expectReadKeysKept(redis);
  });

  it("removes the keys once when two runs overlap", async () => {
    const redis = new FakeRedisImpl();
    await seed(redis);

    await Promise.all([
      removeRetiredSubscriberStatsLog(client(redis)),
      removeRetiredSubscriberStatsLog(client(redis)),
    ]);

    expect(
      await redis.exists(
        subscriberStatsKey,
        subscriberStatsLegacyMembersByUserIdKey,
      ),
    ).toBe(0);
    await expectReadKeysKept(redis);
  });

  it("surfaces a failed delete and finishes on the retry", async () => {
    const redis = new FakeRedisImpl();
    await seed(redis);
    const del = vi
      .spyOn(redis, "del")
      .mockRejectedValueOnce(new Error("redis unavailable"));

    await expect(
      removeRetiredSubscriberStatsLog(client(redis)),
    ).rejects.toThrow("redis unavailable");
    expect(await redis.exists(subscriberStatsKey)).toBe(1);

    del.mockRestore();
    await expect(removeRetiredSubscriberStatsLog(client(redis))).resolves.toBe(
      2,
    );
    expect(await redis.exists(subscriberStatsKey)).toBe(0);
    await expectReadKeysKept(redis);
  });
});
