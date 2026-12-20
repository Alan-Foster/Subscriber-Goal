import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getLastKnownSubscriberCount,
  getUtcDayStartMs,
  observeDailySubscriberCount,
  readDailySubscriberGrowth,
  subscriberDailyStatsKey,
  subscriberDailyStatsVersion,
} from "./subscriberDailyStats";
import { diagnosticLines } from "../testing/diagnosticLines";

class InMemoryRedis {
  private hashes = new Map<string, Map<string, string>>();

  async hGet(key: string, field: string): Promise<string | undefined> {
    return this.hashes.get(key)?.get(field);
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.hashes.get(key)?.entries() ?? []);
  }

  async hSet(key: string, fields: Record<string, string>): Promise<number> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    let added = 0;
    for (const [field, value] of Object.entries(fields)) {
      if (!hash.has(field)) added += 1;
      hash.set(field, value);
    }
    this.hashes.set(key, hash);
    return added;
  }

  async hSetNX(key: string, field: string, value: string): Promise<number> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    if (hash.has(field)) return 0;
    hash.set(field, value);
    this.hashes.set(key, hash);
    return 1;
  }

  async hDel(key: string, fields: string[]): Promise<void> {
    const hash = this.hashes.get(key);
    fields.forEach((field) => hash?.delete(field));
  }
}

const asRedis = (redis: InMemoryRedis) =>
  redis as unknown as Parameters<typeof observeDailySubscriberCount>[0];

