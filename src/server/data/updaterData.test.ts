import { describe, expect, it, vi } from "vitest";
import { createFaultWorld, FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { registerSubscriberGoalPost } from "./subscriberGoalPostRegistry";
import {
  ensureUpdateQueued,
  getQueuedUpdates,
  getQueuedUpdatesPage,
  postsKey,
  queuedUpdatesReadLimit,
  queuedUpdatesReadPageSize,
  queueUpdate,
  queueUpdates,
  trackPost,
  updatesKey,
} from "./updaterData";

describe("getQueuedUpdatesPage (#398)", () => {
  it("returns one page from a score, oldest first, without posts queued after the bound", async () => {
    const redis = new FakeRedisImpl() as unknown as RedisClient;
    await queueUpdate(redis, "t3_c", new Date(3_000));
    await queueUpdate(redis, "t3_a", new Date(1_000));
    await queueUpdate(redis, "t3_b", new Date(2_000));
    await queueUpdate(redis, "t3_late", new Date(9_000));

    const page = (minScore: number, offset: number, count: number) =>
      getQueuedUpdatesPage(redis, { minScore, maxScore: 5_000, offset, count });
    expect(await page(0, 0, 2)).toEqual([
      { member: "t3_a", score: 1_000 },
      { member: "t3_b", score: 2_000 },
    ]);
    expect(await page(2_000, 0, 2)).toEqual([
      { member: "t3_b", score: 2_000 },
      { member: "t3_c", score: 3_000 },
    ]);
    expect(await page(2_000, 1, 2)).toEqual([{ member: "t3_c", score: 3_000 }]);
    expect(await page(3_001, 0, 2)).toEqual([]);
  });
});

describe("getQueuedUpdates bounded reads (#512)", () => {
  it("reads the queue in bounded pages newest-first without zRange(0, -1)", async () => {
    const fake = new FakeRedisImpl();
    const redis = fake as unknown as RedisClient;
    for (let i = 0; i < 250; i += 1) {
      await queueUpdate(redis, `t3_q${i}`, new Date(1_000 + i));
    }
    const zRange = vi.spyOn(fake, "zRange");

    const queued = await getQueuedUpdates(redis);

    expect(queued).toHaveLength(250);
    expect(queued[0]).toBe("t3_q249");
    expect(queued[249]).toBe("t3_q0");
    expect(zRange).toHaveBeenCalledTimes(3);
    for (const [, start, stop, options] of zRange.mock.calls) {
      expect(stop).not.toBe(-1);
      expect(Number(stop) - Number(start) + 1).toBeLessThanOrEqual(
        queuedUpdatesReadPageSize,
      );
      expect(options).toEqual({ by: "rank", reverse: true });
    }
  });

  it("caps reads at queuedUpdatesReadLimit when more posts are queued", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    try {
      const fake = new FakeRedisImpl();
      const redis = fake as unknown as RedisClient;
      for (let i = 0; i < 600; i += 1) {
        await queueUpdate(redis, `t3_cap${i}`, new Date(1_000 + i));
      }
      const zRange = vi.spyOn(fake, "zRange");

      const queued = await getQueuedUpdates(redis);

      expect(queued).toHaveLength(queuedUpdatesReadLimit);
      expect(queued[0]).toBe("t3_cap599");
      expect(queued[queuedUpdatesReadLimit - 1]).toBe(
        `t3_cap${600 - queuedUpdatesReadLimit}`,
      );
      expect(zRange).toHaveBeenCalledTimes(
        Math.ceil(queuedUpdatesReadLimit / queuedUpdatesReadPageSize),
      );
      expect(infoSpy.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /queued_updates_read_capped.*"limit":500.*"returned":500/,
        ),
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("handles non-positive limit or pageSize safely without issuing zRange(0, -1)", async () => {
    const fake = new FakeRedisImpl();
    const redis = fake as unknown as RedisClient;
    await queueUpdate(redis, "t3_a", new Date(1_000));
    await queueUpdate(redis, "t3_b", new Date(2_000));
    const zRange = vi.spyOn(fake, "zRange");

    expect(await getQueuedUpdates(redis, { limit: 0 })).toEqual([]);
    expect(zRange).not.toHaveBeenCalled();

    expect(await getQueuedUpdates(redis, { pageSize: 0, limit: 2 })).toEqual([
      "t3_b",
      "t3_a",
    ]);
    for (const [, start, stop] of zRange.mock.calls) {
      expect(Number(stop)).toBeGreaterThanOrEqual(Number(start));
    }
  });
});

describe("membership checks use one keyed lookup (#357)", () => {
  it("tracks, queues and registers a post once without reading the whole set", async () => {
    const fake = new FakeRedisImpl();
    const redis = fake as unknown as RedisClient;
    const zRange = vi.spyOn(fake, "zRange");

    for (let run = 0; run < 2; run += 1) {
      await trackPost(redis, "t3_a", new Date(run === 0 ? 1_000 : 9_000));
      await ensureUpdateQueued(
        redis,
        "t3_a",
        new Date(run === 0 ? 2_000 : 9_000),
      );
      await registerSubscriberGoalPost(
        redis,
        "t3_a",
        run === 0 ? 3_000 : 9_000,
      );
    }

    expect(zRange).not.toHaveBeenCalled();
    // The first write wins; a repeat call leaves the score alone.
    expect(await fake.zScore(postsKey, "t3_a")).toBe(1_000);
    expect(await fake.zScore(updatesKey, "t3_a")).toBe(2_000);
    expect(await fake.zScore("subscriber_goal_post_registry_v1", "t3_a")).toBe(
      3_000,
    );
  });
});

// Sweep 08B (#430): the repair's batch write either stores every member due
// now or fails whole, leaving the queue as it was for the next run.
describe("queueUpdates batch (sweep 08B)", () => {
  it("stores every member, due at the time of the call", async () => {
    vi.useFakeTimers({ now: 50_000 });
    try {
      const { redis } = createFaultWorld();
      const client = redis as unknown as RedisClient;
      await queueUpdates(client, ["t3_a", "t3_b"]);
      expect(await client.zRange(updatesKey, 0, -1)).toEqual([
        { member: "t3_a", score: 50_000 },
        { member: "t3_b", score: 50_000 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the queued members and rejects when the batch write fails", async () => {
    const { redis, plan } = createFaultWorld();
    const client = redis as unknown as RedisClient;
    await queueUpdate(client, "t3_a", new Date(1_000));
    await queueUpdate(client, "t3_b", new Date(2_000));
    plan.add({
      target: "redis",
      method: "zAdd",
      match: ([key]) => key === updatesKey,
    });
    await expect(queueUpdates(client, ["t3_a", "t3_c"])).rejects.toThrow(
      "injected redis.zAdd fault",
    );
    expect(await client.zRange(updatesKey, 0, -1)).toEqual([
      { member: "t3_a", score: 1_000 },
      { member: "t3_b", score: 2_000 },
    ]);
  });
});
