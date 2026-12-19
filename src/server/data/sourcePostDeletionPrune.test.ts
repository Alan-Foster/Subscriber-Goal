import { describe, expect, it, vi } from "vitest";
import {
  processPostRetirements,
  resumeIncompleteRetirement,
  retireSubscriberGoalPost,
} from "../jobs/postRetirement";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { autoCreateNextGoalSuccessorsKey } from "./autoCreateNextGoalSchedule";
import {
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentsKey,
  type SourcePostDeletionIntent,
} from "./sourcePostDeletion";
import {
  creationOperationPruneCursorKey,
  pruneFinishedSourcePostDeletionIntents,
  sourcePostDeletionPruneCursorKey,
  sourcePostDeletionPruneCursorTtlSeconds,
  sourcePostDeletionPruneIntervalMs,
  sourcePostDeletionPruneLockKey,
  sourcePostDeletionPruneNextRunKey,
  sourcePostDeletionRetentionMs,
  terminalAutomaticCreationRetentionSeconds,
} from "./sourcePostDeletionPrune";

function makeIntent(
  id: string,
  overrides: Partial<SourcePostDeletionIntent> = {},
): SourcePostDeletionIntent {
  return {
    id,
    postId: `t3_${id.replace(/[^a-z0-9]/gi, "")}`,
    subredditId: "t5_sub",
    subredditName: "TestSub",
    status: "dispatched",
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    nextAttemptMs: 2_000,
    attemptCount: 1,
    deleteAttemptCount: 1,
    lastError: null,
    ...overrides,
  };
}

