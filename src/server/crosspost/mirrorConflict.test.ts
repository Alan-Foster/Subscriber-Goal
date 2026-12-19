import { describe, expect, it, vi } from "vitest";
import { crosspostListKey } from "../data/crosspostMappings";
import { createFaultWorld } from "../testing/faultHarness";
import type { LinkId, RedditClient, RedisClient } from "../types";
import {
  crosspostMirrorConflictCursorKey,
  crosspostMirrorConflictFailureBackoffMs,
  crosspostMirrorConflictFailureKey,
  crosspostMirrorConflictIntervalMs,
  crosspostMirrorConflictLastRunKey,
  crosspostMirrorConflictMaxPerRun,
  crosspostMirrorConflictSeenKey,
  crosspostMirrorConflictStateTtlSeconds,
  maxMirrorConflictCursorStalls,
  reconcileConflictingHubMirrors,
  reconcileConflictingMirrorIds,
} from "./mirrorConflict";

function makeHubPost(
  id: LinkId,
  overrides: {
    authorId?: string;
    crosspostParentId?: string;
    subredditName?: string;
    createdAt?: Date;
    removedByCategory?: string;
    delete?: ReturnType<typeof vi.fn>;
  } = {},
) {
  return {
    id,
    authorId: "t2_app",
    crosspostParentId: "t3_source",
    subredditName: "SubGoal",
    createdAt: new Date(1_700_000_000_000),
    delete: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeListing(posts: ReturnType<typeof makeHubPost>[], hasMore = false) {
  return {
    hasMore,
    async *[Symbol.asyncIterator]() {
      for (const post of posts) yield post;
    },
  };
}

describe("crosspost mirrorConflict (#516)", () => {
  it("paginates across pages past 25 newer posts to reach 35-day-old and cross-page duplicates, expires seen index, and throttles for 6h", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const setSpy = vi.spyOn(redis, "set");
      const expireSpy = vi.spyOn(redis, "expire");
      const nowMs = Date.now();
      const day = 24 * 60 * 60 * 1000;

      // Page 1: 24 unrelated posts + first half of a cross-page duplicate pair.
      const splitNewer = makeHubPost("t3_split_new", {
        crosspostParentId: "t3_split_src",
        createdAt: new Date(nowMs - 2 * day),
      });
      const page1Posts = [
        ...Array.from({ length: 24 }, (_, i) =>
          makeHubPost(`t3_new${i}`, {
            crosspostParentId: `t3_srcnew${i}`,
            createdAt: new Date(nowMs - (i + 1) * 60_000),
          }),
        ),
        splitNewer,
      ];
      // Page 2: second half of the cross-page duplicate pair + two 35-day-old
      // duplicates + a post past the 45-day cutoff.
      const splitOlder = makeHubPost("t3_split_old", {
        crosspostParentId: "t3_split_src",
        createdAt: new Date(nowMs - 34 * day),
      });
      const older = makeHubPost("t3_older", {
        crosspostParentId: "t3_source",
        createdAt: new Date(nowMs - 36 * day),
      });
      const newer = makeHubPost("t3_newer", {
        crosspostParentId: "t3_source",
        createdAt: new Date(nowMs - 35 * day),
      });
      const tooOld = makeHubPost("t3_too_old", {
        crosspostParentId: "t3_old_src",
        createdAt: new Date(nowMs - 50 * day),
      });

      const getNewPosts = vi
        .fn()
        .mockReturnValueOnce(makeListing(page1Posts, true))
        .mockReturnValueOnce(
          makeListing([splitOlder, newer, older, tooOld], true),
        );
      const reddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts,
        getPostById: vi.fn(async (id: string) =>
          id === "t3_split_new" ? splitNewer : splitOlder,
        ),
      } as unknown as RedditClient;

      // Tick 1: reads page 1, saves cursor and sets 7-day expiry on seen index.
      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", { nowMs }),
      ).resolves.toEqual({
        summary: {
          scanned: 25,
          conflictsFound: 0,
          reconciled: 0,
          repaired: 0,
          skipped: 0,
          failed: 0,
          deferred: 0,
          completedSweep: false,
          oldestPostDate: splitNewer.createdAt.toISOString(),
        },
      });
      expect(expireSpy).toHaveBeenCalledWith(
        crosspostMirrorConflictSeenKey,
        crosspostMirrorConflictStateTtlSeconds,
      );
      expect(
        await redis.get(crosspostMirrorConflictLastRunKey),
      ).toBeUndefined();

      // Tick 2: resumes from t3_split_new, catches cross-page duplicate via seen
      // index AND the 35-day-old duplicate pair, and finishes at the 45-day cutoff.
      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", {
          nowMs: nowMs + 60_000,
        }),
      ).resolves.toEqual({
        summary: {
          scanned: 3,
          conflictsFound: 2,
          reconciled: 2,
          repaired: 0,
          skipped: 0,
          failed: 0,
          deferred: 0,
          completedSweep: true,
          stopReason: "cutoff",
          oldestPostDate: tooOld.createdAt.toISOString(),
        },
      });
      expect(getNewPosts).toHaveBeenLastCalledWith(
        expect.objectContaining({ after: "t3_split_new" }),
      );
      expect(splitOlder.delete).not.toHaveBeenCalled();
      expect(splitNewer.delete).toHaveBeenCalledOnce();
      expect(older.delete).not.toHaveBeenCalled();
      expect(newer.delete).toHaveBeenCalledOnce();
      expect(await redis.hGet(crosspostListKey, "t3_split_src")).toBe(
        "t3_split_old",
      );
      expect(await redis.hGet(crosspostListKey, "t3_source")).toBe("t3_older");
      expect(await redis.get(crosspostMirrorConflictCursorKey)).toBeUndefined();
      expect(setSpy).toHaveBeenCalledWith(
        crosspostMirrorConflictLastRunKey,
        String(nowMs + 60_000),
        {
          expiration: new Date(
            nowMs + 60_000 + crosspostMirrorConflictIntervalMs,
          ),
        },
      );

      // Tick 3: skips with not_due and logs the skip reason.
      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", {
          nowMs: nowMs + 120_000,
        }),
      ).resolves.toEqual({ skipped: "not_due" });
      expect(
        info.mock.calls.some(
          ([line]) =>
            String(line).includes(
              '"event":"crosspost_mirror_conflict_sweep_skipped"',
            ) && String(line).includes('"reason":"not_due"'),
        ),
      ).toBe(true);
    } finally {
      info.mockRestore();
    }
  });

  it("retries stalled sweep cursors up to 3 times and warns when a sweep ends before the 45-day cutoff", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      // 1) Empty page with hasMore=true stalls 3 times, then stops as incomplete.
      const stalledReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => makeListing([], true)),
      } as unknown as RedditClient;

      for (let i = 0; i < maxMirrorConflictCursorStalls - 1; i += 1) {
        const res = await reconcileConflictingHubMirrors(
          stalledReddit,
          redis,
          "SubGoal",
          { nowMs: nowMs + i * 1_000 },
        );
        expect(res).toMatchObject({
          summary: { completedSweep: false },
        });
        expect(
          await redis.get(crosspostMirrorConflictLastRunKey),
        ).toBeUndefined();
      }

      const finalStall = await reconcileConflictingHubMirrors(
        stalledReddit,
        redis,
        "SubGoal",
        { nowMs: nowMs + 10_000 },
      );
      expect(finalStall).toMatchObject({
        summary: { completedSweep: false, stopReason: "cursor_stalled" },
      });
      expect(
        warn.mock.calls.some(
          ([line]) =>
            String(line).includes(
              '"event":"crosspost_mirror_conflict_sweep_incomplete"',
            ) && String(line).includes('"reason":"cursor_stalled"'),
        ),
      ).toBe(true);
      expect(await redis.get(crosspostMirrorConflictLastRunKey)).toBeDefined();

      // 2) Listing exhausted before 45-day cutoff logs incomplete warning with oldestPostDate.
      const world2 = createFaultWorld();
      const redis2 = world2.redis as unknown as RedisClient;
      const recentPost = makeHubPost("t3_recent", {
        crosspostParentId: "t3_recent_src",
        createdAt: new Date(nowMs - 2 * 24 * 60 * 60 * 1000),
      });
      const exhaustedReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => makeListing([recentPost], false)),
      } as unknown as RedditClient;
      warn.mockClear();

      const exhaustedRes = await reconcileConflictingHubMirrors(
        exhaustedReddit,
        redis2,
        "SubGoal",
        { nowMs },
      );
      expect(exhaustedRes).toMatchObject({
        summary: {
          completedSweep: false,
          stopReason: "listing_exhausted",
          oldestPostDate: recentPost.createdAt.toISOString(),
        },
      });
      expect(
        warn.mock.calls.some(
          ([line]) =>
            String(line).includes(
              '"event":"crosspost_mirror_conflict_sweep_incomplete"',
            ) && String(line).includes('"reason":"listing_exhausted"'),
        ),
      ).toBe(true);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("keeps the mapped mirror when second and newer, tracks survivor across 3 mirrors, and filters non-app posts during grouping", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      await redis.hSet(crosspostListKey, { t3_pair: "t3_newer_mapped" });
      const olderUnmapped = makeHubPost("t3_older_unmapped", {
        crosspostParentId: "t3_pair",
        createdAt: new Date(nowMs - 10_000),
      });
      const newerMapped = makeHubPost("t3_newer_mapped", {
        crosspostParentId: "t3_pair",
        createdAt: new Date(nowMs - 1_000),
      });
      const pairReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getPostById: vi.fn(async (id: string) =>
          id === "t3_older_unmapped" ? olderUnmapped : newerMapped,
        ),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingMirrorIds(
          pairReddit,
          redis,
          "SubGoal",
          "t3_pair",
          "t3_older_unmapped",
          "t3_newer_mapped",
        ),
      ).resolves.toEqual({
        status: "reconciled",
        keptMirrorId: "t3_newer_mapped",
        deletedMirrorId: "t3_older_unmapped",
      });
      expect(newerMapped.delete).not.toHaveBeenCalled();
      expect(olderUnmapped.delete).toHaveBeenCalledOnce();

      await redis.hSet(crosspostListKey, { t3_triple: "t3_mid" });
      const newest = makeHubPost("t3_newest", {
        crosspostParentId: "t3_triple",
        createdAt: new Date(nowMs - 1_000),
      });
      const mappedMid = makeHubPost("t3_mid", {
        crosspostParentId: "t3_triple",
        createdAt: new Date(nowMs - 2_000),
      });
      const oldest = makeHubPost("t3_oldest", {
        crosspostParentId: "t3_triple",
        createdAt: new Date(nowMs - 3_000),
      });
      const appSingle = makeHubPost("t3_app_single", {
        crosspostParentId: "t3_mod_pair",
        createdAt: new Date(nowMs - 4_000),
      });
      const modPost = makeHubPost("t3_mod_post", {
        authorId: "t2_mod",
        crosspostParentId: "t3_mod_pair",
        createdAt: new Date(nowMs - 5_000),
      });
      const sweepReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() =>
          makeListing([newest, mappedMid, oldest, appSingle, modPost], false),
        ),
        getPostById: vi.fn(),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(sweepReddit, redis, "SubGoal", {
          nowMs,
          force: true,
        }),
      ).resolves.toMatchObject({
        summary: {
          scanned: 5,
          conflictsFound: 2,
          reconciled: 2,
          repaired: 0,
          skipped: 0,
          failed: 0,
          deferred: 0,
        },
      });
      expect(mappedMid.delete).not.toHaveBeenCalled();
      expect(newest.delete).toHaveBeenCalledOnce();
      expect(oldest.delete).toHaveBeenCalledOnce();
      expect(modPost.delete).not.toHaveBeenCalled();
      expect(appSingle.delete).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("repairs mappings to deleted mirrors, never treats a failed lookup as gone, and preserves live third-mirror mappings", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      // 1) Failed lookup of mapped mirror MUST NOT be treated as gone (confirmation rule).
      await redis.hSet(crosspostListKey, { t3_uncertain: "t3_mapped_flaky" });
      const liveCandidate = makeHubPost("t3_live_cand", {
        crosspostParentId: "t3_uncertain",
      });
      const flakyReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getPostById: vi.fn(async (id: string) => {
          if (id === "t3_mapped_flaky") {
            throw new Error("14 UNAVAILABLE: upstream timeout");
          }
          return liveCandidate;
        }),
      } as unknown as RedditClient;
      await expect(
        reconcileConflictingMirrorIds(
          flakyReddit,
          redis,
          "SubGoal",
          "t3_uncertain",
          "t3_mapped_flaky",
          "t3_live_cand",
        ),
      ).resolves.toEqual({ status: "skipped", reason: "mirror_lookup_failed" });
      expect(liveCandidate.delete).not.toHaveBeenCalled();
      expect(await redis.hGet(crosspostListKey, "t3_uncertain")).toBe(
        "t3_mapped_flaky",
      );

      // 2) Confirmed-gone mapped mirror is repaired to the active app-owned mirror.
      await redis.hSet(crosspostListKey, { t3_repair_src: "t3_gone_mapped" });
      const liveSurvivor = makeHubPost("t3_live_only", {
        crosspostParentId: "t3_repair_src",
        createdAt: new Date(nowMs - 2_000),
      });
      const repairReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => makeListing([liveSurvivor], false)),
        getPostById: vi.fn(async (id: string) => {
          if (id === "t3_gone_mapped") {
            return makeHubPost("t3_gone_mapped", {
              crosspostParentId: "t3_repair_src",
              removedByCategory: "deleted",
            });
          }
          return liveSurvivor;
        }),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(repairReddit, redis, "SubGoal", {
          nowMs,
          force: true,
        }),
      ).resolves.toMatchObject({
        summary: {
          scanned: 1,
          conflictsFound: 1,
          reconciled: 0,
          repaired: 1,
          skipped: 0,
          failed: 0,
        },
      });
      expect(liveSurvivor.delete).not.toHaveBeenCalled();
      expect(await redis.hGet(crosspostListKey, "t3_repair_src")).toBe(
        "t3_live_only",
      );

      // 3) Live third-mirror mapping is preserved when reconciling two other duplicates.
      await redis.hSet(crosspostListKey, { t3_source3: "t3_third_live" });
      const thirdLive = makeHubPost("t3_third_live", {
        crosspostParentId: "t3_source3",
      });
      const dupA = makeHubPost("t3_dup_a", {
        crosspostParentId: "t3_source3",
        createdAt: new Date(1_000),
      });
      const dupB = makeHubPost("t3_dup_b", {
        crosspostParentId: "t3_source3",
        createdAt: new Date(2_000),
      });
      const thirdReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getPostById: vi.fn(async (id: string) =>
          id === "t3_third_live" ? thirdLive : id === "t3_dup_a" ? dupA : dupB,
        ),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingMirrorIds(
          thirdReddit,
          redis,
          "SubGoal",
          "t3_source3",
          "t3_dup_a",
          "t3_dup_b",
        ),
      ).resolves.toEqual({
        status: "reconciled",
        keptMirrorId: "t3_dup_a",
        deletedMirrorId: "t3_dup_b",
      });
      expect(await redis.hGet(crosspostListKey, "t3_source3")).toBe(
        "t3_third_live",
      );

      // 4) Failed lookup of a third mapped mirror MUST NOT overwrite the mapping.
      await redis.hSet(crosspostListKey, { t3_source4: "t3_third_flaky" });
      const dup4A = makeHubPost("t3_dup4_a", {
        crosspostParentId: "t3_source4",
        createdAt: new Date(1_000),
      });
      const dup4B = makeHubPost("t3_dup4_b", {
        crosspostParentId: "t3_source4",
        createdAt: new Date(2_000),
      });
      const flakyThirdReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getPostById: vi.fn(async (id: string) => {
          if (id === "t3_third_flaky") {
            throw new Error("14 UNAVAILABLE: third lookup failed");
          }
          return id === "t3_dup4_a" ? dup4A : dup4B;
        }),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingMirrorIds(
          flakyThirdReddit,
          redis,
          "SubGoal",
          "t3_source4",
          "t3_dup4_a",
          "t3_dup4_b",
        ),
      ).resolves.toEqual({
        status: "reconciled",
        keptMirrorId: "t3_dup4_a",
        deletedMirrorId: "t3_dup4_b",
      });
      expect(await redis.hGet(crosspostListKey, "t3_source4")).toBe(
        "t3_third_flaky",
      );
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("never deletes moderator-owned, mismatched-source, wrong-subreddit, missing-subreddit, removed, or unverified posts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;

      const appMirror = makeHubPost("t3_app1");
      const modPost = makeHubPost("t3_mod1", { authorId: "t2_mod" });
      const otherSource = makeHubPost("t3_other_src", {
        crosspostParentId: "t3_different_source",
      });
      const otherSub = makeHubPost("t3_other_sub", {
        subredditName: "OtherSub",
      });
      const missingSub = makeHubPost("t3_missing_sub", {
        subredditName: "",
      });
      const removedByMod = makeHubPost("t3_mod_removed", {
        removedByCategory: "moderator",
      });
      const posts = new Map<string, ReturnType<typeof makeHubPost>>([
        [appMirror.id, appMirror],
        [modPost.id, modPost],
        [otherSource.id, otherSource],
        [otherSub.id, otherSub],
        [missingSub.id, missingSub],
        [removedByMod.id, removedByMod],
      ]);
      const reddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getPostById: vi.fn(async (id: string) => posts.get(id)),
      } as unknown as RedditClient;

      for (const badId of [
        modPost.id,
        otherSource.id,
        otherSub.id,
        missingSub.id,
        removedByMod.id,
      ]) {
        await expect(
          reconcileConflictingMirrorIds(
            reddit,
            redis,
            "SubGoal",
            "t3_source",
            appMirror.id,
            badId,
          ),
        ).resolves.toEqual({
          status: "skipped",
          reason: "ownership_or_source_unverified",
        });
      }

      for (const post of posts.values()) {
        expect(post.delete).not.toHaveBeenCalled();
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("does not let 5 skipped conflicts block a real duplicate pair, resumes mid-page after 5 mutations, tries failed deletes once, and grows/clears failure backoff", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      // 1) 5 skipped conflicts (mapped mirror removed by moderator) followed by
      // 1 real duplicate pair on the same page -> real duplicate MUST be deleted!
      const skipPosts: ReturnType<typeof makeHubPost>[] = [];
      for (let i = 0; i < 5; i += 1) {
        await redis.hSet(crosspostListKey, {
          [`t3_skip_src_${i}`]: `t3_skip_mapped_${i}`,
        });
        skipPosts.push(
          makeHubPost(`t3_skip_live_${i}`, {
            crosspostParentId: `t3_skip_src_${i}`,
            createdAt: new Date(nowMs - 2_000),
          }),
        );
      }
      const realOld = makeHubPost("t3_real_old", {
        crosspostParentId: "t3_real_src",
        createdAt: new Date(nowMs - 5_000),
      });
      const realNew = makeHubPost("t3_real_new", {
        crosspostParentId: "t3_real_src",
        createdAt: new Date(nowMs - 1_000),
      });
      const skipReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() =>
          makeListing([...skipPosts, realNew, realOld], false),
        ),
        getPostById: vi.fn(async (id: string) => {
          if (id.startsWith("t3_skip_mapped_")) {
            return makeHubPost(id as LinkId, {
              removedByCategory: "moderator",
            });
          }
          return skipPosts.find((p) => p.id === id) ?? realOld;
        }),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(skipReddit, redis, "SubGoal", { nowMs }),
      ).resolves.toMatchObject({
        summary: {
          conflictsFound: 6,
          reconciled: 1,
          skipped: 5,
          deferred: 0,
        },
      });
      expect(realNew.delete).toHaveBeenCalledOnce();
      expect(realOld.delete).not.toHaveBeenCalled();

      // 2) 6 real duplicate pairs on one page -> caps at 5 mutations, defers 6th
      // on the same page, and next tick resumes and finishes the 6th pair.
      const world2 = createFaultWorld();
      const redis2 = world2.redis as unknown as RedisClient;
      const capPosts: ReturnType<typeof makeHubPost>[] = [];
      for (let i = 0; i < 6; i += 1) {
        capPosts.push(
          makeHubPost(`t3_dup_${i}_new`, {
            crosspostParentId: `t3_cap_src_${i}`,
            createdAt: new Date(nowMs - 1_000),
          }),
          makeHubPost(`t3_dup_${i}_old`, {
            crosspostParentId: `t3_cap_src_${i}`,
            createdAt: new Date(nowMs - 5_000),
          }),
        );
      }
      const capReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => makeListing(capPosts, false)),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(capReddit, redis2, "SubGoal", { nowMs }),
      ).resolves.toMatchObject({
        summary: {
          conflictsFound: crosspostMirrorConflictMaxPerRun,
          reconciled: crosspostMirrorConflictMaxPerRun,
          deferred: 1,
          completedSweep: false,
        },
      });
      expect(capPosts[10]!.delete).not.toHaveBeenCalled();

      // Next tick resumes the same page and finishes the 6th pair!
      await expect(
        reconcileConflictingHubMirrors(capReddit, redis2, "SubGoal", {
          nowMs: nowMs + 60_000,
        }),
      ).resolves.toMatchObject({
        summary: {
          conflictsFound: 1,
          reconciled: 1,
          deferred: 0,
        },
      });
      expect(capPosts[10]!.delete).toHaveBeenCalledOnce();

      // 3) A failed delete is tried only ONCE per sweep (not twice).
      const world3 = createFaultWorld();
      const redis3 = world3.redis as unknown as RedisClient;
      await redis3.hSet(crosspostListKey, { t3_fsrc: "t3_f_keep" });
      const fKeep = makeHubPost("t3_f_keep", {
        crosspostParentId: "t3_fsrc",
        createdAt: new Date(nowMs - 5_000),
      });
      const fDup = makeHubPost("t3_f_dup", {
        crosspostParentId: "t3_fsrc",
        createdAt: new Date(nowMs - 1_000),
        delete: vi.fn(async () => {
          throw new Error("delete failed");
        }),
      });
      const failDelReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => makeListing([fDup, fKeep], false)),
        getPostById: vi.fn(async (id: string) =>
          id === "t3_f_keep" ? fKeep : fDup,
        ),
      } as unknown as RedditClient;
      await reconcileConflictingHubMirrors(failDelReddit, redis3, "SubGoal", {
        nowMs,
      });
      expect(fDup.delete).toHaveBeenCalledTimes(1);

      // 3b) Lookup cap of 15 per run defers remaining sources on the same page
      // and finishes them on the next tick.
      const worldLookup = createFaultWorld();
      const redisLookup = worldLookup.redis as unknown as RedisClient;
      const lookupPosts: ReturnType<typeof makeHubPost>[] = [];
      for (let i = 0; i < 17; i += 1) {
        await redisLookup.hSet(crosspostListKey, {
          [`t3_lsrc_${i}`]: `t3_lmapped_${i}`,
        });
        lookupPosts.push(
          makeHubPost(`t3_llive_${i}`, {
            crosspostParentId: `t3_lsrc_${i}`,
            createdAt: new Date(nowMs - 2_000),
          }),
        );
      }
      const lookupReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => makeListing(lookupPosts, false)),
        getPostById: vi.fn(async (id: string) =>
          id.startsWith("t3_lmapped_")
            ? makeHubPost(id as LinkId, { removedByCategory: "moderator" })
            : lookupPosts.find((p) => p.id === id)!,
        ),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(lookupReddit, redisLookup, "SubGoal", {
          nowMs,
        }),
      ).resolves.toMatchObject({
        summary: { skipped: 15, deferred: 2, completedSweep: false },
      });
      await expect(
        reconcileConflictingHubMirrors(lookupReddit, redisLookup, "SubGoal", {
          nowMs: nowMs + 60_000,
        }),
      ).resolves.toMatchObject({
        summary: { skipped: 2, deferred: 0 },
      });

      // 3c) Resetting stallCount after cursor advances + preserving oldestPostDate across pages.
      const worldStall = createFaultWorld();
      const redisStall = worldStall.redis as unknown as RedisClient;
      const day = 24 * 60 * 60 * 1000;
      const p1Older = makeHubPost("t3_st_p1", {
        crosspostParentId: "t3_st_s1",
        createdAt: new Date(nowMs - 30 * day),
      });
      const p2Newer = makeHubPost("t3_st_p2", {
        crosspostParentId: "t3_st_s2",
        createdAt: new Date(nowMs - 10 * day),
      });
      const stallGetNewPosts = vi
        .fn()
        .mockReturnValueOnce(makeListing([p1Older], true))
        .mockReturnValueOnce(makeListing([], true)) // stall 1 on t3_st_p1
        .mockReturnValueOnce(makeListing([], true)) // stall 2 on t3_st_p1
        .mockReturnValueOnce(makeListing([p2Newer], true)) // advances -> resets stallCount
        .mockReturnValueOnce(makeListing([], true)) // stall 1 on t3_st_p2
        .mockReturnValueOnce(makeListing([], true)) // stall 2 on t3_st_p2
        .mockReturnValueOnce(makeListing([], false)); // ends with listing_exhausted
      const stallReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: stallGetNewPosts,
      } as unknown as RedditClient;
      warn.mockClear();
      let lastRes:
        Awaited<ReturnType<typeof reconcileConflictingHubMirrors>> | undefined;
      for (let i = 0; i < 7; i += 1) {
        lastRes = await reconcileConflictingHubMirrors(
          stallReddit,
          redisStall,
          "SubGoal",
          { nowMs: nowMs + i * 1_000 },
        );
      }
      expect(lastRes).toMatchObject({
        summary: {
          stopReason: "listing_exhausted",
          oldestPostDate: p1Older.createdAt.toISOString(),
        },
      });
      const stallRepeats = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) =>
          line.includes("crosspost_mirror_conflict_cursor_stalled"),
        )
        .map((line) => /"repeatCount":(\d+)/.exec(line)?.[1]);
      expect(stallRepeats).toEqual(["1", "2", "1", "2"]);

      // 4) Growing backoff across repeated failures (5m -> 15m -> 60m) and
      // clearing the failure record after a subsequent success.
      const world4 = createFaultWorld();
      const redis4 = world4.redis as unknown as RedisClient;
      let shouldFail = true;
      const backoffGetNewPosts = vi.fn(() => {
        if (shouldFail) throw new Error("14 UNAVAILABLE: listing failed");
        return makeListing([], false);
      });
      const backoffReddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: backoffGetNewPosts,
      } as unknown as RedditClient;

      let t = nowMs;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(
          reconcileConflictingHubMirrors(backoffReddit, redis4, "SubGoal", {
            nowMs: t,
          }),
        ).resolves.toEqual({ skipped: "sweep_failed" });
        const stored = JSON.parse(
          (await redis4.get(crosspostMirrorConflictFailureKey))!,
        ) as { count: number; firstSeenAt: number; nextRunAt: number };
        expect(stored.count).toBe(attempt + 1);
        expect(stored.firstSeenAt).toBe(nowMs);
        expect(stored.nextRunAt).toBe(
          t + crosspostMirrorConflictFailureBackoffMs[attempt]!,
        );
        t = stored.nextRunAt;
      }

      // Subsequent success clears the failure record.
      shouldFail = false;
      await expect(
        reconcileConflictingHubMirrors(backoffReddit, redis4, "SubGoal", {
          nowMs: t,
        }),
      ).resolves.toMatchObject({ summary: { scanned: 0 } });
      expect(
        await redis4.get(crosspostMirrorConflictFailureKey),
      ).toBeUndefined();
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });
});
