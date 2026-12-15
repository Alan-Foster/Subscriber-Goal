import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  reddit: {
    getPostById: vi.fn(),
    getSubredditInfoById: vi.fn(),
    getNewPosts: vi.fn(),
    getAppUser: vi.fn(),
    crosspost: vi.fn(),
  },
  redis: undefined as RedisClient | undefined,
}));
vi.mock("@devvit/web/server", () => ({
  reddit: hoisted.reddit,
  get redis() {
    return hoisted.redis;
  },
  context: {},
}));

import { processPendingCrossposts } from "./pending";
import {
  crosspostDeletionDueKey,
  crosspostListKey,
  getPendingCrosspost,
  listDuePendingCrossposts,
  storeCrosspostDeletionMarker,
  upsertPendingCrosspost,
  type PendingCrosspost,
} from "../data/crosspostData";
import { emptySummary } from "./summary";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";

const hub = "SubGoal";
const nowMs = Date.now();
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const maxDelayMs = 30 * minute;
const unavailable = new Error("14 UNAVAILABLE: upstream connect error");

const saved = (
  overrides: Partial<PendingCrosspost> = {},
): PendingCrosspost => ({
  revisionId: "rev_1",
  postId: "t3_source",
  goal: 10,
  firstSeenMs: nowMs - 2 * hour,
  nextAttemptMs: nowMs - 1,
  attemptCount: 2,
  lastError: "mapping write failed",
  status: "crosspost_reconciliation_pending",
  revisionDateMs: nowMs - hour,
  createdCrosspostId: "t3_mirror",
  reconciliationAttemptCount: 1,
  ...overrides,
});
const unsaved = (overrides: Partial<PendingCrosspost> = {}) => {
  const entry = saved({ status: "crosspost_retrying", ...overrides });
  delete entry.createdCrosspostId;
  delete entry.reconciliationAttemptCount;
  return entry;
};
const run = (atMs = nowMs) => ({
  appSettings: { promoSubreddit: hub } as never,
  summary: emptySummary(),
  nowMs: atMs,
  retryWindowMs: day,
  retryBaseDelayMs: minute,
  retryMaxDelayMs: maxDelayMs,
  hourlyHistoryKey: "crosspost_test_hourly",
  hourlyCreatedCount: 0,
  sourcePostFreshnessWindowMs: 3 * hour,
  revisionFreshnessWindowMs: 3 * hour,
  maxCrosspostsPerRun: 5,
  maxCrosspostsPerHour: 5,
});

