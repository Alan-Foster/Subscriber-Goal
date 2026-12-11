import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  removeRetiredSubscriberStatsLog,
  retiredLogFinishReserveMs,
  retiredLogMaxBatchesPerRun,
  subscriberStatsDrainStateKey,
} from "./subscriberStatsRemoval";
import {
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
} from "./subscriberStatsKeys";

// #387 review: Redis hScan may return empty pages with a nonzero cursor, and
// COUNT is only a hint. This fake walks fixed buckets, one bucket per call:
// cursor c reads bucket c, and the cursor returns to 0 after the last bucket.
class BucketScanRedis extends FakeRedisImpl {
  scanCursors: number[] = [];
  hDelSizes: number[] = [];

  constructor(
    private readonly bucketCount: number,
    private readonly bucketOf: (field: string) => number,
  ) {
    super();
  }

  override async hScan(
    key: string,
    cursor: number,
  ): Promise<{
    cursor: number;
    fieldValues: Array<{ field: string; value: string }>;
  }> {
    this.scanCursors.push(cursor);
    const hash = await this.hGetAll(key);
    const fieldValues = Object.entries(hash)
      .filter(([field]) => this.bucketOf(field) === cursor)
      .map(([field, value]) => ({ field, value }));
    const next = cursor + 1 < this.bucketCount ? cursor + 1 : 0;
    return { cursor: next, fieldValues };
  }

  override async hDel(key: string, fields: string[]): Promise<number> {
    this.hDelSizes.push(fields.length);
    return super.hDel(key, fields);
  }
}

// The fake expires keys against the real clock.
const T0 = Date.now();

const client = (redis: FakeRedisImpl): RedisClient =>
  redis as unknown as RedisClient;

const seedFields = async (
  redis: FakeRedisImpl,
  fields: string[],
): Promise<void> => {
  await redis.hSet(
    subscriberStatsLegacyMembersByUserIdKey,
    Object.fromEntries(fields.map((field) => [field, "[]"])),
  );
};

const fieldNames = (count: number, prefix = "t2_f"): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);

const savedState = async (
  redis: FakeRedisImpl,
): Promise<Record<string, number> | undefined> => {
  const raw = await redis.get(subscriberStatsDrainStateKey);
  return raw === undefined
    ? undefined
    : (JSON.parse(raw) as Record<string, number>);
};

const retiredKeyCount = (redis: FakeRedisImpl): Promise<number> =>
  redis.exists(subscriberStatsKey, subscriberStatsLegacyMembersByUserIdKey);

