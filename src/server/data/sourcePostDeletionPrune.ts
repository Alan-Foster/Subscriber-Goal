import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { backgroundLockTtlMs, boundedLockTtlMs } from "../utils/lockTtl";
import { withRedisLock } from "../utils/redisOwnedLock";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import { autoCreateNextGoalSuccessorsKey } from "./autoCreateNextGoalSchedule";
import {
  parseSourcePostDeletionIntent,
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentsKey,
  type SourcePostDeletionIntent,
} from "./sourcePostDeletion";

export const sourcePostDeletionPruneCursorKey =
  "source_post_deletion_prune_cursor_v1";
export const creationOperationPruneCursorKey =
  "creation_operation_prune_cursor_v1";
export const sourcePostDeletionPruneNextRunKey =
  "source_post_deletion_prune_next_run_v1";
export const sourcePostDeletionPruneLockKey =
  "source_post_deletion_prune_lock_v1";

const onboardingSubscriberGoalStateKey = "onboarding_subscriber_goal_v4_state";
const creationOperationKeyPrefix = "subscriber_goal_creation_v1:";

export const sourcePostDeletionPruneLockTtlMs = boundedLockTtlMs(
  "source_post_deletion_prune",
  backgroundLockTtlMs,
);

/**
 * Retention window for finished source-post deletion intents and terminal
 * AutoGoal/onboarding creation operation hashes (#515). Matches
 * `retiredSubscriberGoalTtlSeconds` (30 days) so recent finished records,
 * lookup-only recovery evidence (#389), and replay protection stay intact
 * while old records do not grow indefinitely.
 */
export const sourcePostDeletionRetentionMs = 30 * 24 * 60 * 60 * 1000;
export const terminalAutomaticCreationRetentionSeconds = 30 * 24 * 60 * 60;
export const sourcePostDeletionPruneIntervalMs = 24 * 60 * 60 * 1000;
export const sourcePostDeletionPruneCursorTtlSeconds = 7 * 24 * 60 * 60;
export const sourcePostDeletionPrunePageSize = 25;
export const sourcePostDeletionPruneMaxPagesPerRun = 5;

export type SourcePostDeletionPruneSummary = {
  pages: number;
  scanned: number;
  pruned: number;
  creationScanned: number;
  creationExpired: number;
  creationFailed: number;
  completedScan: boolean;
  deferred: boolean;
};

export type CreationExpiryOutcome = "expired" | "skipped" | "failed";

export function isTerminalAutomaticCreationStatus(
  status: string | undefined,
): boolean {
  return (
    status === "complete" || status === "superseded" || status === "retired"
  );
}

/**
 * Sets the 30-day retention TTL on a terminal AutoGoal or onboarding creation
 * operation hash if it does not already have one (#515). Never extends an
 * existing TTL (`expireTime > 0`, handling both `0` and `-1` for no expiry)
 * and never throws to callers if Redis `expireTime`/`expire` fails.
 */
export async function ensureTerminalCreationOperationExpiry(
  redis: RedisClient,
  operationKey: string,
  knownStatus?: string,
  { logFailure = true }: { logFailure?: boolean } = {},
): Promise<{ outcome: CreationExpiryOutcome; error?: unknown }> {
  if (operationKey.includes(":manual-v2:")) return { outcome: "skipped" };
  try {
    const status = knownStatus ?? (await redis.hGet(operationKey, "status"));
    if (!isTerminalAutomaticCreationStatus(status)) {
      return { outcome: "skipped" };
    }
    if (typeof (redis as Partial<RedisClient>).expireTime === "function") {
      const currentExpireTime = await redis.expireTime(operationKey);
      if (currentExpireTime > 0) return { outcome: "skipped" };
    }
    await redis.expire(operationKey, terminalAutomaticCreationRetentionSeconds);
    return { outcome: "expired" };
  } catch (error) {
    // diagnostic-allow-silent: sweep callers set logFailure=false and log one summary warning per run.
    if (logFailure) {
      logDiagnostic(
        "warn",
        "goal_creation_retention_failed",
        {
          workflow: "create_subscriber_goal",
          phase: "operation_retention",
          operationKey,
        },
        error,
      );
    }
    return { outcome: "failed", error };
  }
}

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
  key: string,
  cursor: number,
  nowMs: number,
): Promise<void> {
  await redis.set(key, String(cursor), {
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
    redis.del(
      sourcePostDeletionPruneCursorKey,
      creationOperationPruneCursorKey,
    ),
    redis.set(sourcePostDeletionPruneNextRunKey, String(nextRunAt), {
      expiration: new Date(nextRunAt),
    }),
  ]);
}

async function runIntentPrunePages(
  redis: RedisClient,
  initialCursor: number,
  summary: SourcePostDeletionPruneSummary,
  {
    nowMs,
    deadlineMs,
    retentionMs,
    pageSize,
    maxPages,
  }: {
    nowMs: number;
    deadlineMs: number;
    retentionMs: number;
    pageSize: number;
    maxPages: number;
  },
): Promise<boolean> {
  let cursor = initialCursor;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (Date.now() >= deadlineMs) {
      summary.deferred = true;
      return false;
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
      await redis.del(sourcePostDeletionPruneCursorKey);
      return true;
    }
    await saveCursor(redis, sourcePostDeletionPruneCursorKey, cursor, nowMs);
  }
  summary.deferred = true;
  return false;
}

