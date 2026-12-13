import { describe, expect, it, vi } from "vitest";
import { retirementTombstoneKey } from "./postRetirementState";
import { subscriberGoalsKey } from "./subGoalStorage";
import {
  getPersistedSubscriberGoalPostIds,
  getSubscriberGoalCandidatePostIds,
} from "./subscriberGoalCandidates";
import { subscriberGoalPostRegistryKey } from "./subscriberGoalPostRegistry";
import { processSubscriberGoalRegistryBackfill } from "./subscriberGoalRegistryBackfill";
import { subscriberGoalRegistryBackfillKey } from "./subscriberGoalRegistryBackfillState";

/**
 * Pages `hScan` two fields at a time (real Redis treats COUNT as a hint) and
 * fails EXEC the way Devvit 0.15.7 does when a watched key changed.
 */
class PagedRedis {
  hashes = new Map<string, Map<string, string>>();
  zsets = new Map<string, Map<string, number>>();
  strings = new Map<string, string>();
  versions = new Map<string, number>();
  scanFaults: number[] = [];
  /** Runs inside the next transaction, after the page is read. */
  beforeExec: Array<() => void> = [];
  hScanCursors: number[] = [];
  /** Runs once, right after the next registry read returns its snapshot. */
  afterRegistryRead: Array<() => void> = [];

  private bump(key: string): void {
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
  }

  async hGet(key: string, field: string): Promise<string | undefined> {
    return this.hashes.get(key)?.get(field);
  }

  async hSet(key: string, fields: Record<string, string>): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(fields)) hash.set(field, value);
    this.hashes.set(key, hash);
    this.bump(key);
  }

  async hScan(key: string, cursor: number) {
    this.hScanCursors.push(cursor);
    if (this.scanFaults.includes(this.hScanCursors.length))
      throw new Error("injected hScan fault");
    const rows = [...(this.hashes.get(key) ?? [])].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const end = cursor + 2;
    return {
      cursor: end >= rows.length ? 0 : end,
      fieldValues: rows
        .slice(cursor, end)
        .map(([field, value]) => ({ field, value })),
    };
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.zsets.get(key)?.get(member);
  }

  async zAdd(
    key: string,
    ...members: { member: string; score: number }[]
  ): Promise<void> {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    for (const { member, score } of members) zset.set(member, score);
    this.zsets.set(key, zset);
    this.bump(key);
  }

  // Like Redis, a ZREM that removes nothing does not touch the key, so it
  // does not fail a transaction that watches it.
  async zRem(key: string, members: string[]): Promise<void> {
    let removed = false;
    for (const member of members)
      removed = (this.zsets.get(key)?.delete(member) ?? false) || removed;
    if (removed) this.bump(key);
  }

  async zRange(key: string): Promise<{ member: string; score: number }[]> {
    const entries = [...(this.zsets.get(key) ?? [])].map(([member, score]) => ({
      member,
      score,
    }));
    if (key === subscriberGoalPostRegistryKey)
      this.afterRegistryRead.shift()?.();
    return entries;
  }

  async get(key: string): Promise<string | undefined> {
    return this.strings.get(key);
  }

  setString(key: string, value: string): void {
    this.strings.set(key, value);
    this.bump(key);
  }

  registered(): string[] {
    return [...(this.zsets.get(subscriberGoalPostRegistryKey)?.keys() ?? [])];
  }

  async watch(...initialKeys: string[]) {
    const keys = [...initialKeys];
    const seen = keys.map((key) => this.versions.get(key) ?? 0);
    const queued: Array<() => Promise<void>> = [];
    return {
      watch: async (...more: string[]) => {
        for (const key of more) {
          keys.push(key);
          seen.push(this.versions.get(key) ?? 0);
        }
      },
      multi: async () => {},
      zAdd: async (
        key: string,
        ...members: { member: string; score: number }[]
      ) => {
        queued.push(() => this.zAdd(key, ...members));
      },
      hSet: async (key: string, fields: Record<string, string>) => {
        queued.push(() => this.hSet(key, fields));
      },
      exec: async () => {
        this.beforeExec.shift()?.();
        if (
          keys.some(
            (key, index) => (this.versions.get(key) ?? 0) !== seen[index],
          )
        )
          throw new Error("2 UNKNOWN: redis: transaction failed");
        for (const run of queued) await run();
        return queued.map(() => "OK");
      },
      discard: async () => {},
      unwatch: async () => {},
    };
  }
}

