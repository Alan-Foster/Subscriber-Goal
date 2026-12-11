import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
} from "./subscriberStatsKeys";

// Written by the retired user_id_hash_v1 index migration (removed in f82c0e0).
// Each install records its own completion here.
export const subscriberStatsMigrationStateKey =
  "subscriber_stats_migration_state";
export const subscriberStatsMigrationVersion = "user_id_hash_v1";

/** Members removed by one zRemRangeByRank call, fields per hScan page and per hDel. */
export const retiredLogBatchSize = 1_000;
/**
 * Drain commands (zRemRangeByRank, hScan, hDel) per repair run. With the fixed
 * overhead (exists, two hGet, the drain state read and write, a final exists)
 * one run makes at most 16 Redis calls.
 */
export const retiredLogMaxBatchesPerRun = 10;
/**
 * A drain command starts only while more than this much of the run remains.
 * The rest is kept for the calls that finish a run (a final exists, the drain
 * state write or delete) and for the job runner to save the next due time
 * (#387 review). Like the repair flair checkpoint reserve, it is sized for a
 * few Redis calls; production latency is not measured.
 */
export const retiredLogFinishReserveMs = 2_000;

// New in #387. Holds the member-list scan cursor and the repeat count between
// repair runs. Expires after 30 days and is deleted when the drain finishes.
export const subscriberStatsDrainStateKey = "subscriber_stats_drain_state";
const drainStateTtlMs = 30 * 24 * 60 * 60 * 1_000;

export type SubscriberStatsRemovalResult =
  | { status: "removed"; keyCount: number }
  | { status: "skipped"; reason: "already_removed" }
  | {
      status: "draining";
      reason: RetiredLogMigrationReason;
      removedMembers: number;
      removedFields: number;
    };

type RetiredLogMigrationReason =
  "migration_state_missing" | "migration_not_complete";

type DrainState = { hashCursor: number; runs: number; firstSeenAtMs: number };

const retiredLogKeys = [
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
];

/** undefined means this install's own migration state confirms completion. */
async function readMigrationGap(
  redis: RedisClient,
): Promise<RetiredLogMigrationReason | undefined> {
  const version = await redis.hGet(subscriberStatsMigrationStateKey, "version");
  const status = await redis.hGet(subscriberStatsMigrationStateKey, "status");
  if (version === subscriberStatsMigrationVersion && status === "complete") {
    return undefined;
  }
  return version === undefined
    ? "migration_state_missing"
    : "migration_not_complete";
}

// #361, #387: the join log and its per-user member list are write-only;
// lookups read the per-user hashes. With a completed migration both keys are
// deleted at once. Otherwise some entries may never have been indexed, so the
// log is drained in bounded chunks without reading it (maintainer decision on
// #387), and erasure reports partial until it is gone. Repeating is harmless.
export async function removeRetiredSubscriberStatsLog(
  redis: RedisClient,
  remainingMs: () => number = () => Number.POSITIVE_INFINITY,
  nowMs = Date.now(),
): Promise<SubscriberStatsRemovalResult> {
  const present = await redis.exists(...retiredLogKeys);
  if (present === 0) {
    console.info(
      "[subscriberStatsRemoval] skipped retired log removal: reason=already_removed",
    );
    return { status: "skipped", reason: "already_removed" };
  }

  const gap = await readMigrationGap(redis);
  if (gap === undefined) {
    await redis.del(...retiredLogKeys, subscriberStatsDrainStateKey);
    console.info(
      `[subscriberStatsRemoval] removed retired keys: count=${present} migration=${subscriberStatsMigrationVersion}`,
    );
    return { status: "removed", keyCount: present };
  }
  return drainRetiredSubscriberStatsLog(
    redis,
    gap,
    present,
    remainingMs,
    nowMs,
  );
}

type CommandBudget = { take(): boolean; readonly used: number };

/** Counts every drain command and checks the time left before each one. */
function createCommandBudget(remainingMs: () => number): CommandBudget {
  let used = 0;
  return {
    take() {
      if (used >= retiredLogMaxBatchesPerRun) return false;
      if (remainingMs() <= retiredLogFinishReserveMs) return false;
      used += 1;
      return true;
    },
    get used() {
      return used;
    },
  };
}

// Cursor 0 restarts the scan, which is always safe.
const drainStateInvalidContext = {
  workflow: "subscriber_stats_removal",
  phase: "drain_state",
  reason: "unparseable_state_reset",
};

