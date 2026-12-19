import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SubscriberErasureTimeoutError } from "./subscriberErasureDeadline";
import { subscriberTrackingUsernameToUserIdKey } from "./subscriberTrackingKeys";
import {
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "./subGoalData";
import { subscriberTrackingGenerationKey } from "./subscriberTrackingKeys";
import {
  getSubscriberStats,
  isTrackedSubscriber,
  subscriberStatsErasedUserIdsKey,
  subscriberStatsByUserIdKey,
  subscriberStatusByUserIdKey,
  subscriberStatsLegacyMembersByUserIdKey,
  subscriberStatsKey,
  subscriberStatsUsernameToUserIdKey,
  untrackSubscriberById,
  untrackSubscriberByUsername,
} from "./subscriberStats";
import {
  removeRetiredSubscriberStatsLog,
  subscriberStatsMigrationStateKey,
  subscriberStatsMigrationVersion,
} from "./subscriberStatsRemoval";

type ZEntry = { member: string; score: number };

class InMemoryRedis {
  private strings = new Map<string, string>();
  private hashes = new Map<string, Map<string, string>>();
  private sortedSets = new Map<string, Map<string, number>>();
  zRangeCalls = 0;
  scannedKeys: string[] = [];

  async get(key: string): Promise<string | undefined> {
    return this.strings.get(key);
  }

  async set(key: string, value: string): Promise<void> {
    this.strings.set(key, value);
  }

  async watch() {
    const queued: (() => Promise<unknown>)[] = [];
    return {
      multi: async () => {},
      unwatch: async () => {},
      set: async (key: string, value: string) => {
        queued.push(() => this.set(key, value));
      },
      hSet: async (key: string, fields: Record<string, string>) => {
        queued.push(() => this.hSet(key, fields));
      },
      hDel: async (key: string, fields: string[]) => {
        queued.push(() => this.hDel(key, fields));
      },
      zRem: async (key: string, members: string[]) => {
        queued.push(() => this.zRem(key, members));
      },
      exec: async () => {
        const results = [];
        for (const action of queued) results.push(await action());
        return results;
      },
    };
  }

  async hSet(key: string, fields: Record<string, string>): Promise<number> {
    const current = this.hashes.get(key) ?? new Map<string, string>();
    let added = 0;
    for (const [field, value] of Object.entries(fields)) {
      if (!current.has(field)) {
        added += 1;
      }
      current.set(field, value);
    }
    this.hashes.set(key, current);
    return added;
  }

  async hGet(key: string, field: string): Promise<string | undefined> {
    return this.hashes.get(key)?.get(field);
  }

  async hMGet(key: string, fields: string[]): Promise<(string | null)[]> {
    return fields.map((field) => this.hashes.get(key)?.get(field) ?? null);
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    const map = this.hashes.get(key) ?? new Map<string, string>();
    return Object.fromEntries(map.entries());
  }

  async hScan(key: string): Promise<{
    cursor: number;
    fieldValues: { field: string; value: string }[];
  }> {
    this.scannedKeys.push(key);
    return {
      cursor: 0,
      fieldValues: [...(this.hashes.get(key) ?? [])].map(([field, value]) => ({
        field,
        value,
      })),
    };
  }

  async hDel(key: string, fields: string[]): Promise<void> {
    const map = this.hashes.get(key);
    if (!map) {
      return;
    }
    for (const field of fields) {
      map.delete(field);
    }
  }

  async exists(...keys: string[]): Promise<number> {
    return keys.filter(
      (key) =>
        this.strings.has(key) ||
        (this.hashes.get(key)?.size ?? 0) > 0 ||
        (this.sortedSets.get(key)?.size ?? 0) > 0,
    ).length;
  }

  async hLen(key: string): Promise<number> {
    return this.hashes.get(key)?.size ?? 0;
  }

  async zAdd(key: string, ...entries: ZEntry[]): Promise<number> {
    const current = this.sortedSets.get(key) ?? new Map<string, number>();
    let added = 0;
    for (const entry of entries) {
      if (!current.has(entry.member)) {
        added += 1;
      }
      current.set(entry.member, entry.score);
    }
    this.sortedSets.set(key, current);
    return added;
  }

  async zRange(
    key: string,
    start: number,
    end: number,
    options?: { by: "score" | "lex" | "rank" },
  ): Promise<ZEntry[]> {
    this.zRangeCalls += 1;
    const sorted = this.sortedEntries(key);
    if (options?.by === "score") {
      return sorted.filter(
        (entry) => entry.score >= start && entry.score <= end,
      );
    }
    const normalizedEnd = end < 0 ? sorted.length - 1 : end;
    return sorted.slice(start, normalizedEnd + 1);
  }

  async zScan(
    key: string,
    cursor: number,
    _pattern?: string,
    count = 10,
  ): Promise<{ cursor: number; members: ZEntry[] }> {
    this.scannedKeys.push(key);
    const sorted = this.sortedEntries(key);
    const members = sorted.slice(cursor, cursor + count);
    const nextCursor =
      cursor + members.length >= sorted.length ? 0 : cursor + members.length;
    return { cursor: nextCursor, members };
  }

  async zCard(key: string): Promise<number> {
    return this.sortedSets.get(key)?.size ?? 0;
  }

  async zRem(key: string, members: string[]): Promise<void> {
    const current = this.sortedSets.get(key);
    if (!current) {
      return;
    }
    for (const member of members) {
      current.delete(member);
    }
  }

  // Used by the retired-log drain (#387).
  async zRemRangeByRank(
    key: string,
    start: number,
    stop: number,
  ): Promise<number> {
    const ranked = this.sortedEntries(key).slice(start, stop + 1);
    await this.zRem(
      key,
      ranked.map((entry) => entry.member),
    );
    return ranked.length;
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) {
      this.strings.delete(key);
      this.hashes.delete(key);
      this.sortedSets.delete(key);
    }
  }

  private sortedEntries(key: string): ZEntry[] {
    const current = this.sortedSets.get(key) ?? new Map<string, number>();
    return [...current.entries()]
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
  }
}

