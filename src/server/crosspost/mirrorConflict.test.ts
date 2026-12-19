import { describe, expect, it, vi } from "vitest";
import { crosspostListKey } from "../data/crosspostMappings";
import { createFaultWorld } from "../testing/faultHarness";
import type { LinkId, RedditClient, RedisClient } from "../types";
import {
  crosspostMirrorConflictIntervalMs,
  crosspostMirrorConflictLastRunKey,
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

describe("crosspost mirrorConflict (#516)", () => {
  it("reconciles two live app-owned mirrors after 30-day pending evidence ages out, keeping the oldest and throttling subsequent runs", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const setSpy = vi.spyOn(redis, "set");
      const nowMs = Date.now();

      const older = makeHubPost("t3_older", {
        createdAt: new Date(nowMs - 40 * 24 * 60 * 60 * 1000),
      });
      const newer = makeHubPost("t3_newer", {
        createdAt: new Date(nowMs - 39 * 24 * 60 * 60 * 1000),
      });
      const reddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => ({
          get: async () => [newer, older],
        })),
        getPostById: vi.fn(),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", { nowMs }),
      ).resolves.toEqual({
        summary: {
          scanned: 2,
          conflictsFound: 1,
          reconciled: 1,
          skipped: 0,
          failed: 0,
        },
      });

      expect(older.delete).not.toHaveBeenCalled();
      expect(newer.delete).toHaveBeenCalledOnce();
      expect(await redis.hGet(crosspostListKey, "t3_source")).toBe("t3_older");
      expect(setSpy).toHaveBeenCalledWith(
        crosspostMirrorConflictLastRunKey,
        String(nowMs),
        { expiration: new Date(nowMs + crosspostMirrorConflictIntervalMs) },
      );

      // Immediate second run skips via 6-hour throttle.
      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", {
          nowMs: nowMs + 1_000,
        }),
      ).resolves.toEqual({ skipped: "not_due" });
    } finally {
      info.mockRestore();
    }
  });

  it("keeps the mapped mirror when a single listing mirror conflicts with a different live mapped mirror", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      await redis.hSet(crosspostListKey, { t3_source: "t3_mapped" });
      const mappedPost = makeHubPost("t3_mapped", {
        createdAt: new Date(nowMs - 1_000),
      });
      const strayPost = makeHubPost("t3_stray", {
        createdAt: new Date(nowMs - 10_000),
      });
      const reddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => ({
          get: async () => [strayPost],
        })),
        getPostById: vi.fn(async (id: string) =>
          id === "t3_mapped" ? mappedPost : strayPost,
        ),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", { nowMs }),
      ).resolves.toEqual({
        summary: {
          scanned: 1,
          conflictsFound: 1,
          reconciled: 1,
          skipped: 0,
          failed: 0,
        },
      });

      expect(mappedPost.delete).not.toHaveBeenCalled();
      expect(strayPost.delete).toHaveBeenCalledOnce();
      expect(await redis.hGet(crosspostListKey, "t3_source")).toBe("t3_mapped");
    } finally {
      info.mockRestore();
    }
  });

  it("never deletes moderator-owned, mismatched-source, wrong-subreddit, or unverified posts", async () => {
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
      const posts = new Map<string, ReturnType<typeof makeHubPost>>([
        [appMirror.id, appMirror],
        [modPost.id, modPost],
        [otherSource.id, otherSource],
        [otherSub.id, otherSub],
        [missingSub.id, missingSub],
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

      // Missing appUser also refuses to delete.
      const noAppReddit = {
        getAppUser: vi.fn(async () => undefined),
        getPostById: vi.fn(),
      } as unknown as RedditClient;
      await expect(
        reconcileConflictingMirrorIds(
          noAppReddit,
          redis,
          "SubGoal",
          "t3_source",
          appMirror.id,
          modPost.id,
        ),
      ).resolves.toEqual({
        status: "skipped",
        reason: "app_user_unavailable",
      });

      expect(appMirror.delete).not.toHaveBeenCalled();
      expect(modPost.delete).not.toHaveBeenCalled();
      expect(otherSource.delete).not.toHaveBeenCalled();
      expect(otherSub.delete).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("handles delete failures without throwing and respects deadlineMs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      const older = makeHubPost("t3_keep", {
        createdAt: new Date(nowMs - 5_000),
      });
      const failingDup = makeHubPost("t3_dup_fail", {
        createdAt: new Date(nowMs - 1_000),
        delete: vi.fn(async () => {
          throw new Error("delete unavailable");
        }),
      });
      const reddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getNewPosts: vi.fn(() => ({
          get: async () => [failingDup, older],
        })),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", { nowMs }),
      ).resolves.toEqual({
        summary: {
          scanned: 2,
          conflictsFound: 1,
          reconciled: 0,
          skipped: 0,
          failed: 1,
        },
      });

      // Past deadline skips processing conflicts and does not set the 6h throttle.
      await redis.del(crosspostMirrorConflictLastRunKey);
      failingDup.delete.mockClear();
      await expect(
        reconcileConflictingHubMirrors(reddit, redis, "SubGoal", {
          nowMs,
          deadlineMs: Date.now() - 1,
          force: true,
        }),
      ).resolves.toEqual({
        summary: {
          scanned: 2,
          conflictsFound: 0,
          reconciled: 0,
          skipped: 0,
          failed: 0,
        },
      });
      expect(failingDup.delete).not.toHaveBeenCalled();
      expect(
        await redis.get(crosspostMirrorConflictLastRunKey),
      ).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it("does not overwrite an existing valid third-mirror mapping when reconciling two other duplicates", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      await redis.hSet(crosspostListKey, { t3_source: "t3_third_mapped" });

      const postA = makeHubPost("t3_dup_a", { createdAt: new Date(1_000) });
      const postB = makeHubPost("t3_dup_b", { createdAt: new Date(2_000) });
      const reddit = {
        getAppUser: vi.fn(async () => ({ id: "t2_app" })),
        getPostById: vi.fn(async (id: string) =>
          id === "t3_dup_a" ? postA : postB,
        ),
      } as unknown as RedditClient;

      await expect(
        reconcileConflictingMirrorIds(
          reddit,
          redis,
          "SubGoal",
          "t3_source",
          "t3_dup_a",
          "t3_dup_b",
        ),
      ).resolves.toEqual({
        status: "reconciled",
        keptMirrorId: "t3_dup_a",
        deletedMirrorId: "t3_dup_b",
      });
      expect(postB.delete).toHaveBeenCalledOnce();
      expect(await redis.hGet(crosspostListKey, "t3_source")).toBe(
        "t3_third_mapped",
      );
    } finally {
      info.mockRestore();
    }
  });
});
