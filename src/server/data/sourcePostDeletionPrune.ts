import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { backgroundLockTtlMs, boundedLockTtlMs } from "../utils/lockTtl";
import { withRedisLock } from "../utils/redisOwnedLock";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import {
  parseSourcePostDeletionIntent,
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentsKey,
  type SourcePostDeletionIntent,
} from "./sourcePostDeletion";

export const sourcePostDeletionPruneCursorKey =
  "source_post_deletion_prune_cursor_v1";
export const sourcePostDeletionPruneNextRunKey =
  "source_post_deletion_prune_next_run_v1";
export const sourcePostDeletionPruneLockKey =
  "source_post_deletion_prune_lock_v1";

export const sourcePostDeletionPruneLockTtlMs = boundedLockTtlMs(
  "source_post_deletion_prune",
  backgroundLockTtlMs,
);

/**
 * Retention window for finished source-post deletion intents (#515).
 * Matches `retiredSubscriberGoalTtlSeconds` (30 days) so recent finished
 * records and lookup-only recovery evidence (#389) stay intact while old
 * records do not grow indefinitely.
 */
export const sourcePostDeletionRetentionMs = 30 * 24 * 60 * 60 * 1000;
export const sourcePostDeletionPruneIntervalMs = 24 * 60 * 60 * 1000;
export const sourcePostDeletionPruneCursorTtlSeconds = 7 * 24 * 60 * 60;
export const sourcePostDeletionPrunePageSize = 25;
export const sourcePostDeletionPruneMaxPagesPerRun = 5;

export type SourcePostDeletionPruneSummary = {
  pages: number;
  scanned: number;
  pruned: number;
  completedScan: boolean;
  deferred: boolean;
};

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function isExpiredFinishedSourceDeletionIntent(
  intent: SourcePostDeletionIntent,
  nowMs: number,
  retentionMs = sourcePostDeletionRetentionMs,
): boolean {
  if (intent.status === "dispatched") {
    const finishedAtMs = intent.dispatchedAtMs ?? intent.updatedAtMs;
    return (
      Number.isFinite(finishedAtMs) &&
      finishedAtMs > 0 &&
      nowMs - finishedAtMs >= retentionMs
    );
  }
  if (intent.status === "terminal_failed") {
    return (
      Number.isFinite(intent.updatedAtMs) &&
      intent.updatedAtMs > 0 &&
      nowMs - intent.updatedAtMs >= retentionMs
    );
  }
  return false;
}

async function pruneExpiredIntentBatch(
  redis: RedisClient,
  candidateIds: string[],
  nowMs: number,
  retentionMs: number,
): Promise<number> {
  if (candidateIds.length === 0) return 0;
  return runWatchedTransaction({
    redis,
    keys: [sourcePostDeletionIntentsKey, sourcePostDeletionDueKey],
    attempts: 3,
    prepare: async () => {
      const checks = await Promise.all(
        candidateIds.map(async (intentId) => {
          const [raw, dueScore] = await Promise.all([
            redis.hGet(sourcePostDeletionIntentsKey, intentId),
            redis.zScore(sourcePostDeletionDueKey, intentId),
          ]);
          if (raw === undefined || dueScore !== undefined) return undefined;
          const intent = parseSourcePostDeletionIntent(raw, intentId);
          return intent &&
            isExpiredFinishedSourceDeletionIntent(intent, nowMs, retentionMs)
            ? intentId
            : undefined;
        }),
      );
      const confirmed = checks.filter((id): id is string => id !== undefined);
      if (confirmed.length === 0) return { result: 0 };
      return {
        result: confirmed.length,
        write: async (tx) => {
          await tx.hDel(sourcePostDeletionIntentsKey, confirmed);
        },
      };
    },
    exhaustedError: () =>
      new Error("Source deletion intents changed during every prune attempt."),
  });
}

async function saveCursor(
  redis: RedisClient,
  cursor: number,
  nowMs: number,
): Promise<void> {
  await redis.set(sourcePostDeletionPruneCursorKey, String(cursor), {
    expiration: new Date(
      nowMs + sourcePostDeletionPruneCursorTtlSeconds * 1000,
    ),
  });
}

async function markScanComplete(
  redis: RedisClient,
  nowMs: number,
  intervalMs: number,
): Promise<void> {
  const nextRunAt = nowMs + intervalMs;
  await Promise.all([
    redis.del(sourcePostDeletionPruneCursorKey),
    redis.set(sourcePostDeletionPruneNextRunKey, String(nextRunAt), {
      expiration: new Date(nextRunAt),
    }),
  ]);
}