describe("subscriberStats direct lookup", () => {
  let redis: InMemoryRedis;

  beforeEach(async () => {
    redis = new InMemoryRedis();
    // These cases model an install whose index migration completed; the
    // incomplete case is covered in "erasure before the retired log is gone".
    await redis.hSet(subscriberStatsMigrationStateKey, {
      version: subscriberStatsMigrationVersion,
      status: "complete",
    });
  });

  it("returns indexed stats from the user-id hash", async () => {
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_user: "t2_user:TestUser:123:456",
    });

    await expect(
      getSubscriberStats(
        redis as unknown as Parameters<typeof getSubscriberStats>[0],
        "t2_user",
      ),
    ).resolves.toEqual({
      id: "t2_user",
      username: "TestUser",
      subscribers: 123,
      timestamp: 456,
    });
    expect(redis.zRangeCalls).toBe(0);
  });

  it("reads anonymous subscriber status without profile or legacy data", async () => {
    await redis.hSet(subscriberStatusByUserIdKey, { t2_tiny: "1" });
    expect(await redis.hGet(subscriberStatusByUserIdKey, "t2_tiny")).toBe("1");
    expect(
      await redis.hGet(subscriberStatsByUserIdKey, "t2_tiny"),
    ).toBeUndefined();
    expect(await redis.zCard(subscriberStatsKey)).toBe(0);
    await expect(
      isTrackedSubscriber(
        redis as unknown as Parameters<typeof isTrackedSubscriber>[0],
        "t2_tiny",
      ),
    ).resolves.toBe(true);
  });

  it("does not scan legacy subscriber_stats when the hash is missing", async () => {
    await redis.zAdd(subscriberStatsKey, {
      member: "t2_user:TestUser:123",
      score: 456,
    });

    await expect(
      getSubscriberStats(
        redis as unknown as Parameters<typeof getSubscriberStats>[0],
        "t2_user",
      ),
    ).resolves.toBeUndefined();
    expect(redis.zRangeCalls).toBe(0);
  });

  it("returns undefined for malformed indexed records", async () => {
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_user: "bad-record",
    });

    await expect(
      getSubscriberStats(
        redis as unknown as Parameters<typeof getSubscriberStats>[0],
        "t2_user",
      ),
    ).resolves.toBeUndefined();
    expect(redis.zRangeCalls).toBe(0);
  });

  it("completely purges by user id without writing a tombstone", async () => {
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_user: "t2_user:TestUser:124:1000",
    });
    await redis.hSet(subscriberStatusByUserIdKey, { t2_user: "1" });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, {
      testuser: "t2_user",
    });
    await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
      t2_user: JSON.stringify(["t2_user:TestUser:124", "t2_user:OldName:100"]),
    });
    await redis.zAdd(subscriberStatsKey, {
      member: "t2_user:TestUser:124",
      score: 1_000,
    });
    await redis.zAdd(subscriberStatsKey, {
      member: "t2_user:OldName:100",
      score: 900,
    });
    await redis.hSet(subscriberStatsErasedUserIdsKey, {
      t2_user: "2000",
    });
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      testuser: JSON.stringify(["t3_post"]),
    });
    await redis.hSet(subscriberGoalsKey, {
      t3_post_recent_subscriber: "TestUser",
    });

    await expect(
      untrackSubscriberById(
        redis as unknown as Parameters<typeof untrackSubscriberById>[0],
        "t2_user",
      ),
    ).resolves.toEqual({ status: "complete", userIds: ["t2_user"] });

    expect(
      await redis.hGet(subscriberStatsByUserIdKey, "t2_user"),
    ).toBeUndefined();
    expect(
      await redis.hGet(subscriberStatusByUserIdKey, "t2_user"),
    ).toBeUndefined();
    expect(
      await redis.hGet(subscriberStatsUsernameToUserIdKey, "testuser"),
    ).toBeUndefined();
    expect(
      await redis.hGet(subscriberStatsLegacyMembersByUserIdKey, "t2_user"),
    ).toBeUndefined();
    expect(
      await redis.hGet(subscriberStatsErasedUserIdsKey, "t2_user"),
    ).toBeUndefined();
    expect(await redis.zCard(subscriberStatsKey)).toBe(0);
    expect(
      await redis.hGet(recentSubscriberPostsByUsernameKey, "testuser"),
    ).toBeUndefined();
    expect(
      await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
    ).toBe("");
    expect(redis.zRangeCalls).toBe(0);
  });

  it("purges marker-only Tiny subscribers by user id", async () => {
    await redis.hSet(subscriberStatusByUserIdKey, { t2_tiny: "1" });

    // Sweep 09A (D18): with no username from the caller or a stats record,
    // legacy recent-subscriber entries can't be checked, so the result is
    // partial. The marker is still purged.
    await expect(
      untrackSubscriberById(
        redis as unknown as Parameters<typeof untrackSubscriberById>[0],
        "t2_tiny",
      ),
    ).resolves.toEqual({
      status: "partial",
      userIds: ["t2_tiny"],
      reason: "username_unknown",
      usernameUnknown: true,
    });

    expect(
      await redis.hGet(subscriberStatusByUserIdKey, "t2_tiny"),
    ).toBeUndefined();
  });

  it("erases an old-format subscriber with only a legacy member entry", async () => {
    // This install completed the retired user_id_hash_v1 migration.
    await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
      t2_legacy: JSON.stringify(["t2_legacy:TestUser:100"]),
    });
    await redis.zAdd(
      subscriberStatsKey,
      { member: "t2_legacy:TestUser:100", score: 900 },
      { member: "t2_other:TestUser:101", score: 950 },
    );

    await expect(
      untrackSubscriberById(
        redis as unknown as Parameters<typeof untrackSubscriberById>[0],
        "t2_legacy",
      ),
    ).resolves.toEqual({ status: "complete", userIds: ["t2_legacy"] });

    expect(await redis.zRange(subscriberStatsKey, 0, -1)).toEqual([
      { member: "t2_other:TestUser:101", score: 950 },
    ]);
  });

  it("erases by username through the username index and returns partial when missing", async () => {
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_user: "t2_user:TestUser:124:1000",
    });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, {
      testuser: "t2_user",
    });

    await expect(
      untrackSubscriberByUsername(
        redis as unknown as Parameters<typeof untrackSubscriberByUsername>[0],
        "TestUser",
      ),
    ).resolves.toEqual({ status: "complete", userIds: ["t2_user"] });
    await expect(
      untrackSubscriberByUsername(
        redis as unknown as Parameters<typeof untrackSubscriberByUsername>[0],
        "MissingUser",
      ),
    ).resolves.toEqual({
      status: "partial",
      userIds: [],
      reason: "user_not_found",
    });
    expect(redis.zRangeCalls).toBe(0);
  });

  it.each(["username index", "user-id index", "legacy member index"])(
    "invalidates tracking when recovering an ID from the %s",
    async (source) => {
      const generationKey = subscriberTrackingGenerationKey("t2_user");
      await redis.set(generationKey, "before-erasure");
      if (source === "username index") {
        await redis.hSet(subscriberStatsUsernameToUserIdKey, {
          testuser: "t2_user",
        });
      }
      if (source !== "username index") {
        // Found through the recent-subscriber username index (#357).
        await redis.hSet(recentSubscriberPostsByUsernameKey, {
          testuser: JSON.stringify(["t3_post"]),
        });
        await redis.hSet(subscriberGoalsKey, {
          t3_post_recent_subscriber: "TestUser",
          t3_post_recent_subscriber_order_v1: JSON.stringify({
            timestamp: 1000,
            operationId: "op",
            userId: "t2_user",
            erasureGeneration: "before-erasure",
          }),
        });
      }
      if (source !== "legacy member index") {
        await redis.hSet(subscriberStatsByUserIdKey, {
          t2_user: "t2_user:TestUser:124:1000",
        });
      } else {
        await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
          t2_user: JSON.stringify(["t2_user:TestUser:124"]),
        });
        await redis.zAdd(subscriberStatsKey, {
          member: "t2_user:TestUser:124",
          score: 1000,
        });
      }
      await expect(
        untrackSubscriberByUsername(
          redis as unknown as Parameters<typeof untrackSubscriberByUsername>[0],
          "tEsTuSeR",
        ),
      ).resolves.toEqual({ status: "complete", userIds: ["t2_user"] });
      expect(await redis.get(generationKey)).not.toBe("before-erasure");
      expect(
        await redis.hGet(subscriberStatsByUserIdKey, "t2_user"),
      ).toBeUndefined();
      expect(await redis.zCard(subscriberStatsKey)).toBe(0);
    },
  );

  it("clears a legacy tombstone during erasure", async () => {
    await redis.hSet(subscriberStatsErasedUserIdsKey, {
      t2_user: "2000",
    });

    await untrackSubscriberById(
      redis as unknown as Parameters<typeof untrackSubscriberById>[0],
      "t2_user",
      "TestUser",
    );

    expect(
      await redis.hGet(subscriberStatsErasedUserIdsKey, "t2_user"),
    ).toBeUndefined();
  });

  it("erases one user among 50,000 subscribers without reading the whole lists (#357)", async () => {
    for (let index = 0; index < 50_000; index += 1) {
      await redis.zAdd(subscriberStatsKey, {
        member: `t2_other${index}:Other${index}:100`,
        score: index,
      });
      await redis.hSet(subscriberStatsByUserIdKey, {
        [`t2_other${index}`]: `t2_other${index}:Other${index}:100:${index}`,
      });
      await redis.hSet(subscriberTrackingUsernameToUserIdKey, {
        [`other${index}`]: JSON.stringify({ userId: `t2_other${index}` }),
      });
    }
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_user: "t2_user:TestUser:124:1000",
    });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, {
      testuser: "t2_user",
    });
    await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
      t2_user: JSON.stringify(["t2_user:TestUser:124"]),
    });
    await redis.zAdd(subscriberStatsKey, {
      member: "t2_user:TestUser:124",
      score: 1_000,
    });

    await expect(
      untrackSubscriberByUsername(
        redis as unknown as Parameters<typeof untrackSubscriberByUsername>[0],
        "TestUser",
      ),
    ).resolves.toEqual({ status: "complete", userIds: ["t2_user"] });

    expect(redis.scannedKeys).not.toContain(subscriberStatsKey);
    expect(redis.scannedKeys).not.toContain(subscriberStatsByUserIdKey);
    expect(redis.scannedKeys).not.toContain(
      subscriberTrackingUsernameToUserIdKey,
    );
    expect(redis.zRangeCalls).toBe(0);
    expect(await redis.zCard(subscriberStatsKey)).toBe(50_000);
    expect(
      await redis.hGet(subscriberStatsByUserIdKey, "t2_user"),
    ).toBeUndefined();
  });

  it("stops an erasure at its 5 s budget with the lookup indexes kept, then finishes it on the next submission (#357)", async () => {
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_user: "t2_user:TestUser:124:1000",
    });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, {
      testuser: "t2_user",
    });
    await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
      t2_user: JSON.stringify(["t2_user:TestUser:124"]),
    });
    await redis.zAdd(subscriberStatsKey, {
      member: "t2_user:TestUser:124",
      score: 1_000,
    });
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => now.mockRestore());
    const hGet = redis.hGet.bind(redis);
    // The first keyed read is slow enough to use up the whole budget.
    let slow = true;
    redis.hGet = async (key: string, field: string) => {
      if (slow && key === subscriberStatsByUserIdKey) {
        slow = false;
        clock += 5_000;
      }
      return hGet(key, field);
    };

    await expect(
      untrackSubscriberById(
        redis as unknown as Parameters<typeof untrackSubscriberById>[0],
        "t2_user",
        "TestUser",
      ),
    ).rejects.toBeInstanceOf(SubscriberErasureTimeoutError);
    expect(
      await redis.hGet(subscriberStatsUsernameToUserIdKey, "testuser"),
    ).toBe("t2_user");

    await expect(
      untrackSubscriberByUsername(
        redis as unknown as Parameters<typeof untrackSubscriberByUsername>[0],
        "TestUser",
      ),
    ).resolves.toEqual({ status: "complete", userIds: ["t2_user"] });
    expect(await redis.zCard(subscriberStatsKey)).toBe(0);
    expect(
      await redis.hGet(subscriberStatsUsernameToUserIdKey, "testuser"),
    ).toBeUndefined();
  });
});

