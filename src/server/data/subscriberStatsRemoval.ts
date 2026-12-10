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

/** Members removed by one zRemRangeByRank call, and fields per hScan page. */
export const retiredLogBatchSize = 1_000;
/** Redis commands of drain work per repair run, which keeps a run bounded. */
export const retiredLogMaxBatchesPerRun = 10;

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
  canContinue: () => boolean = () => true,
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
    await redis.del(...retiredLogKeys);
    console.info(
      `[subscriberStatsRemoval] removed retired keys: count=${present} migration=${subscriberStatsMigrationVersion}`,
    );
    return { status: "removed", keyCount: present };
  }
  return drainRetiredSubscriberStatsLog(redis, gap, present, canContinue);
}

async function drainRetiredSubscriberStatsLog(
  redis: RedisClient,
  reason: RetiredLogMigrationReason,
  present: number,
  canContinue: () => boolean,
): Promise<SubscriberStatsRemovalResult> {
  let batches = 0;
  const hasBatch = () => batches < retiredLogMaxBatchesPerRun && canContinue();
  let removedMembers = 0;
  let setDrained = false;
  // The members left in the set are the checkpoint: every call starts at rank
  // 0, so no cursor is saved and a repeated or overlapping run is harmless.
  while (!setDrained && hasBatch()) {
    batches += 1;
    const removed = await redis.zRemRangeByRank(
      subscriberStatsKey,
      0,
      retiredLogBatchSize - 1,
    );
    removedMembers += removed;
    setDrained = removed < retiredLogBatchSize;
  }
  // The member list goes last: erasure reads it to find usernames while the
  // set still holds entries.
  let removedFields = 0;
  let cursor = 0;
  while (setDrained && hasBatch()) {
    batches += 1;
    const page = await redis.hScan(
      subscriberStatsLegacyMembersByUserIdKey,
      cursor,
      undefined,
      retiredLogBatchSize,
    );
    const fields = page.fieldValues.map((entry) => entry.field);
    if (fields.length > 0) {
      await redis.hDel(subscriberStatsLegacyMembersByUserIdKey, fields);
      removedFields += fields.length;
    }
    cursor = page.cursor;
    if (cursor === 0) break;
  }

  const remaining = await redis.exists(...retiredLogKeys);
  if (remaining === 0) {
    console.info(
      `[subscriberStatsRemoval] drained retired keys: count=${present} members=${removedMembers} fields=${removedFields} reason=${reason}`,
    );
    return { status: "removed", keyCount: present };
  }
  logDiagnostic("info", "subscriber_stats_drain_progress", {
    workflow: "subscriber_stats_removal",
    reason,
    removedMembers,
    removedFields,
    batches,
    remainingKeyCount: remaining,
  });
  return { status: "draining", reason, removedMembers, removedFields };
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
