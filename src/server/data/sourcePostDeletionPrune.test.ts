import { describe, expect, it, vi } from "vitest";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import {
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentsKey,
  type SourcePostDeletionIntent,
} from "./sourcePostDeletion";
import {
  pruneFinishedSourcePostDeletionIntents,
  sourcePostDeletionPruneCursorKey,
  sourcePostDeletionPruneLockKey,
  sourcePostDeletionPruneNextRunKey,
  sourcePostDeletionRetentionMs,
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
  it("prunes expired finished intents and preserves active, recent, due, and unreadable intents", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const expiredAt = nowMs - sourcePostDeletionRetentionMs - 60_000;
      const recentAt = nowMs - sourcePostDeletionRetentionMs + 60_000;

      await redis.hSet(sourcePostDeletionIntentsKey, {
        old_dispatched: JSON.stringify(
          makeIntent("old_dispatched", {
            status: "dispatched",
            dispatchedAtMs: expiredAt,
            updatedAtMs: expiredAt,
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
        recent_dispatched: JSON.stringify(
          makeIntent("recent_dispatched", {
            status: "dispatched",
            dispatchedAtMs: recentAt,
            updatedAtMs: recentAt,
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

      // Recent, active, due-indexed, and corrupt intents preserved.
      for (const keepId of [
        "recent_dispatched",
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

      // Running a second time immediately skips via the 24h throttle.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs: nowMs + 1_000 }),
      ).resolves.toEqual({ skipped: "not_due" });
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("resumes across multi-page hScan cursors, respects maxPages and deadline, and clears cursor on completion", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const expiredAt = nowMs - sourcePostDeletionRetentionMs - 1_000;

      const entries: Record<string, string> = {
        p1: JSON.stringify(makeIntent("p1", { dispatchedAtMs: expiredAt })),
        p2: JSON.stringify(makeIntent("p2", { dispatchedAtMs: expiredAt })),
        p3: JSON.stringify(makeIntent("p3", { dispatchedAtMs: expiredAt })),
      };
      await redis.hSet(sourcePostDeletionIntentsKey, entries);

      const hScanSpy = vi
        .spyOn(redis, "hScan")
        .mockImplementation(async (_key, cursor) => {
          if (cursor === 0) {
            return {
              cursor: 10,
              fieldValues: [{ field: "p1", value: entries.p1! }],
            };
          }
          if (cursor === 10) {
            return {
              cursor: 20,
              fieldValues: [{ field: "p2", value: entries.p2! }],
            };
          }
          return {
            cursor: 0,
            fieldValues: [{ field: "p3", value: entries.p3! }],
          };
        });

      // Run 1: maxPages=2 scans p1 & p2 and saves cursor 20.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs, maxPages: 2 }),
      ).resolves.toEqual({
        summary: {
          pages: 2,
          scanned: 2,
          pruned: 2,
          completedScan: false,
          deferred: true,
        },
      });
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBe("20");
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p1"),
      ).toBeUndefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p2"),
      ).toBeUndefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p3"),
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
          completedScan: false,
          deferred: true,
        },
      });
      expect(hScanSpy.mock.calls.length).toBe(callsBeforeDeadline);
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBe("20");

      // Run 3: resumes from cursor 20, prunes p3, clears cursor, and sets nextRunAt.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, {
          nowMs: nowMs + 2_000,
        }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 1,
          pruned: 1,
          completedScan: true,
          deferred: false,
        },
      });
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "p3"),
      ).toBeUndefined();
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBeUndefined();
      expect(await redis.get(sourcePostDeletionPruneNextRunKey)).toBeDefined();
    } finally {
      info.mockRestore();
    }
  });

  it("skips when lock is busy and resumes cleanly after a mid-scan failure", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const world = createFaultWorld();
      const redis = world.redis as unknown as RedisClient;
      const nowMs = Date.now();
      const expiredAt = nowMs - sourcePostDeletionRetentionMs - 1_000;

      const entries: Record<string, string> = {
        a1: JSON.stringify(makeIntent("a1", { dispatchedAtMs: expiredAt })),
        a2: JSON.stringify(makeIntent("a2", { dispatchedAtMs: expiredAt })),
      };
      await redis.hSet(sourcePostDeletionIntentsKey, entries);

      // Concurrent lock contention skips cleanly.
      await redis.set(sourcePostDeletionPruneLockKey, "other-worker", {
        expiration: new Date(nowMs + 60_000),
      });
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).resolves.toEqual({ skipped: "lock_busy" });
      await redis.del(sourcePostDeletionPruneLockKey);

      // Page 1 succeeds and saves cursor 10; page 2 throws transiently.
      let failPage2 = true;
      vi.spyOn(redis, "hScan").mockImplementation(async (_key, cursor) => {
        if (cursor === 0) {
          return {
            cursor: 10,
            fieldValues: [{ field: "a1", value: entries.a1! }],
          };
        }
        if (failPage2) {
          failPage2 = false;
          throw new Error("redis hScan transient error");
        }
        return {
          cursor: 0,
          fieldValues: [{ field: "a2", value: entries.a2! }],
        };
      });

      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs }),
      ).rejects.toThrow("redis hScan transient error");
      // Page 1 progress and saved cursor survive the mid-scan failure.
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "a1"),
      ).toBeUndefined();
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "a2"),
      ).toBeDefined();
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBe("10");

      // Retry after failure resumes at cursor 10 and finishes cleanly.
      await expect(
        pruneFinishedSourcePostDeletionIntents(redis, { nowMs: nowMs + 1_000 }),
      ).resolves.toEqual({
        summary: {
          pages: 1,
          scanned: 1,
          pruned: 1,
          completedScan: true,
          deferred: false,
        },
      });
      expect(
        await redis.hGet(sourcePostDeletionIntentsKey, "a2"),
      ).toBeUndefined();
      expect(await redis.get(sourcePostDeletionPruneCursorKey)).toBeUndefined();
    } finally {
      info.mockRestore();
    }
  });
});