async function runPrunePages(
  redis: RedisClient,
  initialCursor: number,
  {
    nowMs,
    deadlineMs,
    retentionMs,
    intervalMs,
    pageSize,
    maxPages,
  }: {
    nowMs: number;
    deadlineMs: number;
    retentionMs: number;
    intervalMs: number;
    pageSize: number;
    maxPages: number;
  },
): Promise<SourcePostDeletionPruneSummary> {
  const summary: SourcePostDeletionPruneSummary = {
    pages: 0,
    scanned: 0,
    pruned: 0,
    completedScan: false,
    deferred: false,
  };
  let cursor = initialCursor;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (Date.now() >= deadlineMs) {
      summary.deferred = true;
      break;
    }
    const page = await redis.hScan(
      sourcePostDeletionIntentsKey,
      cursor,
      undefined,
      pageSize,
    );
    summary.pages += 1;
    summary.scanned += page.fieldValues.length;
    const candidates: string[] = [];
    for (const { field, value } of page.fieldValues) {
      const intent = parseSourcePostDeletionIntent(value, field);
      if (
        intent &&
        isExpiredFinishedSourceDeletionIntent(intent, nowMs, retentionMs)
      ) {
        candidates.push(field);
      }
    }
    summary.pruned += await pruneExpiredIntentBatch(
      redis,
      candidates,
      nowMs,
      retentionMs,
    );
    cursor = page.cursor;
    if (cursor === 0) {
      await markScanComplete(redis, nowMs, intervalMs);
      summary.completedScan = true;
      break;
    }
    await saveCursor(redis, cursor, nowMs);
  }
  if (!summary.completedScan && cursor > 0) {
    summary.deferred = true;
  }
  return summary;
}

/**
 * Bounded, cursor-resumable maintenance pass that prunes finished
 * (`dispatched` / `terminal_failed`) entries in `source_post_deletion_intents_v1`
 * older than the retention window while preserving active, recent, and
 * unreadable records (#515).
 */
export async function pruneFinishedSourcePostDeletionIntents(
  redis: RedisClient,
  {
    nowMs = Date.now(),
    deadlineMs = nowMs + 10_000,
    retentionMs = sourcePostDeletionRetentionMs,
    intervalMs = sourcePostDeletionPruneIntervalMs,
    pageSize = sourcePostDeletionPrunePageSize,
    maxPages = sourcePostDeletionPruneMaxPagesPerRun,
  }: {
    nowMs?: number;
    deadlineMs?: number;
    retentionMs?: number;
    intervalMs?: number;
    pageSize?: number;
    maxPages?: number;
  } = {},
): Promise<{ summary: SourcePostDeletionPruneSummary } | { skipped: string }> {
  const [savedCursorRaw, nextRunRaw] = await Promise.all([
    redis.get(sourcePostDeletionPruneCursorKey),
    redis.get(sourcePostDeletionPruneNextRunKey),
  ]);
  const savedCursor = parsePositiveInt(savedCursorRaw);
  const nextRunAt = parsePositiveInt(nextRunRaw);
  if (
    savedCursor === undefined &&
    nextRunAt !== undefined &&
    nextRunAt > nowMs
  ) {
    return { skipped: "not_due" };
  }

  const locked = await withRedisLock(
    redis,
    sourcePostDeletionPruneLockKey,
    sourcePostDeletionPruneLockTtlMs,
    async () => {
      const [currentCursorRaw, currentNextRunRaw] = await Promise.all([
        redis.get(sourcePostDeletionPruneCursorKey),
        redis.get(sourcePostDeletionPruneNextRunKey),
      ]);
      const currentCursor = parsePositiveInt(currentCursorRaw);
      const currentNextRun = parsePositiveInt(currentNextRunRaw);
      if (
        currentCursor === undefined &&
        currentNextRun !== undefined &&
        currentNextRun > nowMs
      ) {
        return { skipped: "not_due" as const };
      }
      const summary = await runPrunePages(redis, currentCursor ?? 0, {
        nowMs,
        deadlineMs,
        retentionMs,
        intervalMs,
        pageSize,
        maxPages,
      });
      if (summary.pruned > 0) {
        logDiagnostic("info", "source_post_deletion_intents_pruned", {
          workflow: "source_deletion_prune",
          phase: "maintenance",
          ...summary,
        });
      }
      return { summary };
    },
    { nowMs },
  );

  if (!locked.acquired) {
    logDiagnostic("info", "source_post_deletion_prune_skipped", {
      workflow: "source_deletion_prune",
      phase: "lock",
      reason: "lock_busy",
    });
    return { skipped: "lock_busy" };
  }
  return locked.result;
}