describe("retired member-list drain across runs (#387 review)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("saves the scan cursor, so fields past empty pages are reached", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    // 25 buckets with the only field in the last one. A run spends one
    // command on the (empty) set and nine on scans, so a scan that restarted
    // at cursor 0 on every run would never reach bucket 24.
    const redis = new BucketScanRedis(25, () => 24);
    await seedFields(redis, ["t2_last"]);

    await removeRetiredSubscriberStatsLog(
      client(redis),
      () => Infinity,
      T0 + 1_000,
    );
    expect(await savedState(redis)).toMatchObject({ hashCursor: 9, runs: 1 });
    await removeRetiredSubscriberStatsLog(
      client(redis),
      () => Infinity,
      T0 + 2_000,
    );
    expect(await savedState(redis)).toMatchObject({ hashCursor: 18, runs: 2 });

    await expect(
      removeRetiredSubscriberStatsLog(
        client(redis),
        () => Infinity,
        T0 + 3_000,
      ),
    ).resolves.toEqual({ status: "removed", keyCount: 1 });

    expect(redis.scanCursors).toEqual(
      Array.from({ length: 25 }, (_, index) => index),
    );
    expect(await retiredKeyCount(redis)).toBe(0);
    expect(await redis.get(subscriberStatsDrainStateKey)).toBeUndefined();
  });

  it("caps each hDel at the batch size when a page exceeds COUNT", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(1, () => 0);
    await seedFields(redis, fieldNames(2_500));

    await expect(
      removeRetiredSubscriberStatsLog(client(redis)),
    ).resolves.toMatchObject({ status: "removed" });

    expect(redis.hDelSizes).toEqual([1_000, 1_000, 500]);
  });

  it("keeps a page's cursor until all of its fields are deleted", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(2, (field) =>
      field.startsWith("t2_a") ? 0 : 1,
    );
    await seedFields(redis, [
      ...fieldNames(1_500, "t2_a"),
      ...fieldNames(5, "t2_b"),
    ]);
    // Three commands: the set, one scan, one delete of 1,000 fields.
    let allowed = 3;
    const threeCommands = () => (allowed-- > 0 ? Infinity : 0);

    await removeRetiredSubscriberStatsLog(
      client(redis),
      threeCommands,
      T0 + 1_000,
    );

    expect(redis.hDelSizes).toEqual([1_000]);
    expect(await savedState(redis)).toMatchObject({ hashCursor: 0 });

    await expect(
      removeRetiredSubscriberStatsLog(
        client(redis),
        () => Infinity,
        T0 + 2_000,
      ),
    ).resolves.toMatchObject({ status: "removed" });
    expect(redis.scanCursors).toEqual([0, 0, 1]);
    expect(redis.hDelSizes).toEqual([1_000, 500, 5]);
  });

  it("counts every drain command against the per-run cap", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    // Every bucket holds a field, so each scan is followed by a delete.
    const redis = new BucketScanRedis(40, (field) => Number(field.slice(4)));
    await seedFields(redis, fieldNames(40));
    const zRemRangeByRank = vi.spyOn(redis, "zRemRangeByRank");
    const hScan = vi.spyOn(redis, "hScan");
    const hDel = vi.spyOn(redis, "hDel");

    await removeRetiredSubscriberStatsLog(client(redis));

    expect(
      zRemRangeByRank.mock.calls.length +
        hScan.mock.calls.length +
        hDel.mock.calls.length,
    ).toBe(retiredLogMaxBatchesPerRun);
  });

  it("keeps a reserve for the finishing calls when a delete crosses the cutoff", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(2, (field) => Number(field.slice(4)));
    await seedFields(redis, fieldNames(2));
    // A fake clock: each Redis call spends time from the run.
    let remaining = retiredLogFinishReserveMs + 1_700;
    const starts: Array<{ call: string; remaining: number }> = [];
    const cost: Record<string, number> = {
      zRemRangeByRank: 500,
      hScan: 500,
      hDel: 1_500,
    };
    for (const call of ["exists", "hGet", "get", "set", "del"].concat(
      Object.keys(cost),
    )) {
      const target = redis as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      const original = target[call]!.bind(redis);
      target[call] = async (...args: unknown[]) => {
        starts.push({ call, remaining });
        remaining -= cost[call] ?? 100;
        return original(...args);
      };
    }

    await expect(
      removeRetiredSubscriberStatsLog(client(redis), () => remaining, T0),
    ).resolves.toMatchObject({ status: "draining" });

    // The first delete starts above the reserve and ends below it.
    const hDel = starts.find((entry) => entry.call === "hDel");
    expect(hDel?.remaining).toBeGreaterThan(retiredLogFinishReserveMs);
    expect(hDel!.remaining - cost.hDel!).toBeLessThan(
      retiredLogFinishReserveMs,
    );
    // No drain command starts after that, and every call starts in time.
    expect(starts.filter((entry) => entry.call in cost)).toHaveLength(3);
    expect(starts.every((entry) => entry.remaining > 0)).toBe(true);
    expect(await savedState(redis)).toMatchObject({ hashCursor: 1 });
  });

  it("skips the final exists when the budget stops the run", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(1, () => 0);
    await seedFields(redis, ["t2_kept"]);
    const exists = vi.spyOn(redis, "exists");

    await expect(
      removeRetiredSubscriberStatsLog(client(redis), () => 0, T0 + 1_000),
    ).resolves.toMatchObject({ status: "draining" });

    expect(exists).toHaveBeenCalledOnce();
    expect(await savedState(redis)).toMatchObject({ hashCursor: 0, runs: 1 });
  });

  it("logs a repeat count and the first-seen time on every partial run", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(30, () => 29);
    await seedFields(redis, ["t2_last"]);

    await removeRetiredSubscriberStatsLog(
      client(redis),
      () => Infinity,
      T0 + 1_000,
    );
    await removeRetiredSubscriberStatsLog(
      client(redis),
      () => Infinity,
      T0 + 5_000,
    );

    const progress = info.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("subscriber_stats_drain_progress"));
    expect(progress).toHaveLength(2);
    expect(progress[1]).toContain('"repeatCount":2');
    expect(progress[1]).toContain(`"firstSeenAtMs":${T0 + 1_000}`);
  });

  it("restarts at cursor 0 and logs when the saved state is unreadable", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(1, () => 0);
    await seedFields(redis, ["t2_one"]);
    await redis.set(subscriberStatsDrainStateKey, "{not json");

    await expect(
      removeRetiredSubscriberStatsLog(client(redis)),
    ).resolves.toMatchObject({ status: "removed" });

    expect(redis.scanCursors).toEqual([0]);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      "subscriber_stats_drain_state_invalid",
    );
  });

  it("finishes when two runs overlap on the same saved cursor", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(12, (field) => Number(field.slice(4)));
    await seedFields(redis, fieldNames(12));

    await Promise.all([
      removeRetiredSubscriberStatsLog(client(redis)),
      removeRetiredSubscriberStatsLog(client(redis)),
    ]);
    for (let run = 0; run < 5 && (await retiredKeyCount(redis)) > 0; run += 1) {
      await removeRetiredSubscriberStatsLog(client(redis));
    }

    expect(await retiredKeyCount(redis)).toBe(0);
    expect(await redis.get(subscriberStatsDrainStateKey)).toBeUndefined();
  });

  it("retries a failed delete from the saved cursor", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const redis = new BucketScanRedis(3, (field) => Number(field.slice(4)));
    await seedFields(redis, fieldNames(3));
    vi.spyOn(redis, "hDel").mockRejectedValueOnce(new Error("redis down"));

    await expect(
      removeRetiredSubscriberStatsLog(client(redis)),
    ).rejects.toThrow("redis down");
    await expect(
      removeRetiredSubscriberStatsLog(client(redis)),
    ).resolves.toMatchObject({ status: "removed" });
    expect(await retiredKeyCount(redis)).toBe(0);
  });
});