function seedGoals(redis: PagedRedis): void {
  redis.hashes.set(
    subscriberGoalsKey,
    new Map([
      ["t3_legacy_goal", "1000"],
      ["t3_legacy_tiny_post_height", "tiny"],
      ["t3_registered_goal", "500"],
      ["t3_retired_goal", "800"],
      ["t3_zero_goal", "0"],
      ["t3_legacy_goal_header_text", "Hello"],
    ]),
  );
  redis.zsets.set(
    subscriberGoalPostRegistryKey,
    new Map([["t3_registered", 1_700_000_000_000]]),
  );
  redis.strings.set(retirementTombstoneKey("t3_retired"), "deleted");
}

const always = () => true;

describe("processSubscriberGoalRegistryBackfill (#357)", () => {
  it("registers stored goal posts the registry is missing, then lets request paths stop scanning", async () => {
    const redis = new PagedRedis();
    seedGoals(redis);
    const hScan = vi.spyOn(redis, "hScan");

    await expect(
      getPersistedSubscriberGoalPostIds(redis as never),
    ).resolves.toEqual(
      expect.arrayContaining(["t3_legacy", "t3_legacy_tiny", "t3_registered"]),
    );
    hScan.mockClear();

    const first = await processSubscriberGoalRegistryBackfill(
      redis as never,
      always,
    );
    const second = await processSubscriberGoalRegistryBackfill(
      redis as never,
      always,
    );

    expect(first).toMatchObject({ pages: 5, status: "running" });
    expect(second).toMatchObject({ status: "complete", registered: 0 });
    expect(redis.registered().sort()).toEqual([
      "t3_legacy",
      "t3_legacy_tiny",
      "t3_registered",
    ]);
    // The existing entry keeps its creation-time score.
    expect(
      redis.zsets.get(subscriberGoalPostRegistryKey)?.get("t3_registered"),
    ).toBe(1_700_000_000_000);
    await expect(
      processSubscriberGoalRegistryBackfill(redis as never, always),
    ).resolves.toEqual({ skipped: "complete" });

    hScan.mockClear();
    await expect(
      getPersistedSubscriberGoalPostIds(redis as never),
    ).resolves.toEqual([]);
    expect(hScan).not.toHaveBeenCalled();
  });

  it("resumes from the saved cursor when a run stops early", async () => {
    const redis = new PagedRedis();
    seedGoals(redis);
    // Time runs out once the first page has committed.
    await processSubscriberGoalRegistryBackfill(
      redis as never,
      () => !redis.hashes.has(subscriberGoalRegistryBackfillKey),
    );
    expect(
      redis.hashes.get(subscriberGoalRegistryBackfillKey)?.get("cursor"),
    ).toBe("2");

    redis.hScanCursors = [];
    await processSubscriberGoalRegistryBackfill(redis as never, always);
    expect(redis.hScanCursors[0]).toBe(2);
  });

  it("keeps the last committed cursor when a page fails, and the next run continues from it", async () => {
    const redis = new PagedRedis();
    seedGoals(redis);
    redis.scanFaults = [2];

    await expect(
      processSubscriberGoalRegistryBackfill(redis as never, always),
    ).rejects.toThrow("injected hScan fault");
    expect(
      redis.hashes.get(subscriberGoalRegistryBackfillKey)?.get("cursor"),
    ).toBe("2");

    redis.scanFaults = [];
    redis.hScanCursors = [];
    for (let run = 0; run < 3; run += 1)
      await processSubscriberGoalRegistryBackfill(redis as never, always);
    expect(redis.hScanCursors[0]).toBe(2);
    expect(
      redis.hashes.get(subscriberGoalRegistryBackfillKey)?.get("status"),
    ).toBe("complete");
    expect(redis.registered().sort()).toEqual([
      "t3_legacy",
      "t3_legacy_tiny",
      "t3_registered",
    ]);
  });

  it("does not register a post retired while its page was being read", async () => {
    const redis = new PagedRedis();
    redis.hashes.set(subscriberGoalsKey, new Map([["t3_racing_goal", "100"]]));
    redis.beforeExec.push(() => {
      // Retirement writes its tombstone, deletes the goal data, then removes
      // the registry entry. The post was never registered, so only the
      // tombstone write can conflict with the page.
      redis.setString(retirementTombstoneKey("t3_racing"), "deleted");
      redis.hashes.get(subscriberGoalsKey)?.delete("t3_racing_goal");
      void redis.zRem(subscriberGoalPostRegistryKey, ["t3_racing"]);
    });

    await processSubscriberGoalRegistryBackfill(redis as never, always);

    expect(redis.registered()).toEqual([]);
  });

  it("gives up after three conflicting attempts without moving the cursor", async () => {
    const redis = new PagedRedis();
    seedGoals(redis);
    for (let attempt = 0; attempt < 3; attempt += 1)
      redis.beforeExec.push(() => {
        void redis.zAdd(subscriberGoalPostRegistryKey, {
          member: `t3_new_${attempt}`,
          score: 1,
        });
      });

    await expect(
      processSubscriberGoalRegistryBackfill(redis as never, always),
    ).rejects.toThrow("subscriber_goal_registry_backfill_conflict");
    expect(redis.hashes.get(subscriberGoalRegistryBackfillKey)).toBeUndefined();
  });

  it("lets two overlapping runs finish with each post registered once", async () => {
    const redis = new PagedRedis();
    seedGoals(redis);

    const results = await Promise.allSettled([
      processSubscriberGoalRegistryBackfill(redis as never, always),
      processSubscriberGoalRegistryBackfill(redis as never, always),
    ]);
    for (let run = 0; run < 4; run += 1)
      await processSubscriberGoalRegistryBackfill(redis as never, always);

    expect(results.some(({ status }) => status === "fulfilled")).toBe(true);
    expect(redis.registered().sort()).toEqual([
      "t3_legacy",
      "t3_legacy_tiny",
      "t3_registered",
    ]);
    expect(
      redis.hashes.get(subscriberGoalRegistryBackfillKey)?.get("status"),
    ).toBe("complete");
  });

  it("stops a page without reading memberships once the deadline passes during its scan", async () => {
    const redis = new PagedRedis();
    seedGoals(redis);
    const zScore = vi.spyOn(redis, "zScore");
    let calls = 0;
    // The run's loop check and the page's start check pass; the deadline has
    // passed by the time the scan returns.
    const hasTime = () => calls++ < 2;

    await expect(
      processSubscriberGoalRegistryBackfill(redis as never, hasTime),
    ).resolves.toMatchObject({ pages: 0, status: "running" });

    expect(redis.hScanCursors).toEqual([0]);
    expect(zScore).not.toHaveBeenCalled();
    expect(redis.hashes.get(subscriberGoalRegistryBackfillKey)).toBeUndefined();
    expect(redis.registered()).toEqual(["t3_registered"]);
  });

  it("does not retry a conflicting page after the deadline", async () => {
    const redis = new PagedRedis();
    seedGoals(redis);
    let open = true;
    redis.beforeExec.push(() => {
      open = false;
      void redis.zAdd(subscriberGoalPostRegistryKey, {
        member: "t3_other",
        score: 1,
      });
    });

    await processSubscriberGoalRegistryBackfill(redis as never, () => open);

    expect(redis.hScanCursors).toEqual([0]);
    expect(redis.hashes.get(subscriberGoalRegistryBackfillKey)).toBeUndefined();
  });

  it("keeps a legacy post when the backfill completes between the candidate reads", async () => {
    const redis = new PagedRedis();
    redis.hashes.set(subscriberGoalsKey, new Map([["t3_legacy_goal", "100"]]));
    redis.afterRegistryRead.push(() => {
      redis.zsets.set(
        subscriberGoalPostRegistryKey,
        new Map([["t3_legacy", 0]]),
      );
      redis.hashes.set(
        subscriberGoalRegistryBackfillKey,
        new Map([["status", "complete"]]),
      );
    });

    await expect(
      getSubscriberGoalCandidatePostIds(redis as never),
    ).resolves.toContain("t3_legacy");
  });
});