describe("saved hub mirror reconciliation (R-W7-01)", () => {
  let redis: RedisClient;
  let lines: Array<{ level: string; event?: string; [key: string]: unknown }>;

  beforeEach(() => {
    vi.resetAllMocks();
    redis = new FakeRedisImpl() as unknown as RedisClient;
    hoisted.redis = redis;
    lines = [];
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        const json = /^\[crosspost\] (\{.*\})$/.exec(String(line))?.[1];
        if (json)
          lines.push({ level, ...(JSON.parse(json) as { event: string }) });
      });
    }
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_source",
      authorId: "t2_app",
      subredditId: "t5_source",
      subredditName: "Source",
      createdAt: new Date(nowMs - hour),
      nsfw: false,
    });
    hoisted.reddit.getSubredditInfoById.mockResolvedValue({ isNsfw: false });
    hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_app" });
    hoisted.reddit.crosspost.mockResolvedValue({ id: "t3_mirror" });
    hoisted.reddit.getNewPosts.mockReturnValue({ get: async () => [] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mapping = () => redis.hGet(crosspostListKey, "t3_source");
  const pending = () => getPendingCrosspost(redis, hub, "rev_1");
  const line = (event: string) => lines.filter((l) => l.event === event);
  // The mapping is written inside a transaction, which the fake runs against
  // its own methods, so the fault sits on the fake itself.
  const failMappingWrites = () => {
    const original = FakeRedisImpl.prototype.hSet;
    return vi
      .spyOn(FakeRedisImpl.prototype, "hSet")
      .mockImplementation(async function (this: FakeRedisImpl, key, fields) {
        if (key === crosspostListKey) throw unavailable;
        return original.call(this, key, fields);
      });
  };
  const failReads = (error: Error, matches: (key: string) => boolean) => {
    const original = FakeRedisImpl.prototype.hGet;
    return vi
      .spyOn(FakeRedisImpl.prototype, "hGet")
      .mockImplementation(async function (this: FakeRedisImpl, key, field) {
        if (matches(key)) throw error;
        return original.call(this, key, field);
      });
  };

  const blockers: Array<
    [string, Partial<PendingCrosspost>, (() => Promise<void> | void)?]
  > = [
    ["nothing blocks it", {}],
    ["the retry window has passed", { firstSeenMs: nowMs - 25 * hour }],
    ["the revision is too old", { revisionDateMs: nowMs - 4 * hour }],
    [
      "the source community is now NSFW",
      {},
      () => {
        hoisted.reddit.getSubredditInfoById.mockResolvedValue({ isNsfw: true });
      },
    ],
    [
      "the source post is gone",
      {},
      () => {
        hoisted.reddit.getPostById.mockRejectedValue(
          new Error("no post t3_source"),
        );
      },
    ],
    [
      "the source was crossposted recently",
      {},
      async () => {
        await redis.set("crosspostSourceCreateCooldown:t3_source", "1");
      },
    ],
  ];

  it.each(blockers)(
    "writes the mapping for an existing hub post when %s",
    async (_label, overrides, arrange) => {
      const entry = saved(overrides);
      await upsertPendingCrosspost(redis, hub, entry);
      await arrange?.();

      await processPendingCrossposts([entry], run());

      expect(await mapping()).toBe("t3_mirror");
      expect(await pending()).toBeUndefined();
      expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
      expect(line("crosspost_reconciliation_succeeded")).toHaveLength(1);
    },
  );

  it("writes the mapping when the run and hourly create caps are used up", async () => {
    await upsertPendingCrosspost(redis, hub, saved());
    await processPendingCrossposts([saved()], {
      ...run(),
      maxCrosspostsPerRun: 0,
      maxCrosspostsPerHour: 0,
    });
    expect(await mapping()).toBe("t3_mirror");
  });

  it.each(blockers.slice(2))(
    "still creates nothing for an entry without a hub post when %s",
    async (_label, overrides, arrange) => {
      const entry = unsaved(overrides);
      await upsertPendingCrosspost(redis, hub, entry);
      await arrange?.();

      await processPendingCrossposts([entry], run());

      expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
      expect(await mapping()).toBeUndefined();
    },
  );

  it("creates and maps once for a fresh entry without a hub post (positive control)", async () => {
    await upsertPendingCrosspost(redis, hub, unsaved());
    await processPendingCrossposts([unsaved()], run());
    expect(hoisted.reddit.crosspost).toHaveBeenCalledOnce();
    expect(await mapping()).toBe("t3_mirror");
  });

  it.each([
    ["inside", 2 * hour, "warn"],
    ["past", 25 * hour, "error"],
  ])(
    "keeps the hub post's ID when the mapping write fails %s the retry window, then maps it",
    async (_label, ageMs, level) => {
      const entry = saved({ firstSeenMs: nowMs - ageMs });
      await upsertPendingCrosspost(redis, hub, entry);
      const fault = failMappingWrites();
      const failed = run();

      await processPendingCrossposts([entry], failed);

      expect(failed.summary.crosspostsFailed).toBe(1);
      const kept = await pending();
      expect(kept).toMatchObject({
        createdCrosspostId: "t3_mirror",
        attemptCount: 3,
        reconciliationAttemptCount: 2,
        firstSeenMs: entry.firstSeenMs,
      });
      expect(kept!.nextAttemptMs).toBeGreaterThan(nowMs);
      if (level === "error")
        expect(kept!.nextAttemptMs).toBe(nowMs + maxDelayMs);
      expect(line("crosspost_reconciliation_failed")).toEqual([
        expect.objectContaining({
          level,
          crosspostId: "t3_mirror",
          attemptCount: 3,
          firstSeenMs: entry.firstSeenMs,
        }),
      ]);

      fault.mockRestore();
      const atMs = kept!.nextAttemptMs;
      const due = await listDuePendingCrossposts(redis, hub, { nowMs: atMs });
      await processPendingCrossposts(due, run(atMs));
      expect(await mapping()).toBe("t3_mirror");
      expect(await pending()).toBeUndefined();
      expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["keeps", 30 * day - 1, true],
    ["abandons", 30 * day, false],
  ])(
    "%s an unmappable hub post at the 30-day mapping retention boundary",
    async (_label, ageMs, kept) => {
      const entry = saved({ firstSeenMs: nowMs - ageMs });
      await upsertPendingCrosspost(redis, hub, entry);
      const fault = failMappingWrites();
      await processPendingCrossposts([entry], run());
      fault.mockRestore();

      expect(Boolean(await pending())).toBe(kept);
      expect(line("crosspost_reconciliation_abandoned")).toEqual(
        kept
          ? []
          : [
              expect.objectContaining({
                level: "error",
                crosspostId: "t3_mirror",
                attemptCount: 3,
                firstSeenMs: entry.firstSeenMs,
              }),
            ],
      );
    },
  );

  it("keeps the hub post's ID when Redis fails with text that looks like a permanent rejection", async () => {
    await upsertPendingCrosspost(redis, hub, saved());
    const fault = failReads(
      new Error("FORBIDDEN"),
      (key) => key === crosspostListKey,
    );
    await processPendingCrossposts([saved()], run());
    fault.mockRestore();
    expect(await pending()).toMatchObject({ createdCrosspostId: "t3_mirror" });
  });

  it("keeps the new hub post's ID when the deletion check right after the create fails", async () => {
    await upsertPendingCrosspost(redis, hub, unsaved());
    let failNext = false;
    let failures = 0;
    hoisted.reddit.crosspost.mockImplementation(async () => {
      failNext = true;
      return { id: "t3_mirror" };
    });
    const original = redis.hGet.bind(redis);
    vi.spyOn(redis, "hGet").mockImplementation(async (key, field) => {
      if (failNext && /deletion/i.test(key)) {
        failNext = false;
        failures += 1;
        throw unavailable;
      }
      return original(key, field);
    });
    const current = run();
    await processPendingCrossposts([unsaved()], current);
    expect(failures).toBe(1);
    expect(await mapping()).toBe("t3_mirror");
    expect(current.summary).toMatchObject({
      crosspostsCreated: 1,
      crosspostsFailed: 0,
    });
  });

  it.each([
    ["the same hub post", "t3_mirror", "info", "already_mapped"],
    ["another hub post", "t3_other", "warn", "already_mapped_to_other_mirror"],
  ])(
    "keeps an existing mapping to %s and ends the entry",
    async (_label, mapped, level, reason) => {
      await upsertPendingCrosspost(redis, hub, saved());
      await redis.hSet(crosspostListKey, { t3_source: mapped });
      await processPendingCrossposts([saved()], run());
      expect(await mapping()).toBe(mapped);
      expect(await pending()).toBeUndefined();
      expect(line("crosspost_attempt_skipped")).toEqual([
        expect.objectContaining({ level, reason }),
      ]);
    },
  );

  it("replaces a stored mapping that isn't a post ID", async () => {
    await upsertPendingCrosspost(redis, hub, saved());
    await redis.hSet(crosspostListKey, { t3_source: "garbage" });
    await processPendingCrossposts([saved()], run());
    expect(await mapping()).toBe("t3_mirror");
  });

  it("maps once when two runs finish the same entry together", async () => {
    await upsertPendingCrosspost(redis, hub, saved());
    await Promise.all([
      processPendingCrossposts([saved()], run()),
      processPendingCrossposts([saved()], run()),
    ]);
    expect(await mapping()).toBe("t3_mirror");
    expect(await pending()).toBeUndefined();
    expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
  });

  it.each([
    ["hands the hub post to deletion", saved(), "t3_mirror"],
    ["ends an entry that has no hub post", unsaved(), undefined],
  ])(
    "%s when the source was deleted, and logs it (R-W7-03)",
    async (_label, entry, mirrorId) => {
      await upsertPendingCrosspost(redis, hub, entry);
      await storeCrosspostDeletionMarker(redis, "t3_source", "rev_del", nowMs);

      await processPendingCrossposts([entry], run());

      expect(await mapping()).toBe(mirrorId);
      expect(await pending()).toBeUndefined();
      expect(
        (await redis.zScore(crosspostDeletionDueKey, "t3_source")) !==
          undefined,
      ).toBe(Boolean(mirrorId));
      expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
      const skipped = line("crosspost_attempt_skipped");
      expect(skipped).toHaveLength(1);
      expect(skipped[0]).toMatchObject({
        level: "info",
        reason: "deletion_marker_pending",
        revisionId: "rev_1",
      });
      expect(skipped[0]!.crosspostId).toBe(mirrorId);
    },
  );
});
