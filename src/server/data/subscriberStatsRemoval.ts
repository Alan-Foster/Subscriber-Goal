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

export type SubscriberStatsRemovalResult =
  | { status: "removed"; keyCount: number }
  | { status: "skipped"; reason: "already_removed" }
  | {
      status: "deferred";
      reason: "migration_state_missing" | "migration_not_complete";
    };

// #361: the join log and its per-user member list are write-only; lookups read
// the per-user hashes. The log is deleted only after this install's own
// migration state confirms every log entry was indexed (confirmation rule).
// Otherwise it is kept and the deferral is logged. Repeating is harmless.
export async function removeRetiredSubscriberStatsLog(
  redis: RedisClient,
): Promise<SubscriberStatsRemovalResult> {
  const keys = [subscriberStatsKey, subscriberStatsLegacyMembersByUserIdKey];
  const present = await redis.exists(...keys);
  if (present === 0) {
    console.info(
      "[subscriberStatsRemoval] skipped retired log removal: reason=already_removed",
    );
    return { status: "skipped", reason: "already_removed" };
  }

  const version = await redis.hGet(subscriberStatsMigrationStateKey, "version");
  const migrationStatus = await redis.hGet(
    subscriberStatsMigrationStateKey,
    "status",
  );
  if (
    version !== subscriberStatsMigrationVersion ||
    migrationStatus !== "complete"
  ) {
    const reason =
      version === undefined
        ? "migration_state_missing"
        : "migration_not_complete";
    logDiagnostic("warn", "subscriber_stats_removal_deferred", {
      workflow: "subscriber_stats_removal",
      reason,
      migrationVersion: version,
      migrationStatus,
      keyCount: present,
    });
    return { status: "deferred", reason };
  }

  await redis.del(...keys);
  console.info(
    `[subscriberStatsRemoval] removed retired keys: count=${present} migration=${subscriberStatsMigrationVersion}`,
  );
  return { status: "removed", keyCount: present };
}
