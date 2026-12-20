import { describe, expect, it } from "vitest";
import { rejectNilReplies } from "../testing/devvitTransaction";
import type { RedisClient } from "../types";
import {
  compareStatisticsValues,
  getStatisticsReport,
  recordStatisticsConfirmedJoin,
  recordStatisticsCtaClick,
  recordStatisticsJoinClick,
  recordStatisticsLoad,
  recordStatisticsPostJoinClick,
} from "./statisticsAnalytics";
import {
  countsKey,
  coverageKey,
  hourStart,
  type CoverageFamily,
} from "./statisticsKeys";

const createRedis = (clock = () => Date.UTC(2026, 10, 2, 12, 30)) => {
  const hashes = new Map<string, Record<string, string>>(),
    buffers = new Map<string, Buffer>(),
    strings = new Map<string, string>(),
    expirations = new Map<string, number>(),
    stringExpiryTimes = new Map<string, number>();
  const getString = (key: string) => {
    if ((stringExpiryTimes.get(key) ?? Infinity) <= clock()) {
      strings.delete(key);
      stringExpiryTimes.delete(key);
    }
    return strings.get(key);
  };
  const writeString = (key: string, value: string, expiration?: Date) => {
    strings.set(key, value);
    if (expiration) {
      const timestamp = expiration.getTime();
      stringExpiryTimes.set(key, timestamp);
      expirations.set(key, (timestamp - clock()) / 1000);
    } else {
      stringExpiryTimes.delete(key);
    }
  };
  const redis = {
    bitfield: async (
      key: string,
      op: string,
      _encoding: string,
      offset: number,
      value?: number,
    ) => {
      const byte = Math.floor(offset / 8),
        mask = 1 << (7 - (offset % 8)),
        existing = buffers.get(key) ?? Buffer.alloc(0);
      if (op === "get") {
        return [
          existing.length > byte && (existing[byte]! & mask) !== 0 ? 1 : 0,
        ];
      }
      const next =
          existing.length > byte
            ? Buffer.from(existing)
            : Buffer.concat([
                existing,
                Buffer.alloc(byte + 1 - existing.length),
              ]),
        previous = (next[byte]! & mask) === 0 ? 0 : 1;
      if (value === 1) next[byte] = next[byte]! | mask;
      buffers.set(key, next);
      return [previous];
    },
    expire: async (key: string, seconds: number) => {
      expirations.set(key, seconds);
    },
    set: async (
      key: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date },
    ) => {
      if (options?.nx && getString(key) !== undefined) return null;
      writeString(key, value, options?.expiration);
      return "OK";
    },
    get: async (key: string) => getString(key),
    hScan: async (key: string) => ({
      cursor: 0,
      fieldValues: Object.entries(await redis.hGetAll(key)).map(
        ([field, value]) => ({ field, value }),
      ),
    }),
    hDel: async (key: string, fields: string[]) => {
      const hash = hashes.get(key);
      if (hash) for (const field of fields) delete hash[field];
      return fields.length;
    },
    mGet: async (keys: string[]) => keys.map((key) => getString(key) ?? null),
    watch: async (...keys: string[]) => {
      const watched = new Map(keys.map((key) => [key, getString(key)]));
      const queued: Array<() => unknown> = [];
      return {
        multi: async () => undefined,
        discard: async () => undefined,
        unwatch: async () => undefined,
        watch: async (...more: string[]) => {
          for (const key of more)
            if (!watched.has(key)) watched.set(key, getString(key));
        },
        set: async (
          name: string,
          value: string,
          options?: { nx?: boolean; expiration?: Date },
        ) => {
          queued.push(() => redis.set(name, value, options));
        },
        hSet: async (name: string, values: Record<string, string>) => {
          queued.push(() => redis.hSet(name, values));
        },
        hIncrBy: async (name: string, field: string, amount: number) => {
          queued.push(() => redis.hIncrBy(name, field, amount));
        },
        expire: async (name: string, seconds: number) => {
          queued.push(() => redis.expire(name, seconds));
        },
        exec: async () => {
          if (queued.length === 0) return [];
          // Devvit 0.15.7 throws on a WATCH conflict instead of returning [].
          if ([...watched].some(([key, seen]) => getString(key) !== seen))
            throw new Error("2 UNKNOWN: redis: transaction failed");
          return rejectNilReplies(
            await Promise.all(queued.map((run) => run())),
          );
        },
      };
    },
    hIncrBy: async (key: string, field: string, amount: number) => {
      const hash = hashes.get(key) ?? {};
      const value = Number(hash[field] ?? 0) + amount;
      hash[field] = String(value);
      hashes.set(key, hash);
      return value;
    },
    hSet: async (key: string, values: Record<string, string>) => {
      const hash = hashes.get(key) ?? {};
      Object.assign(hash, values);
      hashes.set(key, hash);
      return Object.keys(values).length;
    },
    hGetAll: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    getBuffer: async (key: string) => {
      const value = buffers.get(key);
      return value ? Buffer.from(value) : undefined;
    },
  } as unknown as RedisClient;
  return { redis, hashes, buffers, strings, expirations };
};