async function readDrainState(
  redis: RedisClient,
  nowMs: number,
): Promise<DrainState> {
  const fresh = { hashCursor: 0, runs: 0, firstSeenAtMs: nowMs };
  const raw = await redis.get(subscriberStatsDrainStateKey);
  if (raw === undefined) return fresh;
  let parsed: Partial<DrainState>;
  try {
    parsed = JSON.parse(raw) as Partial<DrainState>;
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_stats_drain_state_invalid",
      drainStateInvalidContext,
      error,
    );
    return fresh;
  }
  const valid = [parsed.hashCursor, parsed.runs, parsed.firstSeenAtMs].every(
    (value) => Number.isSafeInteger(value) && (value as number) >= 0,
  );
  if (valid) return parsed as DrainState;
  logDiagnostic(
    "warn",
    "subscriber_stats_drain_state_invalid",
    drainStateInvalidContext,
  );
  return fresh;
}

// The members left in the set are the checkpoint: every call starts at rank
// 0, so a repeated or overlapping run is harmless.
async function drainSortedSet(
  redis: RedisClient,
  budget: CommandBudget,
): Promise<{ removed: number; drained: boolean }> {
  let removed = 0;
  while (budget.take()) {
    const count = await redis.zRemRangeByRank(
      subscriberStatsKey,
      0,
      retiredLogBatchSize - 1,
    );
    removed += count;
    if (count < retiredLogBatchSize) return { removed, drained: true };
  }
  return { removed, drained: false };
}

// The scan cursor is saved between runs, because hScan may return empty pages
// with a nonzero cursor. A page's cursor is kept only once all of its fields
// are deleted; an unfinished page is scanned again (deleted fields are gone).
async function drainMemberList(
  redis: RedisClient,
  budget: CommandBudget,
  startCursor: number,
): Promise<{ removed: number; cursor: number; complete: boolean }> {
  let cursor = startCursor;
  let removed = 0;
  while (budget.take()) {
    const page = await redis.hScan(
      subscriberStatsLegacyMembersByUserIdKey,
      cursor,
      undefined,
      retiredLogBatchSize,
    );
    // COUNT is only a hint, so deletes are capped per command.
    const fields = page.fieldValues.map((entry) => entry.field);
    for (let at = 0; at < fields.length; at += retiredLogBatchSize) {
      if (!budget.take()) return { removed, cursor, complete: false };
      const chunk = fields.slice(at, at + retiredLogBatchSize);
      await redis.hDel(subscriberStatsLegacyMembersByUserIdKey, chunk);
      removed += chunk.length;
    }
    cursor = page.cursor;
    if (cursor === 0) return { removed, cursor, complete: true };
  }
  return { removed, cursor, complete: false };
}

async function drainRetiredSubscriberStatsLog(
  redis: RedisClient,
  reason: RetiredLogMigrationReason,
  present: number,
  remainingMs: () => number,
  nowMs: number,
): Promise<SubscriberStatsRemovalResult> {
  const state = await readDrainState(redis, nowMs);
  const budget = createCommandBudget(remainingMs);
  const set = await drainSortedSet(redis, budget);
  // The member list goes last: erasure reads it while the set holds entries.
  const list = set.drained
    ? await drainMemberList(redis, budget, state.hashCursor)
    : { removed: 0, cursor: state.hashCursor, complete: false };
  // Only a finished pass is confirmed with exists; a run stopped by its
  // budget skips that read and saves its checkpoint.
  const remaining = list.complete ? await redis.exists(...retiredLogKeys) : -1;
  if (remaining === 0) {
    await redis.del(subscriberStatsDrainStateKey);
    console.info(
      `[subscriberStatsRemoval] drained retired keys: count=${present} members=${set.removed} fields=${list.removed} runs=${state.runs + 1} reason=${reason}`,
    );
    return { status: "removed", keyCount: present };
  }
  const next: DrainState = {
    ...state,
    // A finished pass that still finds keys starts over at cursor 0.
    hashCursor: list.complete ? 0 : list.cursor,
    runs: state.runs + 1,
  };
  await redis.set(subscriberStatsDrainStateKey, JSON.stringify(next), {
    expiration: new Date(nowMs + drainStateTtlMs),
  });
  logDiagnostic("info", "subscriber_stats_drain_progress", {
    workflow: "subscriber_stats_removal",
    reason,
    removedMembers: set.removed,
    removedFields: list.removed,
    commands: budget.used,
    repeatCount: next.runs,
    firstSeenAtMs: next.firstSeenAtMs,
  });
  return {
    status: "draining",
    reason,
    removedMembers: set.removed,
    removedFields: list.removed,
  };
}

/**
 * True while the retired log may still hold entries that were never indexed,
 * so an erasure cannot prove it found everything (#387). A failed check is
 * not proof either, so it also returns true.
 */
export async function retiredSubscriberLogMayHoldUnindexedMembers(
  redis: RedisClient,
): Promise<boolean> {
  try {
    if ((await redis.exists(...retiredLogKeys)) === 0) return false;
    return (await readMigrationGap(redis)) !== undefined;
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_stats_retired_log_check_failed",
      { workflow: "subscriber_erasure", phase: "retired_log_check" },
      error,
    );
    return true;
  }
}
