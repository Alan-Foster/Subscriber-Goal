import { describe, expect, it, vi } from "vitest";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import {
  postRecentSubscriberOrderSuffix,
  postRecentSubscriberSuffix,
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "./subGoalData";
import { serializeRecentSubscriberOrder } from "./recentSubscriberOrder";
import { subscriberStatusByUserIdKey } from "./subscriberStatsKeys";
import {
  legacyErasureRetryBackoffMs,
  legacyErasureStateTtlSeconds,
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

      // Failure partway through: Redis fault during erasure is caught, backs off,
      // and leaves the user queued for the next run.
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      try {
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
            retried: 1,
            exhausted: 0,
            failed: 0,
            deferred: 0,
          },
        });
        expect(await redis.zScore(pendingLegacyErasureDueKey, "t2_carol")).toBe(
          dueAt + legacyErasureRetryBackoffMs[1],
        );

        // Retry after backoff succeeds and clears the entry.
        const due2 = dueAt + legacyErasureRetryBackoffMs[1];
        await expect(
          processPendingLegacyErasures(reddit, redis, { nowMs: due2 }),
        ).resolves.toEqual({
          summary: {
            checked: 1,
            completed: 1,
            retried: 0,
            exhausted: 0,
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
        warn.mockRestore();
      }
    } finally {
      info.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("caps repeated erasure failures at max attempts, backs off, and does not starve other queued users", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      let nowMs = Date.now();

      await redis.hSet(subscriberGoalsKey, {
        [`t3_fail_post${postRecentSubscriberSuffix}`]: "FailingUser",
        [`t3_ok_post${postRecentSubscriberSuffix}`]: "OkUser",
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        failinguser: JSON.stringify(["t3_fail_post"]),
        okuser: JSON.stringify(["t3_ok_post"]),
      });
      await queuePendingLegacyErasure(redis, "t2_failing", "erase_self", nowMs);
      await queuePendingLegacyErasure(
        redis,
        "t2_ok",
        "erase_user_data",
        nowMs + 1,
      );

      const reddit = {
        getUserById: vi.fn(async (id: string) =>
          id === "t2_failing"
            ? { id: "t2_failing", username: "FailingUser" }
            : { id: "t2_ok", username: "OkUser" },
        ),
      } as unknown as RedditClient;

      // Fault every watch on subscriberGoalsKey for FailingUser; OkUser still succeeds on run 1.
      world.plan.add({
        target: "redis",
        method: "watch",
        match: (args) => args.includes(subscriberGoalsKey),
        times: 1,
      });
      nowMs += legacyErasureRetryBackoffMs[0] + 1;
      await expect(
        processPendingLegacyErasures(reddit, redis, { nowMs }),
      ).resolves.toEqual({
        summary: {
          checked: 2,
          completed: 1,
          retried: 1,
          exhausted: 0,
          failed: 0,
          deferred: 0,
        },
      });
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_ok_post${postRecentSubscriberSuffix}`,
        ),
      ).toBe("");

      // Remaining 4 erasure failures hit the cap and clear t2_failing.
      for (
        let attempt = 1;
        attempt < maxLegacyErasureRetryAttempts;
        attempt += 1
      ) {
        world.plan.add({
          target: "redis",
          method: "watch",
          match: (args) => args.includes(subscriberGoalsKey),
          times: 1,
        });
        nowMs += legacyErasureRetryBackoffMs[attempt]!;
        const result = await processPendingLegacyErasures(reddit, redis, {
          nowMs,
        });
        expect(result).toEqual({
          summary: {
            checked: 1,
            completed: 0,
            retried: attempt < maxLegacyErasureRetryAttempts - 1 ? 1 : 0,
            exhausted: attempt === maxLegacyErasureRetryAttempts - 1 ? 1 : 0,
            failed: 0,
            deferred: 0,
          },
        });
      }

      expect(
        await redis.hGet(pendingLegacyErasureStateKey, "t2_failing"),
      ).toBeUndefined();
      expect(
        await redis.zScore(pendingLegacyErasureDueKey, "t2_failing"),
      ).toBeUndefined();
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /legacy_erasure_retry_exhausted.*"attempts":5.*"repeatCount":5.*"reason":"erasure_failed"/,
        ),
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("erases old legacy name-only entries while preserving a post-erasure re-subscription", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      await queuePendingLegacyErasure(redis, "t2_resub", "erase_self", nowMs);
      // User had an old legacy name-only entry on t3_old, then re-subscribed
      // on t3_new (which writes an order record with userId).
      await redis.hSet(subscriberStatusByUserIdKey, { t2_resub: "1" });
      await redis.hSet(subscriberGoalsKey, {
        [`t3_old${postRecentSubscriberSuffix}`]: "Dave",
        [`t3_new${postRecentSubscriberSuffix}`]: "Dave",
        [`t3_new${postRecentSubscriberOrderSuffix}`]:
          serializeRecentSubscriberOrder({
            timestamp: nowMs + 1000,
            operationId: "op-resub",
            userId: "t2_resub",
            erasureGeneration: "gen-1",
          }),
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        dave: JSON.stringify(["t3_old", "t3_new"]),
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
          completed: 1,
          retried: 0,
          exhausted: 0,
          failed: 0,
          deferred: 0,
        },
      });
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_old${postRecentSubscriberSuffix}`,
        ),
      ).toBe("");
      expect(
        await redis.hGet(
          subscriberGoalsKey,
          `t3_new${postRecentSubscriberSuffix}`,
        ),
      ).toBe("Dave");
      expect(await redis.hGet(recentSubscriberPostsByUsernameKey, "dave")).toBe(
        JSON.stringify(["t3_new"]),
      );
      expect(
        await redis.hGet(pendingLegacyErasureStateKey, "t2_resub"),
      ).toBeUndefined();
    } finally {
      info.mockRestore();
    }
  });

  it("sets TTL expiry on both queue keys, defers past deadline, and resets attempts when re-queued", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const expireSpy = vi.spyOn(redis, "expire");
      const nowMs = Date.now();

      await queuePendingLegacyErasure(
        redis,
        "t2_ttl",
        "erase_user_data",
        nowMs,
      );
      expect(expireSpy).toHaveBeenCalledWith(
        pendingLegacyErasureStateKey,
        legacyErasureStateTtlSeconds,
      );
      expect(expireSpy).toHaveBeenCalledWith(
        pendingLegacyErasureDueKey,
        legacyErasureStateTtlSeconds,
      );

      // Past deadline: defers due entry without running lookup.
      const due1 = nowMs + legacyErasureRetryBackoffMs[0];
      const getUserById = vi.fn(async () => undefined);
      const reddit = { getUserById } as unknown as RedditClient;
      await expect(
        processPendingLegacyErasures(reddit, redis, {
          nowMs: due1,
          deadlineMs: Date.now() - 1,
        }),
      ).resolves.toEqual({
        summary: {
          checked: 0,
          completed: 0,
          retried: 0,
          exhausted: 0,
          failed: 0,
          deferred: 1,
        },
      });
      expect(getUserById).not.toHaveBeenCalled();

      // One failed attempt increments attempts to 1.
      await processPendingLegacyErasures(reddit, redis, { nowMs: due1 });
      const afterFail = JSON.parse(
        (await redis.hGet(pendingLegacyErasureStateKey, "t2_ttl"))!,
      ) as { attempts: number; firstQueuedAt: number; nextRunAt: number };
      expect(afterFail.attempts).toBe(1);

      // Re-queuing resets attempts to 0 and refreshes nextRunAt while keeping firstQueuedAt.
      const requeueMs = due1 + 60_000;
      await queuePendingLegacyErasure(redis, "t2_ttl", "erase_self", requeueMs);
      const afterRequeue = JSON.parse(
        (await redis.hGet(pendingLegacyErasureStateKey, "t2_ttl"))!,
      ) as {
        attempts: number;
        firstQueuedAt: number;
        nextRunAt: number;
        source: string;
      };
      expect(afterRequeue).toEqual({
        attempts: 0,
        firstQueuedAt: nowMs,
        nextRunAt: requeueMs + legacyErasureRetryBackoffMs[0],
        source: "erase_self",
      });
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });
});
