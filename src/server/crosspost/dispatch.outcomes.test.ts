import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  reddit: {
    getWikiPageRevisions: vi.fn(),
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
  context: { subredditName: "SubGoal" },
}));

import { processCrosspostDispatchQueue } from "./dispatch";
import {
  crosspostWikiPages,
  getPendingCrosspost,
  upsertPendingCrosspost,
} from "../data/crosspostData";
import type { ServerAppSettings } from "../settings";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";

const minute = 60_000;
const hour = 60 * minute;
const start = Date.parse("2026-12-15T12:00:00Z");
// Literal keys: stored data on the live hub uses these strings.
const byRevisionKey = "crosspostPendingByRevision:subgoal";
const byTimeKey = "crosspostPendingByTime:subgoal";
const degradedKey = "crosspostRetryDegradedCount";
const unavailable = new Error("14 UNAVAILABLE: upstream connect error");

const settings: ServerAppSettings = {
  promoSubreddit: "SubGoal",
  crosspostAuthoritySubreddit: "SubGoal",
  crosspostMaxSourcePostAgeMinutes: 180,
  crosspostIngestionEnabled: true,
  crosspostMaxRevisionAgeMinutes: 180,
  maxCrosspostsPerRun: 5,
  maxCrosspostsPerHour: 30,
  crosspostRetryWindowMinutes: 1440,
  crosspostRetryBaseDelaySeconds: 60,
  crosspostRetryMaxDelayMinutes: 30,
  crosspostPendingBatchSize: 25,
};

type Line = { level: string; event?: string; [key: string]: unknown };

