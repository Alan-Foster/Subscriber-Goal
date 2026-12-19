import { describe, expect, it, vi } from "vitest";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import {
  postRecentSubscriberSuffix,
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "./subGoalData";
import { subscriberStatusByUserIdKey } from "./subscriberStatsKeys";
import {
  legacyErasureRetryBackoffMs,
  maxLegacyErasureRetryAttempts,
  pendingLegacyErasureDueKey,
  pendingLegacyErasureLockKey,
  pendingLegacyErasureStateKey,
  processPendingLegacyErasures,
  queuePendingLegacyErasure,
} from "./subscriberLegacyErasureRetry";

describe("subscriberLegacyErasureRetry (#514)", () => {
  it("resumes legacy name-only erasure once getUserById positively verifies ownership and leaves other users intact", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      // Seed legacy name-only entries for Alice and Bob (no userId index).
      await redis.hSet(subscriberGoalsKey, {
        [`t3_post1${postRecentSubscriberSuffix}`]: "Alice",
        [`t3_post2${postRecentSubscriberSuffix}`]: "Bob",
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        alice: JSON.stringify(["t3_post1"]),
        bob: JSON.stringify(["t3_post2"]),
      });

      const getUserById = vi
        .fn()
        .mockRejectedValueOnce(new Error("14 UNAVAILABLE: transient outage"))
        .mockResolvedValueOnce({ id: "t2_alice", username: "Alice" });
      const reddit = { getUserById } as unknown as RedditClient;

      await expect(
        queuePendingLegacyErasure(redis, "t2_alice", "erase_user_data", nowMs),
      ).resolves.toBe(true);

      // Before first due time: nothing runs.
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs }),
      ).resolves.toEqual({ skipped: "none_due" });

      // Attempt 1 (transient lookup failure): defers without touching Alice or Bob.
      const due1 = nowMs + legacyErasureRetryBackoffMs[0];
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs: due1 }),
      ).resolves.toEqual({
        summary: {
          checked: 1,
          completed: 0,
          retried: 1,
          exhausted: 0,
          skipped: 0,
          failed: 0,
          deferred: 0,
        },
      });
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post1${postRecentSubscriberSuffix}`,
        ),
      ).toBe("Alice");
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post2${postRecentSubscriberSuffix}`,
        ),
      ).toBe("Bob");

      // Attempt 2 (ownership verified): clears Alice's legacy entry and retry state,
      // while leaving Bob's entry intact.
      const due2 = due1 + legacyErasureRetryBackoffMs[1];
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs: due2 }),
      ).resolves.toEqual({
        summary: {
          checked: 1,
          completed: 1,
          retried: 0,
          exhausted: 0,
          skipped: 0,
          failed: 0,
          deferred: 0,
        },
      });
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post1${postRecentSubscriberSuffix}`,
        ),
      ).toBe("");
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post2${postRecentSubscriberSuffix}`,
        ),
      ).toBe("Bob");
      expect(
        await redis.hGet(pendingLegacyErasureStateKey, "t2_alice"),
      ).toBeUndefined();
      expect(
        await redis.zScore(pendingLegacyErasureDueKey, "t2_alice"),
      ).toBeUndefined();

      // Re-running after completion is a no-op.
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs: due2 + 60_000 }),
      ).resolves.toEqual({ skipped: "none_due" });
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("never deletes another user's data when getUserById returns a mismatched user ID", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      await redis.hSet(subscriberGoalsKey, {
        [`t3_post2${postRecentSubscriberSuffix}`]: "Bob",
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        bob: JSON.stringify(["t3_post2"]),
      });
      await queuePendingLegacyErasure(redis, "t2_alice", "erase_self", nowMs);

      // Misbehaving lookup returns Bob's account for t2_alice.
      const reddit = {
        getUserById: vi.fn(async () => ({ id: "t2_bob", username: "Bob" })),
      } as unknown as RedditClient;

      await expect(
        processPendingLegacyErasures(reddit, redis, {
          nowMs: nowMs + legacyErasureRetryBackoffMs[0],
        }),
      ).resolves.toEqual({
        summary: {
          checked: 1,
          completed: 0,
          retried: 1,
          exhausted: 0,
          skipped: 0,
          failed: 0,
          deferred: 0,
        },
      });
      // Bob's entry must remain untouched.
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post2${postRecentSubscriberSuffix}`,
        ),
      ).toBe("Bob");
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("exhausts cleanly after max attempts and clears the userId from retry state", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      let nowMs = Date.now();

      await queuePendingLegacyErasure(
        redis,
        "t2_deleted",
        "erase_user_data",
        nowMs,
      );
      const reddit = {
        getUserById: vi.fn(async () => undefined),
      } as unknown as RedditClient;

      for (
        let attempt = 0;
        attempt < maxLegacyErasureRetryAttempts;
        attempt += 1
      ) {
        nowMs += legacyErasureRetryBackoffMs[attempt]!;
        const result = await processPendingLegacyErasures(reddit, redis, {
          nowMs,
        });
        if (attempt < maxLegacyErasureRetryAttempts - 1) {
          expect(result).toEqual({
            summary: {
              checked: 1,
              completed: 0,
              retried: 1,
              exhausted: 0,
              skipped: 0,
              failed: 0,
              deferred: 0,
            },
          });
        } else {
          expect(result).toEqual({
            summary: {
              checked: 1,
              completed: 0,
              retried: 0,
              exhausted: 1,
              skipped: 0,
              failed: 0,
              deferred: 0,
            },
          });
        }
      }

      // User ID is removed from both keys so it is not retained indefinitely.
      expect(
        await redis.hGet(pendingLegacyErasureStateKey, "t2_deleted"),
      ).toBeUndefined();
      expect(
        await redis.zScore(pendingLegacyErasureDueKey, "t2_deleted"),
      ).toBeUndefined();
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /legacy_erasure_retry_exhausted.*"attempts":5.*"reason":"username_unverified"/,
        ),
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("skips cleanly when the retry lock is busy and retries after a mid-erasure failure", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      await redis.hSet(subscriberGoalsKey, {
        [`t3_post3${postRecentSubscriberSuffix}`]: "Carol",
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        carol: JSON.stringify(["t3_post3"]),
      });
      await queuePendingLegacyErasure(redis, "t2_carol", "erase_self", nowMs);
      const dueAt = nowMs + legacyErasureRetryBackoffMs[0];
      const reddit = {
        getUserById: vi.fn(async () => ({ id: "t2_carol", username: "Carol" })),
      } as unknown as RedditClient;

      // Concurrent contention: existing lock causes clean skip.
      await redis.set(pendingLegacyErasureLockKey, "other-worker", {
        expiration: new Date(dueAt + 60_000),
      });
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs: dueAt }),
      ).resolves.toEqual({ skipped: "lock_busy" });
      await redis.del(pendingLegacyErasureLockKey);

      // Failure partway through: Redis fault during erasure is caught and
      // leaves the user queued for the next run.
      world.plan.add({
        target: "redis",
        method: "watch",
        match: (args) => args.includes(subscriberGoalsKey),
        times: 1,
      });
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs: dueAt }),
      ).resolves.toEqual({
        summary: {
          checked: 1,
          completed: 0,
          retried: 0,
          exhausted: 0,
          skipped: 0,
          failed: 1,
          deferred: 0,
        },
      });
      expect(
        await redis.zScore(pendingLegacyErasureDueKey, "t2_carol"),
      ).toBeDefined();

      // Retry after failure succeeds and clears the entry.
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs: dueAt }),
      ).resolves.toEqual({
        summary: {
          checked: 1,
          completed: 1,
          retried: 0,
          exhausted: 0,
          skipped: 0,
          failed: 0,
          deferred: 0,
        },
      });
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post3${postRecentSubscriberSuffix}`,
        ),
      ).toBe("");
      expect(
        await redis.hGet(pendingLegacyErasureStateKey, "t2_carol"),
      ).toBeUndefined();
    } finally {
      info.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("does not wipe a user who re-subscribed after the incomplete erasure", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      await queuePendingLegacyErasure(redis, "t2_resub", "erase_self", nowMs);
      // User re-subscribes before the retry fires.
      await redis.hSet(subscriberStatusByUserIdKey, { t2_resub: "1" });
      await redis.hSet(subscriberGoalsKey, {
        [`t3_post4${postRecentSubscriberSuffix}`]: "Dave",
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        dave: JSON.stringify(["t3_post4"]),
      });
      const getUserById = vi.fn(async () => ({
        id: "t2_resub",
        username: "Dave",
      }));
      const reddit = { getUserById } as unknown as RedditClient;

      await expect(
        processPendingLegacyErasures(reddit, redis, {
          nowMs: nowMs + legacyErasureRetryBackoffMs[0],
        }),
      ).resolves.toEqual({
        summary: {
          checked: 1,
          completed: 0,
          retried: 0,
          exhausted: 0,
          skipped: 1,
          failed: 0,
          deferred: 0,
        },
      });
      expect(getUserById).not.toHaveBeenCalled();
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_post4${postRecentSubscriberSuffix}`,
        ),
      ).toBe("Dave");
      expect(
        await redis.hGet(pendingLegacyErasureStateKey, "t2_resub"),
      ).toBeUndefined();
    } finally {
      info.mockRestore();
    }
  });
});