describe("sourcePostDeletionPrune (#515)", () => {
  it("prunes expired finished intents using dispatchedAtMs over updatedAtMs and preserves active, recent, due, and unreadable intents", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      world.redis.detectConflicts = true;
      const redis = world.redis as unknown as RedisClient;
      const setSpy = vi.spyOn(redis, "set");
      const nowMs = Date.now();
      const expiredAt = nowMs - sourcePostDeletionRetentionMs - 60_000;
      const recentAt = nowMs - sourcePostDeletionRetentionMs + 60_000;

      await redis.hSet(sourcePostDeletionIntentsKey, {
        old_dispatched: JSON.stringify(
          makeIntent("old_dispatched", {
            status: "dispatched",
            dispatchedAtMs: expiredAt,
            updatedAtMs: recentAt,
          }),
        ),
        old_dispatched_no_ts: JSON.stringify(
          makeIntent("old_dispatched_no_ts", {
            status: "dispatched",
            updatedAtMs: expiredAt,
          }),
        ),
        old_terminal_failed: JSON.stringify(
          makeIntent("old_terminal_failed", {
            status: "terminal_failed",
            updatedAtMs: expiredAt,
          }),
        ),
        // updatedAtMs is expired, but dispatchedAtMs is recent -> must be kept.
        recent_dispatched_old_updated: JSON.stringify(
          makeIntent("recent_dispatched_old_updated", {
            status: "dispatched",
            dispatchedAtMs: recentAt,
            updatedAtMs: expiredAt,
          }),
        ),
        recent_terminal_failed: JSON.stringify(
          makeIntent("recent_terminal_failed", {
            status: "terminal_failed",
            updatedAtMs: recentAt,
          }),
        ),
        old_ready: JSON.stringify(
          makeIntent("old_ready", {
            status: "ready_to_delete",
            updatedAtMs: expiredAt,
          }),
        ),
        old_verify: JSON.stringify(
          makeIntent("old_verify", {
            status: "verify_source",
            updatedAtMs: expiredAt,
          }),
        ),
        old_dispatch_pending: JSON.stringify(
          makeIntent("old_dispatch_pending", {
            status: "dispatch_pending",
            updatedAtMs: expiredAt,
          }),
        ),
        expired_but_in_due_index: JSON.stringify(
          makeIntent("expired_but_in_due_index", {
            status: "dispatched",
            dispatchedAtMs: expiredAt,
            updatedAtMs: expiredAt,
          }),
        ),
        corrupt_json: "{not valid json",
      });
      await redis.zAdd(sourcePostDeletionDueKey, {
        member: "expired_but_in_due_index",
        score: expiredAt,
      });

      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 10,
          pruned: 3,
          creationScanned: 0,
          creationExpired: 0,
          creationFailed: 0,
          completedScan: true,
          deferred: false,
        },
      });

      // Expired finished intents removed.
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "old_dispatched"),
      ).toBeUndefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "old_dispatched_no_ts"),
      ).toBeUndefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "old_terminal_failed"),
      ).toBeUndefined();

      // Recent (including recent dispatchedAtMs with old updatedAtMs), active,
      // due-indexed, and corrupt intents preserved.
      for (const keepId of [
        "recent_dispatched_old_updated",
        "recent_terminal_failed",
        "old_ready",
        "old_verify",
        "old_dispatch_pending",
        "expired_but_in_due_index",
        "corrupt_json",
      ]) {
        expect(
          await redis.hGet(sourcePostDeletionIntentsKey, keepId),
        ).toBeDefined();
      }

      // Next-run throttle key gets the 24-hour expiration.
      expect(setSpy).toHaveBeenCalledWith(
        sourcePostDeletionPruneNextRunKey,
        String(nowMs + sourcePostDeletionPruneIntervalMs),
        { expiration: new Date(nowMs + sourcePostDeletionPruneIntervalMs) },
      );

      // Running a second time immediately skips via the 24h throttle.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs: nowMs + 1_000 }),
      ).resolves.toEqual({ skipped: "not_due" });
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("preserves an intent that becomes active between hScan and delete, and watches intent + due keys during delete", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      world.redis.detectConflicts = true;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const expiredAt = nowMs - sourcePostDeletionRetentionMs - 60_000;

      const expiredBetweenScan = JSON.stringify(
        makeIntent("mutated_after_scan", {
          status: "dispatched",
          dispatchedAtMs: expiredAt,
          updatedAtMs: expiredAt,
        }),
      );
      const expiredMidTx = JSON.stringify(
        makeIntent("mutated_mid_tx", {
          status: "dispatched",
          dispatchedAtMs: expiredAt,
          updatedAtMs: expiredAt,
        }),
      );
      await redis.hSet(sourcePostDeletionIntentsKey, {
        mutated_after_scan: expiredBetweenScan,
        mutated_mid_tx: expiredMidTx,
      });

      // 1) Mutate mutated_after_scan to active right after hScan reads it.
      vi.spyOn(redis, "hScan").mockImplementationOnce(async () => {
        await redis.hSet(sourcePostDeletionIntentsKey, {
          mutated_after_scan: JSON.stringify(
            makeIntent("mutated_after_scan", {
              status: "verify_source",
              updatedAtMs: nowMs,
            }),
          ),
        });
        return {
          cursor: 0,
          fieldValues: [
            { field: "mutated_after_scan", value: expiredBetweenScan },
            { field: "mutated_mid_tx", value: expiredMidTx },
          ],
        };
      });

      // 2) Mutate mutated_mid_tx (add to due index) right before the first
      // watched tx.exec() runs, proving WATCH catches the concurrent change.
      const realWatch = redis.watch.bind(redis);
      let injectedConflict = false;
      const watchSpy = vi
        .spyOn(redis, "watch")
        .mockImplementation(async (...keys: string[]) => {
          const tx = await realWatch(...keys);
          if (
            !injectedConflict &&
            keys.includes(sourcePostDeletionIntentsKey) &&
            keys.includes(sourcePostDeletionDueKey)
          ) {
            injectedConflict = true;
            const origExec = tx.exec.bind(tx);
            tx.exec = async () => {
              await redis.zAdd(sourcePostDeletionDueKey, {
                member: "mutated_mid_tx",
                score: nowMs,
              });
              return origExec();
            };
          }
          return tx;
        });

      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 2,
          pruned: 0,
          creationScanned: 0,
          creationExpired: 0,
          creationFailed: 0,
          completedScan: true,
          deferred: false,
        },
      });

      expect(watchSpy).toHaveBeenCalledWith(
        sourcePostDeletionIntentsKey,
        sourcePostDeletionDueKey,
      );
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "mutated_after_scan"),
      ).toBeDefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "mutated_mid_tx"),
      ).toBeDefined();
    } finally {
      info.mockRestore();
    }
  });

  it("caps default pages per run at 5, sets 7-day cursor expiry, respects deadline, and resumes to completion", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      world.redis.detectConflicts = true;
      const redis = world.redis as unknown as RedisClient;
      const setSpy = vi.spyOn(redis, "set");
      const nowMs = Date.now();
      const expiredAt = nowMs - sourcePostDeletionRetentionMs - 1_000;

      const entries: Record<string, string> = {};
      for (let i = 1; i <= 7; i += 1) {
        entries[`p${i}`] = JSON.stringify(
          makeIntent(`p${i}`, { dispatchedAtMs: expiredAt }),
        );
      }
      await redis.hSet(sourcePostDeletionIntentsKey, entries);

      const hScanSpy = vi
        .spyOn(redis, "hScan")
        .mockImplementation(async (key, cursor) => {
          if (key !== sourcePostDeletionIntentsKey) {
            return { cursor: 0, fieldValues: [] };
          }
          const idx = cursor + 1;
          const nextCursor = idx < 7 ? idx : 0;
          return {
            cursor: nextCursor,
            fieldValues: [{ field: `p${idx}`, value: entries[`p${idx}`]! }],
          };
        });

      // Run 1 (default maxPages=5): scans 5 pages and saves cursor "5" with 7-day TTL.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).resolves.toEqual({
        summary: {
          pages: 5,
          scanned: 5,
          pruned: 5,
          creationScanned: 0,
          creationExpired: 0,
          creationFailed: 0,
          completedScan: false,
          deferred: true,
        },
      });
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBe("5");
      expect(setSpy).toHaveBeenCalledWith(
        sourcePostDeletionPruneCursorKey,
        "5",
        {
          expiration: new Date(
            nowMs + sourcePostDeletionPruneCursorTtlSeconds * 1000,
          ),
        },
      );
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p5"),
      ).toBeUndefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p6"),
      ).toBeDefined();

      // Run 2: past deadline defers without calling hScan again.
      const callsBeforeDeadline = hScanSpy.mock.calls.length;
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, {
          nowMs: nowMs + 1_000,
          deadlineMs: Date.now() - 1,
        }),
      ).resolves.toEqual({
        summary: {
          pages: 0,
          scanned: 0,
          pruned: 0,
          creationScanned: 0,
          creationExpired: 0,
          creationFailed: 0,
          completedScan: false,
          deferred: true,
        },
      });
      expect(hScanSpy.mock.calls.length).toBe(callsBeforeDeadline);
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBe("5");

      // Run 3: resumes from cursor "5", prunes p6 & p7, clears cursor, and sets nextRunAt.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, {
          nowMs: nowMs + 2_000,
        }),
      ).resolves.toEqual({
        summary: {
          pages: 2,
          scanned: 2,
          pruned: 2,
          creationScanned: 0,
          creationExpired: 0,
          creationFailed: 0,
          completedScan: true,
          deferred: false,
        },
      });
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p6"),
      ).toBeUndefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p7"),
      ).toBeUndefined();
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBeUndefined();
      expect(await redis.get(sourcePostDeletionPruneNextRunKey)).toBeDefined();
    } finally {
      info.mockRestore();
    }
  });

  it("backfills 30-day expiry on existing terminal AutoGoal and onboarding creation records without extending existing TTLs or expiring in-flight records", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      world.redis.detectConflicts = true;
      const redis = world.redis as unknown as RedisClient;
      const expireSpy = vi.spyOn(redis, "expire");
      const nowMs = Date.now();

      await redis.hSet(autoCreateNextGoalSuccessorsKey, {
        t3_done: "t3_next1",
        t3_superseded: "t3_next2",
        t3_already_ttl: "t3_next3",
        t3_inflight: "t3_next4",
      });
      await redis.hSet("onboarding_subscriber_goal_v4_state", {
        status: "created",
        operationId: "onboarding:onboarding_subscriber_goal_v4:1000",
      });

      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_done", {
        status: "complete",
        postId: "t3_next1",
      });
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_superseded", {
        status: "superseded",
        postId: "t3_next2",
      });
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_already_ttl", {
        status: "retired",
        postId: "t3_next3",
      });
      // Give t3_already_ttl an existing TTL so we verify it is NOT extended.
      await redis.expire(
        "subscriber_goal_creation_v1:auto-next:t3_already_ttl",
        10_000,
      );
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_inflight", {
        status: "submission_unknown",
      });
      await redis.hSet(
        "subscriber_goal_creation_v1:onboarding:onboarding_subscriber_goal_v4:1000",
        { status: "complete", postId: "t3_onb1" },
      );
      expireSpy.mockClear();

      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 0,
          pruned: 0,
          creationScanned: 5,
          creationExpired: 3,
          creationFailed: 0,
          completedScan: true,
          deferred: false,
        },
      });

      expect(expireSpy).toHaveBeenCalledWith(
        "subscriber_goal_creation_v1:auto-next:t3_done",
        terminalAutomaticCreationRetentionSeconds,
      );
      expect(expireSpy).toHaveBeenCalledWith(
        "subscriber_goal_creation_v1:auto-next:t3_superseded",
        terminalAutomaticCreationRetentionSeconds,
      );
      expect(expireSpy).toHaveBeenCalledWith(
        "subscriber_goal_creation_v1:onboarding:onboarding_subscriber_goal_v4:1000",
        terminalAutomaticCreationRetentionSeconds,
      );
      expect(expireSpy).not.toHaveBeenCalledWith(
        "subscriber_goal_creation_v1:auto-next:t3_already_ttl",
        expect.any(Number),
      );
      expect(expireSpy).not.toHaveBeenCalledWith(
        "subscriber_goal_creation_v1:auto-next:t3_inflight",
        expect.any(Number),
      );

      // A later sweep (after 24h) sees all 3 already have TTLs and expires 0.
      expireSpy.mockClear();
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, {
          nowMs: nowMs + sourcePostDeletionPruneIntervalMs + 1_000,
        }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 0,
          pruned: 0,
          creationScanned: 5,
          creationExpired: 0,
          creationFailed: 0,
          completedScan: true,
          deferred: false,
        },
      });
      expect(expireSpy).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it("resumes creation-record sweep cursor across runs and skips when lock is busy", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      world.redis.detectConflicts = true;
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_c1", {
        status: "complete",
      });
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_c2", {
        status: "complete",
      });

      // Concurrent lock contention skips cleanly.
      await redis.set(sourcePostDeletionPruneLockKey, "other-worker", {
        expiration: new Date(nowMs + 60_000),
      });
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).resolves.toEqual({ skipped: "lock_busy" });
      await redis.del(sourcePostDeletionPruneLockKey);

      let failPage2 = true;
      vi.spyOn(redis, "hScan").mockImplementation(async (key, cursor) => {
        if (key === sourcePostDeletionIntentsKey) {
          return { cursor: 0, fieldValues: [] };
        }
        if (cursor === 0) {
          return {
            cursor: 10,
            fieldValues: [{ field: "t3_c1", value: "t3_next1" }],
          };
        }
        if (failPage2) {
          failPage2 = false;
          throw new Error("redis hScan transient error");
        }
        return {
          cursor: 0,
          fieldValues: [{ field: "t3_c2", value: "t3_next2" }],
        };
      });

      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).rejects.toThrow("redis hScan transient error");
      expect(await redis.get(creationOperationPruneCursorKey)).toBe("10");
      expect(
        await redis.expireTime("subscriber_goal_creation_v1:auto-next:t3_c1"),
      ).toBeGreaterThan(0);
      expect(
        await redis.expireTime("subscriber_goal_creation_v1:auto-next:t3_c2"),
      ).toBe(-1);

      // Retry resumes directly at creation cursor 10 and finishes cleanly.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs: nowMs + 1_000 }),
      ).resolves.toEqual({
        summary: {
          pages: 0,
          scanned: 0,
          pruned: 0,
          creationScanned: 1,
          creationExpired: 1,
          creationFailed: 0,
          completedScan: true,
          deferred: false,
        },
      });
      expect(
        await redis.expireTime("subscriber_goal_creation_v1:auto-next:t3_c2"),
      ).toBeGreaterThan(0);
      expect(await redis.get(creationOperationPruneCursorKey)).toBeUndefined();
    } finally {
      info.mockRestore();
    }
  });

  it("treats expireTime === 0 as no expiry, caps creation sweep at 5 pages, respects creation deadline, and logs one summary warning on expire failures", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();

      // 1) expireTime === 0 (Devvit 0.15 docs example) still sets the 30-day TTL.
      await redis.hSet(autoCreateNextGoalSuccessorsKey, {
        t3_zero_ttl: "t3_next_zero",
      });
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_zero_ttl", {
        status: "complete",
      });
      const expireSpy = vi.spyOn(redis, "expire");
      const expireTimeSpy = vi.spyOn(redis, "expireTime").mockResolvedValue(0);

      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 0,
          pruned: 0,
          creationScanned: 1,
          creationExpired: 1,
          creationFailed: 0,
          completedScan: true,
          deferred: false,
        },
      });
      expect(expireSpy).toHaveBeenCalledWith(
        "subscriber_goal_creation_v1:auto-next:t3_zero_ttl",
        terminalAutomaticCreationRetentionSeconds,
      );
      expireTimeSpy.mockRestore();

      // 2) Default 5-page cap on creation sweep + deadline deferral.
      const world2 = createFaultWorld();
      const redis2 = world2.redis as unknown as RedisClient;
      for (let i = 1; i <= 7; i += 1) {
        await redis2.hSet(`subscriber_goal_creation_v1:auto-next:t3_m${i}`, {
          status: "complete",
        });
      }
      const hScan2 = vi
        .spyOn(redis2, "hScan")
        .mockImplementation(async (key, cursor) => {
          if (key === sourcePostDeletionIntentsKey) {
            return { cursor: 0, fieldValues: [] };
          }
          const idx = cursor + 1;
          return {
            cursor: idx < 7 ? idx : 0,
            fieldValues: [{ field: `t3_m${idx}`, value: `t3_next${idx}` }],
          };
        });
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis2, { nowMs }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 0,
          pruned: 0,
          creationScanned: 5,
          creationExpired: 5,
          creationFailed: 0,
          completedScan: false,
          deferred: true,
        },
      });
      expect(await redis2.get(creationOperationPruneCursorKey)).toBe("5");

      // Past deadline while resuming creation sweep: defers without scanning.
      const callsBefore = hScan2.mock.calls.length;
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis2, {
          nowMs: nowMs + 1_000,
          deadlineMs: Date.now() - 1,
        }),
      ).resolves.toEqual({
        summary: {
          pages: 0,
          scanned: 0,
          pruned: 0,
          creationScanned: 0,
          creationExpired: 0,
          creationFailed: 0,
          completedScan: false,
          deferred: true,
        },
      });
      expect(hScan2.mock.calls.length).toBe(callsBefore);

      // 3) Multiple expire failures do not throw, increment creationFailed, and
      // emit a single summary warning instead of one warning per record.
      const world3 = createFaultWorld();
      const redis3 = world3.redis as unknown as RedisClient;
      await redis3.hSet(autoCreateNextGoalSuccessorsKey, {
        t3_f1: "t3_nf1",
        t3_f2: "t3_nf2",
      });
      await redis3.hSet("subscriber_goal_creation_v1:auto-next:t3_f1", {
        status: "complete",
      });
      await redis3.hSet("subscriber_goal_creation_v1:auto-next:t3_f2", {
        status: "retired",
      });
      vi.spyOn(redis3, "expire").mockRejectedValue(new Error("expire failed"));
      warn.mockClear();

      await expect(
        pruneFinishedSourcePostDeletionIntents(redis3, { nowMs }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 0,
          pruned: 0,
          creationScanned: 2,
          creationExpired: 0,
          creationFailed: 2,
          completedScan: true,
          deferred: false,
        },
      });
      const failureWarnings = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) =>
          line.includes("source_post_deletion_creation_retention_failed"),
        );
      expect(failureWarnings).toHaveLength(1);
      const perRecordWarnings = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes("goal_creation_retention_failed"));
      expect(perRecordWarnings).toEqual([]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("sets 30-day expiry on terminal creation records when retiring a source or successor post, and keeps the mapping if expire fails", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;

      // Retiring a source post sets expiry on auto-next:<sourcePostId>.
      await redis.hSet(autoCreateNextGoalSuccessorsKey, {
        t3_src1: "t3_succ1",
        t3_rev_src: "t3_succ2",
      });
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_src1", {
        status: "complete",
      });
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_rev_src", {
        status: "complete",
      });

      await retireSubscriberGoalPost(redis, "t3_src1", "deleted");
      expect(
        await redis.expireTime("subscriber_goal_creation_v1:auto-next:t3_src1"),
      ).toBeGreaterThan(0);
      expect(
        await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_src1"),
      ).toBeUndefined();

      // Retiring a successor post defers reverse-successor scanning to processPostRetirements,
      // which sets expiry on the reverse-mapped source's creation record before removing the mapping.
      await resumeIncompleteRetirement(
        redis,
        "t3_succ2",
        "test",
        Date.now() - 120_000,
      );
      await processPostRetirements(redis, Date.now() + 20_000, () => {});
      expect(
        await redis.expireTime(
          "subscriber_goal_creation_v1:auto-next:t3_rev_src",
        ),
      ).toBeGreaterThan(0);
      expect(
        await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_rev_src"),
      ).toBeUndefined();

      // If expire fails during source retirement, the mapping stays until
      // retirement retries and succeeds, which then removes the mapping.
      await redis.hSet(autoCreateNextGoalSuccessorsKey, {
        t3_fail_src: "t3_fail_succ",
      });
      await redis.hSet("subscriber_goal_creation_v1:auto-next:t3_fail_src", {
        status: "complete",
      });
      const expireSpy = vi
        .spyOn(redis, "expire")
        .mockRejectedValueOnce(new Error("expire unavailable"));
      await expect(
        retireSubscriberGoalPost(redis, "t3_fail_src", "deleted"),
      ).rejects.toThrow("Post retirement incomplete: successor_source");
      expect(
        await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_fail_src"),
      ).toBe("t3_fail_succ");
      expect(
        await redis.expireTime(
          "subscriber_goal_creation_v1:auto-next:t3_fail_src",
        ),
      ).toBe(-1);
      // Retry via retirement worker once the 60s backoff elapses: sets expiry AND removes mapping.
      const retryTime = Date.now() + 61_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(retryTime);
      try {
        await processPostRetirements(redis, retryTime + 20_000, () => {});
        expect(
          await redis.expireTime(
            "subscriber_goal_creation_v1:auto-next:t3_fail_src",
          ),
        ).toBeGreaterThan(0);
        expect(
          await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_fail_src"),
        ).toBeUndefined();

        // If expire fails during successor reverse-mapping retirement, the
        // reverse mapping stays and retirement retries until both succeed.
        await redis.hSet(autoCreateNextGoalSuccessorsKey, {
          t3_fail_rev_src: "t3_fail_rev_succ",
        });
        await redis.hSet(
          "subscriber_goal_creation_v1:auto-next:t3_fail_rev_src",
          { status: "complete" },
        );
        await resumeIncompleteRetirement(
          redis,
          "t3_fail_rev_succ",
          "test",
          retryTime - 120_000,
        );
        expireSpy.mockRejectedValueOnce(new Error("expire unavailable"));
        await processPostRetirements(redis, retryTime + 20_000, () => {});
        expect(
          await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_fail_rev_src"),
        ).toBe("t3_fail_rev_succ");
        expect(
          await redis.expireTime(
            "subscriber_goal_creation_v1:auto-next:t3_fail_rev_src",
          ),
        ).toBe(-1);
        // Retry once the 60s backoff elapses: sets expiry AND removes reverse mapping.
        const retryTime2 = retryTime + 61_000;
        nowSpy.mockReturnValue(retryTime2);
        await processPostRetirements(redis, retryTime2 + 20_000, () => {});
        expect(
          await redis.expireTime(
            "subscriber_goal_creation_v1:auto-next:t3_fail_rev_src",
          ),
        ).toBeGreaterThan(0);
        expect(
          await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_fail_rev_src"),
        ).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }
      expireSpy.mockRestore();
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });
});