describe("subscriberDailyStats", () => {
  it("reads the newest valid last-known count from summary and retained fields", async () => {
    const redis = new InMemoryRedis();
    await redis.hSet(subscriberDailyStatsKey, {
      latestSubscribers: "invalid",
      baselineSubscribers: "50",
      "latest:100": "60",
      "baseline:200": "70",
      "recoveredBaseline:200": "71",
      "latest:200": "72",
    });

    await expect(getLastKnownSubscriberCount(asRedis(redis))).resolves.toBe(72);
  });

  it("prefers a valid summarized latest count", async () => {
    const redis = new InMemoryRedis();
    await redis.hSet(subscriberDailyStatsKey, {
      latestSubscribers: "80",
      "latest:200": "72",
    });

    await expect(getLastKnownSubscriberCount(asRedis(redis))).resolves.toBe(80);
  });

  it("returns null when no retained subscriber count is trustworthy", async () => {
    const redis = new InMemoryRedis();
    await redis.hSet(subscriberDailyStatsKey, {
      latestSubscribers: "NaN",
      baselineSubscribers: "-1",
      "latest:200": "12.5",
    });

    await expect(
      getLastKnownSubscriberCount(asRedis(redis)),
    ).resolves.toBeNull();
  });

  it("never stores a 0 count (#541)", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);

    await expect(
      observeDailySubscriberCount(asRedis(redis), 0, { nowMs }),
    ).rejects.toThrow("Invalid subscriber count: 0");
    await expect(redis.hGetAll(subscriberDailyStatsKey)).resolves.toEqual({});
  });

  it("ignores a 0 stored by an older version instead of reporting it as growth (#541)", async () => {
    const today = Date.UTC(2026, 7, 31);
    const yesterday = Date.UTC(2026, 7, 30);
    const redis = new InMemoryRedis();
    await redis.hSet(subscriberDailyStatsKey, {
      latestSubscribers: "0",
      baselineSubscribers: "0",
      [`baseline:${yesterday}`]: "0",
      [`latest:${yesterday}`]: "49990",
      [`baseline:${today}`]: "0",
    });

    await expect(getLastKnownSubscriberCount(asRedis(redis))).resolves.toBe(
      49_990,
    );
    await expect(
      observeDailySubscriberCount(asRedis(redis), 50_000, { nowMs: today + 1 }),
    ).resolves.toMatchObject({
      newSubscribersToday: 0,
      newSubscribersThisWeek: 0,
    });
    await expect(
      observeDailySubscriberCount(asRedis(redis), 50_010, { nowMs: today + 2 }),
    ).resolves.toMatchObject({ newSubscribersToday: 10 });
  });

  it("reads growth without changing the stored readings (#541)", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);
    await observeDailySubscriberCount(asRedis(redis), 1_000, { nowMs });
    await observeDailySubscriberCount(asRedis(redis), 1_020, { nowMs });
    const before = await redis.hGetAll(subscriberDailyStatsKey);

    await expect(
      readDailySubscriberGrowth(asRedis(redis), 1_020, nowMs + 1),
    ).resolves.toEqual({ count: 20, period: "today" });
    await expect(
      readDailySubscriberGrowth(asRedis(new InMemoryRedis()), 0, nowMs),
    ).resolves.toEqual({ count: 1, period: "week" });
    await expect(redis.hGetAll(subscriberDailyStatsKey)).resolves.toEqual(
      before,
    );
  });

  it("uses the first observation as the UTC-day baseline", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);

    expect(getUtcDayStartMs(nowMs)).toBe(Date.UTC(2026, 7, 31));
    await expect(
      observeDailySubscriberCount(asRedis(redis), 1_000, { nowMs }),
    ).resolves.toMatchObject({
      baselineSubscribers: 1_000,
      latestSubscribers: 1_000,
      newSubscribersToday: 0,
      newSubscribersThisWeek: 0,
      growth: { count: 1, period: "week" },
    });
    await expect(
      observeDailySubscriberCount(asRedis(redis), 1_025, { nowMs: nowMs + 1 }),
    ).resolves.toMatchObject({
      baselineSubscribers: 1_000,
      latestSubscribers: 1_025,
      newSubscribersToday: 25,
      newSubscribersThisWeek: 25,
      growth: { count: 25, period: "today" },
    });
    await expect(redis.hGetAll(subscriberDailyStatsKey)).resolves.toMatchObject(
      {
        version: subscriberDailyStatsVersion,
        utcDayStartMs: String(Date.UTC(2026, 7, 31)),
        baselineSubscribers: "1000",
        latestSubscribers: "1025",
        observedAtMs: String(nowMs + 1),
      },
    );
  });

  it("establishes a new baseline at exactly UTC midnight", async () => {
    const redis = new InMemoryRedis();
    const beforeMidnight = Date.UTC(2026, 7, 31, 23, 59, 59, 999);
    const midnight = Date.UTC(2026, 8, 1);

    await observeDailySubscriberCount(asRedis(redis), 500, {
      nowMs: beforeMidnight,
    });
    await expect(
      observeDailySubscriberCount(asRedis(redis), 507, { nowMs: midnight }),
    ).resolves.toMatchObject({
      utcDayStartMs: midnight,
      baselineSubscribers: 507,
      newSubscribersToday: 0,
    });
  });

  it("clamps losses and supports the subscribe response's optimistic count", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);
    await observeDailySubscriberCount(asRedis(redis), 100, { nowMs });

    await expect(
      observeDailySubscriberCount(asRedis(redis), 98, { nowMs: nowMs + 1 }),
    ).resolves.toMatchObject({ newSubscribersToday: 0 });
    await expect(
      observeDailySubscriberCount(asRedis(redis), 104, {
        nowMs: nowMs + 2,
        displayedSubscribers: 105,
      }),
    ).resolves.toMatchObject({
      latestSubscribers: 104,
      newSubscribersToday: 5,
    });
  });

  it("recovers a malformed baseline", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);
    await redis.hSet(subscriberDailyStatsKey, {
      [`baseline:${getUtcDayStartMs(nowMs)}`]: "not-a-number",
    });

    await expect(
      observeDailySubscriberCount(asRedis(redis), 700, { nowMs }),
    ).resolves.toMatchObject({
      baselineSubscribers: 700,
      newSubscribersToday: 0,
    });
  });

  it("repairs a day whose recovery baseline is a 0 from an older version, once (#541)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);
    const day = getUtcDayStartMs(nowMs);
    await redis.hSet(subscriberDailyStatsKey, {
      [`baseline:${day}`]: "not-a-number",
      [`recoveredBaseline:${day}`]: "0",
    });

    const first = await Promise.all([
      observeDailySubscriberCount(asRedis(redis), 700, { nowMs }),
      observeDailySubscriberCount(asRedis(redis), 701, { nowMs }),
    ]);
    const [baseline] = first.map((value) => value.baselineSubscribers);
    expect(first.map((value) => value.baselineSubscribers)).toEqual([
      baseline,
      baseline,
    ]);
    expect([700, 701]).toContain(baseline);
    await expect(
      observeDailySubscriberCount(asRedis(redis), baseline! + 10, { nowMs }),
    ).resolves.toMatchObject({
      baselineSubscribers: baseline,
      newSubscribersToday: 10,
    });
    expect(diagnosticLines(warn, "subscriber_baseline_recovered")).toHaveLength(
      1,
    );

    // The repaired field is pruned with the rest of its day.
    await observeDailySubscriberCount(asRedis(redis), 800, {
      nowMs: nowMs + 8 * 24 * 60 * 60 * 1000,
    });
    expect(
      Object.keys(await redis.hGetAll(subscriberDailyStatsKey)).filter((key) =>
        key.endsWith(String(day)),
      ),
    ).toEqual([]);
  });

  it("keeps a usable recovery baseline (#541)", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);
    const day = getUtcDayStartMs(nowMs);
    await redis.hSet(subscriberDailyStatsKey, {
      [`baseline:${day}`]: "not-a-number",
      [`recoveredBaseline:${day}`]: "690",
    });

    await expect(
      observeDailySubscriberCount(asRedis(redis), 700, { nowMs }),
    ).resolves.toMatchObject({
      baselineSubscribers: 690,
      newSubscribersToday: 10,
    });
  });

  it("uses one recovery baseline across concurrent malformed-state repairs", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);
    await redis.hSet(subscriberDailyStatsKey, {
      [`baseline:${getUtcDayStartMs(nowMs)}`]: "not-a-number",
    });

    const observations = await Promise.all([
      observeDailySubscriberCount(asRedis(redis), 700, { nowMs }),
      observeDailySubscriberCount(asRedis(redis), 701, { nowMs }),
    ]);

    expect(
      new Set(observations.map((value) => value.baselineSubscribers)).size,
    ).toBe(1);
  });

  it("keeps one baseline across concurrent observations", async () => {
    const redis = new InMemoryRedis();
    const nowMs = Date.UTC(2026, 7, 31, 12);
    const observations = await Promise.all([
      observeDailySubscriberCount(asRedis(redis), 800, { nowMs }),
      observeDailySubscriberCount(asRedis(redis), 801, { nowMs }),
    ]);

    expect(
      new Set(observations.map((value) => value.baselineSubscribers)).size,
    ).toBe(1);
  });

  it("shows weekly growth below seven and switches to today at seven", async () => {
    const redis = new InMemoryRedis();
    const firstDay = Date.UTC(2026, 7, 26);
    let subscribers = 1_000;

    for (let offset = 0; offset < 6; offset += 1) {
      const day = firstDay + offset * 24 * 60 * 60 * 1000;
      await observeDailySubscriberCount(asRedis(redis), subscribers, {
        nowMs: day,
      });
      subscribers += 1;
      const observation = await observeDailySubscriberCount(
        asRedis(redis),
        subscribers,
        { nowMs: day + 1 },
      );
      expect(observation.growth).toEqual({
        count: offset + 1,
        period: "week",
      });
    }

    const seventhDay = firstDay + 6 * 24 * 60 * 60 * 1000;
    await observeDailySubscriberCount(asRedis(redis), subscribers, {
      nowMs: seventhDay,
    });
    subscribers += 1;
    await expect(
      observeDailySubscriberCount(asRedis(redis), subscribers, {
        nowMs: seventhDay + 1,
      }),
    ).resolves.toMatchObject({
      newSubscribersToday: 1,
      newSubscribersThisWeek: 7,
      growth: { count: 1, period: "today" },
    });
  });

  it("uses the minimum daily value when the week is active but today is flat", async () => {
    const redis = new InMemoryRedis();
    const yesterday = Date.UTC(2026, 7, 31);
    await observeDailySubscriberCount(asRedis(redis), 100, {
      nowMs: yesterday,
    });
    await observeDailySubscriberCount(asRedis(redis), 107, {
      nowMs: yesterday + 1,
    });

    await expect(
      observeDailySubscriberCount(asRedis(redis), 107, {
        nowMs: yesterday + 24 * 60 * 60 * 1000,
      }),
    ).resolves.toMatchObject({
      newSubscribersToday: 0,
      newSubscribersThisWeek: 7,
      growth: { count: 1, period: "today" },
    });
  });

  it("infers legacy completed-day growth from the following baseline", async () => {
    const redis = new InMemoryRedis();
    const today = Date.UTC(2026, 8, 1);
    const yesterday = today - 24 * 60 * 60 * 1000;
    await redis.hSet(subscriberDailyStatsKey, {
      [`baseline:${yesterday}`]: "200",
      [`baseline:${today}`]: "204",
    });

    await expect(
      observeDailySubscriberCount(asRedis(redis), 204, { nowMs: today + 1 }),
    ).resolves.toMatchObject({
      newSubscribersThisWeek: 4,
      growth: { count: 4, period: "week" },
    });
  });

  it("prunes daily fields older than the eight retained buckets", async () => {
    const redis = new InMemoryRedis();
    const today = Date.UTC(2026, 8, 1);
    const expiredDay = today - 8 * 24 * 60 * 60 * 1000;
    await redis.hSet(subscriberDailyStatsKey, {
      [`baseline:${expiredDay}`]: "100",
      [`latest:${expiredDay}`]: "101",
    });

    await observeDailySubscriberCount(asRedis(redis), 200, { nowMs: today });

    await expect(
      redis.hGetAll(subscriberDailyStatsKey),
    ).resolves.not.toHaveProperty(`baseline:${expiredDay}`);
    await expect(
      redis.hGetAll(subscriberDailyStatsKey),
    ).resolves.not.toHaveProperty(`latest:${expiredDay}`);
  });
});