async function runCreationExpirySweepPages(
  redis: RedisClient,
  initialCursor: number,
  summary: SourcePostDeletionPruneSummary,
  {
    nowMs,
    deadlineMs,
    pageSize,
    maxPages,
  }: {
    nowMs: number;
    deadlineMs: number;
    pageSize: number;
    maxPages: number;
  },
): Promise<{ done: boolean; firstError?: unknown }> {
  let firstError: unknown;
  const applyExpiry = async (operationKey: string): Promise<void> => {
    summary.creationScanned += 1;
    const result = await ensureTerminalCreationOperationExpiry(
      redis,
      operationKey,
      undefined,
      { logFailure: false },
    );
    if (result.outcome === "expired") summary.creationExpired += 1;
    else if (result.outcome === "failed") {
      summary.creationFailed += 1;
      if (firstError === undefined) firstError = result.error;
    }
  };

  if (initialCursor === 0) {
    if (Date.now() >= deadlineMs) {
      summary.deferred = true;
      return { done: false, firstError };
    }
    const onboardingOpId = await redis.hGet(
      onboardingSubscriberGoalStateKey,
      "operationId",
    );
    if (onboardingOpId) {
      await applyExpiry(`${creationOperationKeyPrefix}${onboardingOpId}`);
    }
  }

  let cursor = initialCursor;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (Date.now() >= deadlineMs) {
      summary.deferred = true;
      return { done: false, firstError };
    }
    const page = await redis.hScan(
      autoCreateNextGoalSuccessorsKey,
      cursor,
      undefined,
      pageSize,
    );
    for (const { field: sourcePostId } of page.fieldValues) {
      await applyExpiry(
        `${creationOperationKeyPrefix}auto-next:${sourcePostId}`,
      );
    }
    cursor = page.cursor;
    if (cursor === 0) {
      await redis.del(creationOperationPruneCursorKey);
      return { done: true, firstError };
    }
    await saveCursor(redis, creationOperationPruneCursorKey, cursor, nowMs);
  }
  summary.deferred = true;
  return { done: false, firstError };
}

/**
 * Bounded, cursor-resumable maintenance pass that:
 * 1. Prunes finished (`dispatched` / `terminal_failed`) entries in
 *    `source_post_deletion_intents_v1` older than 30 days while preserving
 *    active, recent, due-indexed, and unreadable records.
 * 2. Backfills 30-day expirations on existing terminal AutoGoal/onboarding
 *    creation records discovered via `auto_create_next_goal_v1_successors` and
 *    `onboarding_subscriber_goal_v4_state` without extending existing TTLs (#515).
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
  const [savedIntentCursorRaw, savedCreationCursorRaw, nextRunRaw] =
    await Promise.all([
      redis.get(sourcePostDeletionPruneCursorKey),
      redis.get(creationOperationPruneCursorKey),
      redis.get(sourcePostDeletionPruneNextRunKey),
    ]);
  const hasSavedCursor =
    parsePositiveInt(savedIntentCursorRaw) !== undefined ||
    parsePositiveInt(savedCreationCursorRaw) !== undefined;
  const nextRunAt = parsePositiveInt(nextRunRaw);
  if (!hasSavedCursor && nextRunAt !== undefined && nextRunAt > nowMs) {
    return { skipped: "not_due" };
  }

  const locked = await withRedisLock(
    redis,
    sourcePostDeletionPruneLockKey,
    sourcePostDeletionPruneLockTtlMs,
    async () => {
      const [intentCursorRaw, creationCursorRaw, currentNextRunRaw] =
        await Promise.all([
          redis.get(sourcePostDeletionPruneCursorKey),
          redis.get(creationOperationPruneCursorKey),
          redis.get(sourcePostDeletionPruneNextRunKey),
        ]);
      const intentCursor = parsePositiveInt(intentCursorRaw);
      const creationCursor = parsePositiveInt(creationCursorRaw);
      const currentNextRun = parsePositiveInt(currentNextRunRaw);
      if (
        intentCursor === undefined &&
        creationCursor === undefined &&
        currentNextRun !== undefined &&
        currentNextRun > nowMs
      ) {
        return { skipped: "not_due" as const };
      }
      const summary: SourcePostDeletionPruneSummary = {
        pages: 0,
        scanned: 0,
        pruned: 0,
        creationScanned: 0,
        creationExpired: 0,
        creationFailed: 0,
        completedScan: false,
        deferred: false,
      };
      // If a creation-sweep cursor is saved, intent pruning already finished
      // in an earlier tick; resume directly at the creation sweep.
      const intentsDone =
        creationCursor !== undefined
          ? true
          : await runIntentPrunePages(redis, intentCursor ?? 0, summary, {
              nowMs,
              deadlineMs,
              retentionMs,
              pageSize,
              maxPages,
            });
      let creationFailureError: unknown;
      if (intentsDone) {
        const creations = await runCreationExpirySweepPages(
          redis,
          creationCursor ?? 0,
          summary,
          { nowMs, deadlineMs, pageSize, maxPages },
        );
        creationFailureError = creations.firstError;
        if (creations.done) {
          await markScanComplete(redis, nowMs, intervalMs);
          summary.completedScan = true;
        }
      }
      if (summary.creationFailed > 0) {
        logDiagnostic(
          "warn",
          "source_post_deletion_creation_retention_failed",
          {
            workflow: "source_deletion_prune",
            phase: "creation_retention",
            ...summary,
          },
          creationFailureError,
        );
      }
      if (summary.pruned > 0 || summary.creationExpired > 0) {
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