describe("hub crosspost dispatch outcomes (11A)", () => {
  let redis: RedisClient;
  let revisions: Array<{ id: string; reason: string; date: Date }>;
  let lines: Line[];

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    redis = new FakeRedisImpl() as unknown as RedisClient;
    hoisted.redis = redis;
    revisions = [];
    lines = [];
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        const json = /^\[[\w:-]+\] (\{.*\})$/.exec(String(line))?.[1];
        if (json) lines.push({ level, ...(JSON.parse(json) as object) });
      });
    }
    hoisted.reddit.getWikiPageRevisions.mockImplementation(
      ({ page }: { page: string }) => ({
        get: async () => (page === crosspostWikiPages.newPost ? revisions : []),
      }),
    );
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      authorId: "t2_app",
      subredditId: "t5_source",
      subredditName: "Source",
      createdAt: new Date(start - minute),
      nsfw: false,
    }));
    hoisted.reddit.getSubredditInfoById.mockResolvedValue({ isNsfw: false });
    hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_app" });
    hoisted.reddit.getNewPosts.mockReturnValue({
      hasMore: false,
      get: async () => [],
      async *[Symbol.asyncIterator]() {
        // empty listing
      },
    });
    hoisted.reddit.crosspost.mockImplementation(
      async ({ postId }: { postId: string }) => ({ id: `${postId}_mirror` }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const announce = (name: string) =>
    revisions.push({
      id: `rev_${name}`,
      reason: `Post t3_${name} with goal 10`,
      date: new Date(),
    });
  const tick = (overrides: Partial<ServerAppSettings> = {}) =>
    processCrosspostDispatchQueue(
      { ...settings, ...overrides },
      "scheduler_posts_updater",
    );
  const mapping = (name: string) => redis.hGet("crosspostList", `t3_${name}`);
  const pending = (name: string) =>
    getPendingCrosspost(redis, "SubGoal", `rev_${name}`);
  const line = (event: string) => lines.filter((l) => l.event === event);
  const creates = () => hoisted.reddit.crosspost.mock.calls.length;

  it("creates and maps a new goal once across repeated ticks", async () => {
    announce("a");
    expect(await tick()).toMatchObject({
      status: "success",
      crosspostsCreated: 1,
    });
    expect(await mapping("a")).toBe("t3_a_mirror");
    vi.setSystemTime(start + minute);
    expect(await tick()).toMatchObject({
      status: "success",
      crosspostsCreated: 0,
    });
    expect(creates()).toBe(1);
    // Nothing is left to clean up.
    expect(await redis.hGet(byRevisionKey, "rev_a")).toBeUndefined();
    expect(await redis.zCard(byTimeKey)).toBe(0);
  });

  it("reports partial, with the attempt and first-seen time, when every create fails (R-W7-03)", async () => {
    hoisted.reddit.crosspost.mockRejectedValue(unavailable);
    announce("a");
    expect(await tick()).toMatchObject({
      status: "partial",
      crosspostsFailed: 1,
    });
    vi.setSystemTime((await pending("a"))!.nextAttemptMs);
    expect((await tick()).status).toBe("partial");

    const failures = line("crosspost_attempt_failed").filter(
      (l) => l.reason === "crosspost_processing_failed",
    );
    expect(
      failures.map((l) => [l.level, l.attemptCount, l.firstSeenMs]),
    ).toEqual([
      ["error", 1, start],
      ["error", 2, start],
    ]);
  });

  it("warns after three failing runs in a row and clears the count on a clean run", async () => {
    hoisted.reddit.crosspost.mockRejectedValue(unavailable);
    for (let i = 1; i <= 3; i += 1) {
      vi.setSystemTime(start + i * minute);
      announce(`p${i}`);
      await tick();
      expect(line("crosspost_retry_degraded")).toHaveLength(i === 3 ? 1 : 0);
    }
    expect(await redis.get(degradedKey)).toBe("3");
    await redis.del(byRevisionKey, byTimeKey);
    vi.setSystemTime(start + 4 * minute);
    expect((await tick()).status).toBe("success");
    expect(Number((await redis.get(degradedKey)) ?? 0)).toBe(0);
  });

  it("stops reporting partial for a source that always fails once its retry window ends", async () => {
    hoisted.reddit.crosspost.mockRejectedValue(new Error("upstream timeout"));
    announce("a");
    const short = { crosspostRetryWindowMinutes: 5 };
    expect((await tick(short)).status).toBe("partial");
    vi.setSystemTime(start + 5 * minute);
    await tick(short);
    expect(await pending("a")).toBeUndefined();
    vi.setSystemTime(start + 6 * minute);
    expect((await tick(short)).status).toBe("success");
  });

  it("reports partial when a create succeeds but its mapping can't be saved, then maps it without a second post", async () => {
    announce("a");
    const original = FakeRedisImpl.prototype.hSet;
    const fault = vi
      .spyOn(FakeRedisImpl.prototype, "hSet")
      .mockImplementation(async function (this: FakeRedisImpl, key, fields) {
        if (key === "crosspostList") throw unavailable;
        return original.call(this, key, fields);
      });
    expect(await tick()).toMatchObject({
      status: "partial",
      crosspostPersistenceFailedAfterCreate: 1,
    });
    fault.mockRestore();

    vi.setSystemTime((await pending("a"))!.nextAttemptMs);
    expect((await tick()).status).toBe("success");
    expect(await mapping("a")).toBe("t3_a_mirror");
    expect(creates()).toBe(1);
  });

  it("adopts the hub post when Reddit accepted the create but the answer was lost", async () => {
    announce("a");
    hoisted.reddit.crosspost.mockImplementation(async () => {
      hoisted.reddit.getNewPosts.mockReturnValue({
        get: async () => [{ id: "t3_lost", url: "/r/Source/comments/a/x/" }],
      });
      throw new Error("upstream request timeout");
    });
    await tick();
    expect(await mapping("a")).toBeUndefined();
    vi.setSystemTime((await pending("a"))!.nextAttemptMs);
    await tick();
    expect(await mapping("a")).toBe("t3_lost");
    expect(creates()).toBe(1);
  });

  it("reports failure and keeps the queue when pending work can't be read", async () => {
    announce("a");
    const original = FakeRedisImpl.prototype.zRange;
    const fault = vi
      .spyOn(FakeRedisImpl.prototype, "zRange")
      .mockImplementation(async function (this: FakeRedisImpl, ...args) {
        if (args[0] === byTimeKey) throw unavailable;
        return original.apply(this, args);
      });
    expect((await tick()).status).toBe("failed");
    expect(line("crosspost_retry_failed")[0]).toMatchObject({ level: "error" });
    fault.mockRestore();
    expect(await pending("a")).toBeDefined();
    vi.setSystemTime(start + minute);
    expect((await tick()).crosspostsCreated).toBe(1);
  });

  it("lets only one of two overlapping runs create the post", async () => {
    announce("a");
    const summaries = await Promise.all([tick(), tick()]);
    expect(summaries.map((s) => s.crosspostsCreated).sort()).toEqual([0, 1]);
    expect(creates()).toBe(1);
    expect(line("crosspost_retry_skipped")).toEqual([
      expect.objectContaining({ reason: "lock_held" }),
    ]);
    // The lock is released, so the next tick runs.
    lines = [];
    await tick();
    expect(line("crosspost_retry_skipped")).toEqual([]);
  });

  it("leaves a retry alone until it is due", async () => {
    hoisted.reddit.crosspost.mockRejectedValueOnce(unavailable);
    announce("a");
    await tick();
    const dueMs = (await pending("a"))!.nextAttemptMs;
    vi.setSystemTime(dueMs - 1);
    await tick();
    expect(creates()).toBe(1);
    vi.setSystemTime(dueMs);
    await tick();
    expect(creates()).toBe(2);
    expect(await mapping("a")).toBe("t3_a_mirror");
  });

  it.each([0, -1, Number.NaN])(
    "uses the default retry window and delays when the settings are %s",
    async (invalid) => {
      hoisted.reddit.crosspost.mockRejectedValue(unavailable);
      const entry = (name: string, attemptCount: number, ageMs: number) =>
        upsertPendingCrosspost(redis, "SubGoal", {
          revisionId: `rev_${name}`,
          postId: `t3_${name}`,
          goal: 10,
          firstSeenMs: start - ageMs,
          nextAttemptMs: start,
          attemptCount,
          lastError: null,
          status: "crosspost_retrying",
          revisionDateMs: start,
        });
      await entry("first", 0, 0);
      await entry("late", 20, 24 * hour - 1);
      await entry("expired", 20, 24 * hour);
      await tick({
        crosspostRetryWindowMinutes: invalid,
        crosspostRetryBaseDelaySeconds: invalid,
        crosspostRetryMaxDelayMinutes: invalid,
        crosspostPendingBatchSize: invalid,
      });
      const baseDelay = (await pending("first"))!.nextAttemptMs - start;
      expect(baseDelay).toBeGreaterThanOrEqual(minute);
      expect(baseDelay).toBeLessThanOrEqual(2 * minute);
      const lateDelay = (await pending("late"))!.nextAttemptMs - start;
      expect(lateDelay).toBeGreaterThanOrEqual(30 * minute);
      expect(lateDelay).toBeLessThanOrEqual(31 * minute);
      expect(await pending("expired")).toBeUndefined();
    },
  );

  it.each([
    ["blocks", hour - 1, 0],
    ["allows", hour, 1],
  ])(
    "%s a second crosspost of the same source around the one-hour cooldown",
    async (_label, elapsedMs, expected) => {
      announce("a");
      await tick();
      await redis.hDel("crosspostList", ["t3_a"]);
      vi.setSystemTime(start + elapsedMs);
      revisions.push({
        id: "rev_again",
        reason: "Post t3_a with goal 10",
        date: new Date(),
      });
      const summary = await tick();
      expect(summary.crosspostsCreated).toBe(expected);
      expect(summary.crosspostsSkippedBySourceCooldown).toBe(1 - expected);
    },
  );

  it.each([
    ["counts", hour - 1, 0],
    ["forgets", hour + 1, 1],
  ])(
    "%s an earlier create around the one-hour edge of the hourly cap",
    async (_label, ageMs, created) => {
      await redis.zAdd("crosspostHourlyCreationHistory:subgoal", {
        member: "old",
        score: start - ageMs,
      });
      announce("a");
      expect(await tick({ maxCrosspostsPerHour: 1 })).toMatchObject({
        crosspostsCreated: created,
        crosspostsBlockedByHourlyCap: 1 - created,
      });
    },
  );

  it("drops and logs a damaged pending record and still processes the next one", async () => {
    await redis.hSet(byRevisionKey, {
      rev_bad: "{not json",
      rev_shape: JSON.stringify({ revisionId: "rev_shape" }),
    });
    await redis.zAdd(
      byTimeKey,
      { member: "rev_bad", score: 1 },
      { member: "rev_shape", score: 2 },
    );
    announce("a");
    expect((await tick()).crosspostsCreated).toBe(1);
    expect(
      line("persisted_json_invalid").map((l) => [l.level, l.recordId]),
    ).toEqual([
      ["warn", "rev_bad"],
      ["warn", "rev_shape"],
    ]);
    expect(await redis.zCard(byTimeKey)).toBe(0);
  });

  it("uses one pending queue for every spelling of the hub name", async () => {
    hoisted.reddit.crosspost.mockRejectedValueOnce(unavailable);
    announce("a");
    await tick({ promoSubreddit: "SUBGOAL" });
    expect(await redis.hGet(byRevisionKey, "rev_a")).toBeDefined();
    expect(await redis.zScore(byTimeKey, "rev_a")).toBeDefined();
  });

  it.each([
    ["FORBIDDEN", true],
    ["OVER18_SUBREDDIT_CROSSPOST", true],
    ["RATELIMIT: try again later", false],
  ])(
    "ends a create the hub refuses for good and retries any other error (%s)",
    async (message, permanent) => {
      hoisted.reddit.crosspost.mockRejectedValueOnce(new Error(message));
      announce("a");
      expect(await tick()).toMatchObject({
        status: "partial",
        crosspostsFailed: 1,
      });
      expect(Boolean(await pending("a"))).toBe(!permanent);
      vi.setSystemTime(start + 10 * minute);
      await tick();
      expect(creates()).toBe(permanent ? 1 : 2);
    },
  );

  it.each([
    ["removed", { removed: true }],
    ["by another author", { authorId: "t2_x" }],
  ])(
    "ends the entry with a warning and no post when the source is %s",
    async (_label, overrides) => {
      const post = (await hoisted.reddit.getPostById("t3_a")) as object;
      hoisted.reddit.getPostById.mockResolvedValue({ ...post, ...overrides });
      announce("a");
      // Ruled out before any create, so the run didn't fail.
      expect(await tick()).toMatchObject({
        status: "success",
        crosspostsFailed: 0,
      });
      expect(creates()).toBe(0);
      expect(await pending("a")).toBeUndefined();
      expect(line("crosspost_attempt_skipped")[0]).toMatchObject({
        level: "warn",
      });
    },
  );

  it("doesn't count a source that is gone before the create as a failed run", async () => {
    hoisted.reddit.getPostById.mockRejectedValue(new Error("no post t3_a"));
    announce("a");
    expect(await tick()).toMatchObject({
      status: "success",
      crosspostsFailed: 0,
    });
    expect(creates()).toBe(0);
    expect(await pending("a")).toBeUndefined();
  });

  it("defers when the app account can't be looked up, then creates", async () => {
    // The mapping rebuild looks the account up too, so fail the whole run.
    hoisted.reddit.getAppUser.mockRejectedValue(unavailable);
    announce("a");
    await tick();
    expect(creates()).toBe(0);
    expect(line("crosspost_source_author_lookup_failed")).toHaveLength(1);
    hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_app" });
    vi.setSystemTime((await pending("a"))!.nextAttemptMs);
    await tick();
    expect(await mapping("a")).toBe("t3_a_mirror");
  });

  it("gives up on a hung Wiki read after 10 seconds and still sends due crossposts", async () => {
    vi.useFakeTimers({ now: start });
    await upsertPendingCrosspost(redis, "SubGoal", {
      revisionId: "rev_a",
      postId: "t3_a",
      goal: 10,
      firstSeenMs: start,
      nextAttemptMs: start,
      attemptCount: 0,
      lastError: null,
      status: "queued_for_crosspost",
      revisionDateMs: start,
    });
    hoisted.reddit.getWikiPageRevisions.mockImplementation(
      ({ page }: { page: string }) => ({
        get: () =>
          page === crosspostWikiPages.newPost
            ? new Promise(() => {})
            : Promise.resolve([]),
      }),
    );
    const running = tick();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await running).toMatchObject({
      status: "partial",
      crosspostsCreated: 1,
    });
    expect(line("wiki_fetch_failed")[0]).toMatchObject({ level: "error" });
  });

  it("runs the hub mirror conflict sweep from scheduler_posts_updater and passes the run deadline (#516)", async () => {
    await redis.set("crosspostMappingRebuildV1", "done");
    const olderDelete = vi.fn(async () => undefined);
    const newerDelete = vi.fn(async () => undefined);
    const makePair = () => [
      {
        id: "t3_dup_new",
        authorId: "t2_app",
        crosspostParentId: "t3_src_dup",
        subredditName: "SubGoal",
        createdAt: new Date(start - 1_000),
        delete: newerDelete,
      },
      {
        id: "t3_dup_old",
        authorId: "t2_app",
        crosspostParentId: "t3_src_dup",
        subredditName: "SubGoal",
        createdAt: new Date(start - 5_000),
        delete: olderDelete,
      },
    ];
    hoisted.reddit.getNewPosts.mockReturnValue({
      hasMore: false,
      get: async () => makePair(),
      async *[Symbol.asyncIterator]() {
        for (const p of makePair()) yield p;
      },
    });

    await processCrosspostDispatchQueue(
      settings,
      "scheduler_posts_updater",
      start + 20_000,
    );

    expect(newerDelete).toHaveBeenCalledOnce();
    expect(olderDelete).not.toHaveBeenCalled();

    // Deadline forwarding: deadlineMs is start + 6_000 (passes dispatch's 5s
    // mappingRebuildBudgetMs check). Advancing to start + 7_000 crosses
    // dispatch's deadline while staying well inside mirrorConflict's 10s default.
    await redis.del("crosspostMirrorConflictLastRunV1");
    await redis.del("crosspostMirrorConflictCursorV1");
    newerDelete.mockClear();
    hoisted.reddit.getNewPosts.mockReturnValue({
      hasMore: false,
      get: async () => makePair(),
      async *[Symbol.asyncIterator]() {
        vi.setSystemTime(start + 7_000);
        for (const p of makePair()) yield p;
      },
    });
    await processCrosspostDispatchQueue(
      settings,
      "scheduler_posts_updater",
      start + 6_000,
    );
    expect(newerDelete).not.toHaveBeenCalled();
  });
});