// #387: on an install whose index migration never completed, the retired log
// may hold entries no index points to, so erasure cannot report success.
describe("erasure before the retired log is gone (#387)", () => {
  let redis: InMemoryRedis;
  const asClient = () =>
    redis as unknown as Parameters<typeof untrackSubscriberById>[0];

  beforeEach(async () => {
    redis = new InMemoryRedis();
    await redis.hSet(subscriberStatsByUserIdKey, {
      t2_user: "t2_user:TestUser:124:1000",
    });
    await redis.hSet(subscriberStatsUsernameToUserIdKey, {
      testuser: "t2_user",
    });
    // A member written before the per-user index existed, never backfilled.
    await redis.zAdd(subscriberStatsKey, {
      member: "t2_user:OldName:50",
      score: 500,
    });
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
    "reports partial by user id while the state is %s",
    async (_label, fields: Record<string, string>) => {
      if (Object.keys(fields).length > 0) {
        await redis.hSet(subscriberStatsMigrationStateKey, fields);
      }
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());

      await expect(
        untrackSubscriberById(asClient(), "t2_user"),
      ).resolves.toEqual({
        status: "partial",
        userIds: ["t2_user"],
        reason: "legacy_log_pending",
      });
      expect(
        warn.mock.calls.some((call) =>
          String(call[0]).includes("subscriber_erasure_legacy_log_pending"),
        ),
      ).toBe(true);
      // The keyed erasure still ran.
      expect(
        await redis.hGet(subscriberStatsByUserIdKey, "t2_user"),
      ).toBeUndefined();
    },
  );

  it("reports partial when the completeness check fails", async () => {
    await redis.hSet(subscriberStatsMigrationStateKey, {
      version: subscriberStatsMigrationVersion,
      status: "complete",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const exists = vi
      .spyOn(redis, "exists")
      .mockRejectedValueOnce(new Error("redis down"));
    onTestFinished(() => exists.mockRestore());

    await expect(
      untrackSubscriberById(asClient(), "t2_user"),
    ).resolves.toMatchObject({
      status: "partial",
      reason: "legacy_log_pending",
    });
  });

  it("reports complete once the retired log is gone", async () => {
    await redis.zRem(subscriberStatsKey, ["t2_user:OldName:50"]);

    await expect(untrackSubscriberById(asClient(), "t2_user")).resolves.toEqual(
      {
        status: "complete",
        userIds: ["t2_user"],
      },
    );
  });

  it("keeps a nested partial result on the username fallback", async () => {
    await redis.hDel(subscriberStatsUsernameToUserIdKey, ["testuser"]);
    // Found through the recent-subscriber username index (#357).
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      testuser: JSON.stringify(["t3_post"]),
    });
    await redis.hSet(subscriberGoalsKey, {
      t3_post_recent_subscriber: "TestUser",
      t3_post_recent_subscriber_order_v1: JSON.stringify({
        timestamp: 1000,
        operationId: "op",
        userId: "t2_user",
        erasureGeneration: "g",
      }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    await expect(
      untrackSubscriberByUsername(asClient(), "TestUser"),
    ).resolves.toEqual({
      status: "partial",
      userIds: ["t2_user"],
      reason: "legacy_log_pending",
    });
  });

  it("reports the retired log, not a missing user, when a username has no index", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    await expect(
      untrackSubscriberByUsername(asClient(), "OldName"),
    ).resolves.toEqual({
      status: "partial",
      userIds: [],
      reason: "legacy_log_pending",
    });
    expect(
      warn.mock.calls.some((call) =>
        String(call[0]).includes("subscriber_erasure_legacy_log_pending"),
      ),
    ).toBe(true);
  });

  it("stays partial through a failed drain and completes once the log is gone", async () => {
    for (let index = 0; index < 1_500; index += 1) {
      await redis.zAdd(subscriberStatsKey, {
        member: `t2_m${index}:User${index}:1`,
        score: index,
      });
    }
    await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
      t2_m0: JSON.stringify(["t2_m0:User0:1"]),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    // A username, so this test sees only the retired-log outcome (09A).
    const erase = () => untrackSubscriberById(asClient(), "t2_user", "User");

    await expect(erase()).resolves.toMatchObject({ status: "partial" });

    const zRemRangeByRank = vi
      .spyOn(redis, "zRemRangeByRank")
      .mockRejectedValueOnce(new Error("redis down"));
    onTestFinished(() => zRemRangeByRank.mockRestore());
    await expect(removeRetiredSubscriberStatsLog(asClient())).rejects.toThrow(
      "redis down",
    );
    await expect(erase()).resolves.toMatchObject({
      status: "partial",
      reason: "legacy_log_pending",
    });

    await expect(
      removeRetiredSubscriberStatsLog(asClient()),
    ).resolves.toMatchObject({ status: "removed" });
    await expect(erase()).resolves.toEqual({
      status: "complete",
      userIds: ["t2_user"],
    });
  });

  it("reports usernameUnknown alongside legacy_log_pending when no username is available (#514)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    await expect(
      untrackSubscriberById(asClient(), "t2_unknown"),
    ).resolves.toEqual({
      status: "partial",
      userIds: ["t2_unknown"],
      reason: "legacy_log_pending",
      usernameUnknown: true,
    });
    await expect(
      untrackSubscriberById(asClient(), "t2_unknown", "KnownUser"),
    ).resolves.toEqual({
      status: "partial",
      userIds: ["t2_unknown"],
      reason: "legacy_log_pending",
    });
  });
});