describe("statistics analytics", () => {
  const now = Date.UTC(2026, 10, 2, 12, 30),
    id = (suffix: number) =>
      `10000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
  it("deduplicates retries and same-post sessions without storing raw identities", async () => {
    const store = createRedis();
    const load = (eventId: string, postId = "t3_one") =>
      recordStatisticsLoad(store.redis, {
        eventId,
        postId,
        visitorIdentity: "private-user",
        appTrackedSubscribed: false,
        exposure: "join",
        nowMs: now,
      });
    await expect(load(id(1))).resolves.toBe(true);
    await expect(load(id(1))).resolves.toBe(false);
    await expect(load(id(2))).resolves.toBe(true);
    await expect(load(id(3), "t3_two")).resolves.toBe(true);
    const report = await getStatisticsReport(
      store.redis,
      "ExampleSub",
      24,
      now,
    );
    expect(report.metrics.traffic.impressions.value).toBe(3);
    expect(report.metrics.traffic.viewingSessions.value).toBe(2);
    expect(
      JSON.stringify([
        ...store.hashes.entries(),
        ...store.buffers.keys(),
        ...store.strings.entries(),
      ]),
    ).not.toContain("private-user");
    expect([...store.strings.keys()].join()).not.toContain(id(1));
    expect(
      [...store.expirations.entries()]
        .filter(([key]) => !key.includes(":dedupe:"))
        .every(([, ttl]) => ttl === 2_592_000),
    ).toBe(true);
    expect(
      [...store.expirations.entries()]
        .filter(([key]) => key.includes(":dedupe:"))
        .map(([, ttl]) => ttl),
    ).toEqual([172_801, 172_801, 172_801]);
  });

  it("expires every hour's counters after 30 days", async () => {
    const store = createRedis();
    await recordStatisticsJoinClick(store.redis, {
      eventId: id(1),
      postId: "t3_one",
      nowMs: now,
    });
    expect(store.hashes.get(countsKey(hourStart(now)))).toEqual({
      join_clicks: "1",
    });
    expect(store.expirations.get(countsKey(hourStart(now)))).toBe(2_592_000);
  });
  it("counts the same visitor and post once per UTC hour", async () => {
    const store = createRedis();
    await recordStatisticsLoad(store.redis, {
      eventId: id(4),
      postId: "t3_one",
      visitorIdentity: "repeat-visitor",
      appTrackedSubscribed: false,
      exposure: "join",
      nowMs: now - 3_600_000,
    });
    await recordStatisticsLoad(store.redis, {
      eventId: id(5),
      postId: "t3_one",
      visitorIdentity: "repeat-visitor",
      appTrackedSubscribed: false,
      exposure: "join",
      nowMs: now,
    });
    await recordStatisticsLoad(store.redis, {
      eventId: id(6),
      postId: "t3_one",
      visitorIdentity: "repeat-visitor",
      appTrackedSubscribed: false,
      exposure: "join",
      nowMs: now,
    });

    const report = await getStatisticsReport(
      store.redis,
      "ExampleSub",
      24,
      now,
    );
    expect(report.metrics.traffic.impressions.value).toBe(3);
    expect(report.metrics.traffic.viewingSessions.value).toBe(2);
    expect(report.metrics.membership.joinEligibleSessions.value).toBe(2);
  });

  it("deduplicates the same event across a UTC midnight boundary", async () => {
    const store = createRedis();
    const beforeMidnight = Date.UTC(2026, 10, 2, 23, 59, 59);
    const afterMidnight = Date.UTC(2026, 10, 3, 0, 0, 1);
    const options = {
      eventId: id(7),
      postId: "t3_one",
      visitorIdentity: "midnight-visitor",
      appTrackedSubscribed: false,
      exposure: "join" as const,
    };
    await expect(
      recordStatisticsLoad(store.redis, {
        ...options,
        nowMs: beforeMidnight,
      }),
    ).resolves.toBe(true);
    await expect(
      recordStatisticsLoad(store.redis, {
        ...options,
        nowMs: afterMidnight,
      }),
    ).resolves.toBe(false);
  });

  it("expires at 48 hours from the accepted event without extending on retries", async () => {
    const firstEventAt = Date.UTC(2026, 10, 2);
    const windowMs = 48 * 3_600_000;
    let clock = firstEventAt;
    const store = createRedis(() => clock);
    const load = () =>
      recordStatisticsLoad(store.redis, {
        eventId: id(8),
        postId: "t3_one",
        appTrackedSubscribed: false,
        exposure: "none",
        nowMs: clock,
      });

    await expect(load()).resolves.toBe(true);
    clock += windowMs - 1;
    await expect(load()).resolves.toBe(false);
    clock += 1;
    const deliveries = await Promise.all(Array.from({ length: 20 }, load));
    expect(deliveries.filter(Boolean)).toEqual([true]);
    await expect(load()).resolves.toBe(false);
  });

  it("counts concurrent deliveries once per event type", async () => {
    const store = createRedis();
    const event = { eventId: id(9), postId: "t3_one", nowMs: now };
    const loads = await Promise.all(
      Array.from({ length: 20 }, () =>
        recordStatisticsLoad(store.redis, {
          ...event,
          appTrackedSubscribed: false,
          exposure: "none",
        }),
      ),
    );
    expect(loads.filter(Boolean)).toEqual([true]);
    await expect(recordStatisticsJoinClick(store.redis, event)).resolves.toBe(
      true,
    );
    await expect(recordStatisticsJoinClick(store.redis, event)).resolves.toBe(
      false,
    );
    await expect(
      recordStatisticsCtaClick(store.redis, {
        ...event,
        label: "Continue",
        kind: "secondary",
      }),
    ).resolves.toBe(true);
    expect([...store.hashes.values()]).toMatchObject([
      {
        loads_total: "1",
        join_clicks: "1",
        cta_clicks: "1",
      },
    ]);
  });

  it("keeps the first coverage hour when a concurrent first event conflicts (S12)", async () => {
    const store = createRedis();
    const record = (event: number, nowMs: number) =>
      recordStatisticsLoad(store.redis, {
        eventId: id(event),
        postId: "t3_one",
        appTrackedSubscribed: false,
        exposure: "none",
        nowMs,
      });
    const first = record(1, now);
    const second = record(2, now + 3_600_000);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);

    for (const family of ["traffic", "sessions", "ctr-invariants", "post-join"])
      expect(store.strings.get(coverageKey(family as CoverageFamily))).toBe(
        String(hourStart(now)),
      );
    expect(store.hashes.get(countsKey(hourStart(now)))?.loads_total).toBe("1");
    expect(
      store.hashes.get(countsKey(hourStart(now + 3_600_000)))?.loads_total,
    ).toBe("1");
  });

  it("renews coverage on every event and starts traffic only on a load", async () => {
    const store = createRedis();
    const click = (event: number) =>
      recordStatisticsJoinClick(store.redis, {
        eventId: id(event),
        postId: "t3_one",
        nowMs: now,
      });
    const clickKeys = (
      ["sessions", "ctr-invariants", "post-join"] as const
    ).map(coverageKey);
    await click(1);
    for (const key of clickKeys) store.expirations.set(key, 1);
    await click(2);

    for (const key of clickKeys)
      expect(store.expirations.get(key)).toBe(2_592_000);
    expect(store.strings.has(coverageKey("traffic"))).toBe(false);
    await recordStatisticsLoad(store.redis, {
      eventId: id(3),
      postId: "t3_one",
      appTrackedSubscribed: false,
      exposure: "none",
      nowMs: now,
    });
    expect(store.strings.get(coverageKey("traffic"))).toBe(
      String(hourStart(now)),
    );
  });

  it("counts every distinct load over three days at 10,000 events per day", async () => {
    let clock = Date.UTC(2026, 10, 2);
    const store = createRedis(() => clock);
    const eventsPerDay = 10_000;
    for (let day = 0; day < 3; day += 1) {
      let accepted = 0;
      for (let index = 0; index < eventsPerDay; index += 1) {
        if (
          await recordStatisticsLoad(store.redis, {
            eventId: id(100 + day * eventsPerDay + index),
            postId: "t3_one",
            appTrackedSubscribed: false,
            exposure: "none",
            nowMs: clock,
          })
        )
          accepted += 1;
      }
      expect(accepted).toBe(eventsPerDay);
      expect(
        store.hashes.get(`statistics:v1:counts:${clock}`)?.loads_total,
      ).toBe(String(eventsPerDay));
      clock += 24 * 3_600_000;
    }
  });

  it("tracks returning visitors, action families, unique sessions, and nullable rates", async () => {
    const store = createRedis(),
      { redis } = store;
    await recordStatisticsLoad(redis, {
      eventId: id(10),
      postId: "t3_goal",
      visitorIdentity: "returner",
      appTrackedSubscribed: false,
      exposure: "join",
      nowMs: now - 2 * 3_600_000,
    });
    await recordStatisticsLoad(redis, {
      eventId: id(11),
      postId: "t3_goal",
      visitorIdentity: "returner",
      appTrackedSubscribed: false,
      exposure: "join",
      nowMs: now,
    });
    await recordStatisticsLoad(redis, {
      eventId: id(12),
      postId: "t3_goal",
      visitorIdentity: "new",
      appTrackedSubscribed: false,
      exposure: "join",
      nowMs: now,
    });
    await recordStatisticsJoinClick(redis, {
      eventId: id(20),
      postId: "t3_goal",
      visitorIdentity: "returner",
      nowMs: now,
    });
    await recordStatisticsJoinClick(redis, {
      eventId: id(21),
      postId: "t3_goal",
      visitorIdentity: "returner",
      nowMs: now,
    });
    await recordStatisticsConfirmedJoin(redis, {
      attemptId: id(20),
      postId: "t3_goal",
      visitorIdentity: "returner",
      secondaryCtaEligible: true,
      nowMs: now,
    });
    await recordStatisticsCtaClick(redis, {
      eventId: id(40),
      postId: "t3_goal",
      visitorIdentity: "returner",
      label: "Discord",
      kind: "secondary",
      nowMs: now,
    });
    await recordStatisticsLoad(redis, {
      eventId: id(50),
      postId: "t3_cta",
      visitorIdentity: "new",
      appTrackedSubscribed: false,
      exposure: "cta_only",
      nowMs: now,
    });
    await recordStatisticsCtaClick(redis, {
      eventId: id(51),
      postId: "t3_cta",
      visitorIdentity: "new",
      label: "Read",
      kind: "cta_only",
      nowMs: now,
    });
    const report = await getStatisticsReport(redis, "ExampleSub", 24, now);
    expect(report.schemaVersion).toBe(2);
    expect(report.metrics.visitors.returning.value).toBe(1);
    expect(report.metrics.joins.clicks.value).toBe(2);
    expect(report.metrics.joins.uniqueClickSessions.value).toBe(1);
    expect(report.metrics.joins.clickSuccessRate.value).toBe(50);
    expect(report.metrics.joins.ctr.value).toBe(33.33);
    expect(report.metrics.ctas.clicks.value).toBe(1);
    expect(report.metrics.ctaOnly.clicks.value).toBe(1);
    expect(report.metrics.ctas.ctr.value).toBe(100);
    expect(report.metrics.ctaOnly.ctr.value).toBe(100);
    expect(report.metrics.interactions.ctr.value).toBeLessThanOrEqual(100);
    expect(report.metrics.ctas.byLabel[0]).toMatchObject({
      label: "Discord",
      clicks: { value: 1 },
      uniqueSessions: { value: 1 },
    });
  });

  it("repairs eligible denominators with validated interaction writes", async () => {
    const store = createRedis();
    await recordStatisticsJoinClick(store.redis, {
      eventId: id(60),
      postId: "t3_join",
      visitorIdentity: "joiner",
      nowMs: now,
    });
    await recordStatisticsCtaClick(store.redis, {
      eventId: id(61),
      postId: "t3_secondary",
      visitorIdentity: "subscriber",
      label: "Discord",
      kind: "secondary",
      nowMs: now,
    });
    await recordStatisticsCtaClick(store.redis, {
      eventId: id(62),
      postId: "t3_cta",
      visitorIdentity: "reader",
      label: "Read",
      kind: "cta_only",
      nowMs: now,
    });

    const report = await getStatisticsReport(
      store.redis,
      "ExampleSub",
      24,
      now,
    );
    expect(report.metrics.joins.ctr.value).toBe(100);
    expect(report.metrics.ctas.ctr.value).toBe(100);
    expect(report.metrics.ctaOnly.ctr.value).toBe(100);
    expect(report.metrics.interactions.ctr.value).toBe(100);
  });

  it("counts follow-up CTA exposure for viewers who have not joined", async () => {
    const store = createRedis();
    for (const [suffix, visitor] of [
      [70, "viewer-a"],
      [71, "viewer-b"],
    ] as const) {
      await recordStatisticsLoad(store.redis, {
        eventId: id(suffix),
        postId: "t3_goal",
        visitorIdentity: visitor,
        appTrackedSubscribed: false,
        exposure: "join_and_secondary_cta",
        nowMs: now,
      });
    }
    await recordStatisticsCtaClick(store.redis, {
      eventId: id(72),
      postId: "t3_goal",
      visitorIdentity: "viewer-a",
      label: "Discord",
      kind: "secondary",
      nowMs: now,
    });

    const report = await getStatisticsReport(
      store.redis,
      "ExampleSub",
      24,
      now,
    );
    expect(report.metrics.ctas.eligibleSessions.value).toBe(2);
    expect(report.metrics.ctas.uniqueClickSessions.value).toBe(1);
    expect(report.metrics.ctas.ctr.value).toBe(50);
    expect(report.metrics.membership.joinEligibleSessions.value).toBe(2);
    expect(report.metrics.joins.ctr.value).toBe(0);
    expect(report.methodology.formulas.secondaryCtaCtr).toContain(
      "signed-in viewers who have not joined",
    );
  });

  it("counts Post-join clicks apart from configured CTA clicks", async () => {
    const store = createRedis();
    const load = {
      postId: "t3_goal",
      appTrackedSubscribed: true,
      nowMs: now,
    };
    await recordStatisticsLoad(store.redis, {
      ...load,
      eventId: id(80),
      visitorIdentity: "active-goal",
      exposure: "secondary_and_post_join_cta",
    });
    await recordStatisticsLoad(store.redis, {
      ...load,
      eventId: id(81),
      visitorIdentity: "active-goal-no-click",
      exposure: "secondary_and_post_join_cta",
    });
    await recordStatisticsLoad(store.redis, {
      ...load,
      eventId: id(82),
      visitorIdentity: "completed-goal",
      exposure: "secondary_cta",
    });
    const click = {
      eventId: id(83),
      postId: "t3_goal",
      visitorIdentity: "active-goal",
      nowMs: now,
    };
    expect(await recordStatisticsPostJoinClick(store.redis, click)).toBe(true);
    expect(await recordStatisticsPostJoinClick(store.redis, click)).toBe(false);

    const { metrics } = await getStatisticsReport(
      store.redis,
      "ExampleSub",
      24,
      now,
    );
    expect(metrics.postJoin.clicks.value).toBe(1);
    expect(metrics.postJoin.uniqueClickSessions.value).toBe(1);
    expect(metrics.postJoin.eligibleSessions.value).toBe(2);
    expect(metrics.postJoin.ctr.value).toBe(50);
    expect(metrics.ctas.clicks.value).toBe(0);
    expect(metrics.ctas.uniqueClickSessions.value).toBe(0);
    expect(metrics.ctas.eligibleSessions.value).toBe(3);
    expect(metrics.ctas.byLabel).toEqual([]);
    expect(metrics.ctaOnly.clicks.value).toBe(0);
    expect(metrics.legacy.unclassifiedCtaClicks.value).toBe(0);
    expect(metrics.interactions.uniqueSessions.value).toBe(1);
    expect(metrics.interactions.eligibleSessions.value).toBe(3);
    expect(store.expirations.get(countsKey(hourStart(now)))).toBe(2_592_000);
  });

  it.each([true, false])(
    "marks a confirmed join as Post-join eligible only when offered: %s",
    async (postJoinCtaEligible) => {
      const { redis } = createRedis();
      await recordStatisticsConfirmedJoin(redis, {
        attemptId: id(84),
        postId: "t3_goal",
        visitorIdentity: "joiner",
        secondaryCtaEligible: true,
        postJoinCtaEligible,
        nowMs: now,
      });
      const { metrics } = await getStatisticsReport(
        redis,
        "ExampleSub",
        24,
        now,
      );
      expect(metrics.postJoin.eligibleSessions.value).toBe(
        postJoinCtaEligible ? 1 : 0,
      );
      expect(metrics.ctas.eligibleSessions.value).toBe(1);
    },
  );

  it("reports Post-join history from before the counter as unavailable", async () => {
    const { redis, strings } = createRedis();
    await recordStatisticsCtaClick(redis, {
      eventId: id(85),
      postId: "t3_goal",
      label: "Discord",
      kind: "secondary",
      nowMs: now - 24 * 3_600_000,
    });
    // An install upgraded today has older events but no Post-join coverage yet.
    strings.delete("statistics:v2:coverage:post-join");
    const before = await getStatisticsReport(redis, "ExampleSub", 24, now);
    expect(before.metrics.postJoin.clicks.value).toBeNull();
    expect(before.metrics.ctas.clicks.previousValue).toBe(1);

    await recordStatisticsPostJoinClick(redis, {
      eventId: id(86),
      postId: "t3_goal",
      nowMs: now,
    });
    const after = await getStatisticsReport(redis, "ExampleSub", 24, now);
    expect(after.metrics.postJoin.clicks).toMatchObject({
      value: 1,
      previousValue: null,
      comparisonStatus: "unavailable",
    });
    expect(after.coverage.postJoin.current.status).toBe("partial");
  });

  it.each([
    { began: "in the current period", hoursAgo: 1, compared: false },
    { began: "in the previous period", hoursAgo: 30, compared: false },
    { began: "before both periods", hoursAgo: 72, compared: true },
  ])(
    "compares interactions only when Post-join tracking began before both periods: $began",
    async ({ hoursAgo, compared }) => {
      const { redis, strings } = createRedis();
      const hour = 3_600_000;
      for (const [eventId, nowMs] of [
        [id(87), now - 72 * hour],
        [id(88), now - 24 * hour],
        [id(89), now],
      ] as const)
        await recordStatisticsCtaClick(redis, {
          eventId,
          postId: "t3_goal",
          visitorIdentity: "subscriber",
          label: "Discord",
          kind: "secondary",
          nowMs,
        });
      strings.set(
        "statistics:v2:coverage:post-join",
        String(hourStart(now) - hoursAgo * hour),
      );
      const { metrics } = await getStatisticsReport(
        redis,
        "ExampleSub",
        24,
        now,
      );
      const status = compared ? "unchanged" : "unavailable";
      for (const metric of [
        metrics.interactions.uniqueSessions,
        metrics.interactions.ctr,
      ]) {
        expect(metric.value).not.toBeNull();
        expect(metric.previousValue).not.toBeNull();
        expect(metric.comparisonStatus).toBe(status);
      }
      expect(metrics.interactions.eligibleSessions.comparisonStatus).toBe(
        "unchanged",
      );
      expect(metrics.ctas.ctr.comparisonStatus).toBe("unchanged");
    },
  );

  it("sums per-label CTA sessions across UTC hours", async () => {
    const store = createRedis();
    for (const [suffix, nowMs] of [
      [70, now - 3_600_000],
      [71, now],
    ] as const) {
      await recordStatisticsCtaClick(store.redis, {
        eventId: id(suffix),
        postId: "t3_goal",
        visitorIdentity: "same-subscriber",
        label: "Discord",
        kind: "secondary",
        nowMs,
      });
    }
    const report = await getStatisticsReport(
      store.redis,
      "ExampleSub",
      24,
      now,
    );
    expect(report.metrics.ctas.uniqueClickSessions.value).toBe(2);
    expect(report.metrics.ctas.eligibleSessions.value).toBe(2);
    expect(report.metrics.ctas.byLabel[0]?.uniqueSessions.value).toBe(2);
  });

  it("reports saturated bitmap buckets as unavailable", async () => {
    const store = createRedis();
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    store.buffers.set(
      `statistics:v2:sessions:all:${hour}`,
      Buffer.alloc(2_048, 0xff),
    );
    store.strings.set("statistics:v2:coverage:sessions", String(hour));

    const report = await getStatisticsReport(
      store.redis,
      "ExampleSub",
      24,
      now,
    );
    expect(report.metrics.traffic.viewingSessions.value).toBeNull();
  });

  it("represents unavailable comparisons and zero denominators explicitly", () => {
    expect(compareStatisticsValues(4, 0)).toMatchObject({
      value: 4,
      comparisonStatus: "new",
    });
    expect(compareStatisticsValues(null, null)).toEqual({
      value: null,
      previousValue: null,
      absoluteChange: null,
      percentChange: null,
      comparisonStatus: "unavailable",
    });
  });
});