describe("14A daily baseline recovery and logs", () => {
  const day = Date.UTC(2026, 7, 31);
  const hour = 60 * 60 * 1000;
  const silence = (level: "info" | "warn") =>
    vi.spyOn(console, level).mockImplementation(() => undefined);
  let info: ReturnType<typeof silence>;
  let warn: ReturnType<typeof silence>;
  beforeEach(() => {
    info = silence("info");
    warn = silence("warn");
  });
  afterEach(() => vi.restoreAllMocks());
  const observe = (redis: InMemoryRedis, count: number, nowMs: number) =>
    observeDailySubscriberCount(asRedis(redis), count, { nowMs });
  const lateLines = () => diagnosticLines(info, "subscriber_baseline_set");
  const repairLines = () =>
    diagnosticLines(warn, "subscriber_baseline_recovered");

  it("keeps the original baseline when a retry follows a failed summary write", async () => {
    const redis = new InMemoryRedis();
    vi.spyOn(redis, "hSet").mockRejectedValueOnce(new Error("unavailable"));
    await expect(observe(redis, 100, day)).rejects.toThrow("unavailable");
    await expect(observe(redis, 104, day + 1)).resolves.toMatchObject({
      baselineSubscribers: 100,
      newSubscribersToday: 4,
    });
  });

  it("logs a baseline set more than an hour after midnight, once", async () => {
    const redis = new InMemoryRedis();
    await Promise.all([
      observe(redis, 100, day + hour + 1),
      observe(redis, 101, day + hour + 1),
    ]);
    await observe(redis, 102, day + 2 * hour);
    expect(lateLines()).toEqual([
      expect.objectContaining({ day: "2026-08-31", lateByMs: hour + 1 }),
    ]);
  });

  it("stays quiet when the first observation is within the hour", async () => {
    await observe(new InMemoryRedis(), 100, day + hour);
    expect(lateLines()).toEqual([]);
    expect(repairLines()).toEqual([]);
  });

  it("logs a repaired baseline once", async () => {
    const redis = new InMemoryRedis();
    await redis.hSet(subscriberDailyStatsKey, { [`baseline:${day}`]: "bad" });
    await Promise.all([observe(redis, 100, day), observe(redis, 101, day)]);
    await observe(redis, 102, day + 1);
    expect(repairLines()).toEqual([
      expect.objectContaining({ day: "2026-08-31" }),
    ]);
  });

  it("preserves the baseline when one concurrent observation fails to write", async () => {
    const redis = new InMemoryRedis();
    const originalHSet = redis.hSet.bind(redis);
    let calls = 0;
    vi.spyOn(redis, "hSet").mockImplementation(async (key, fields) => {
      calls += 1;
      if (calls === 1) throw new Error("transient write failure");
      return originalHSet(key, fields);
    });
    const results = await Promise.allSettled([
      observe(redis, 100, day),
      observe(redis, 105, day + 1),
    ]);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const followUp = await observe(redis, 108, day + 2);
    expect(followUp.baselineSubscribers).toBe(100);
    expect(followUp.newSubscribersToday).toBe(8);
  });
});
