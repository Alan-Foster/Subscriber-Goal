import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";

// #348 (R-S7-02, R-S7-06): per-item failure history for the legacy
// after-subscribe migration, so a failing item is logged with a repeat count
// and first-seen time and stops retrying after a bounded window. Fields are
// removed when the item leaves the queue, and the key is deleted when the
// migration completes.
export const legacyAfterSubscribeActionMigrationAttemptsKey =
  "legacy_after_subscribe_action_migration_v3_attempts";
export const legacyAfterSubscribeActionMigrationRetryWindowMs =
  24 * 60 * 60 * 1000;

const workflow = "legacy_after_subscribe_action_migration";
const firstFailureField = (postId: string) => `${postId}:first_failed_at`;

export type LegacyMigrationFailureOutcome = "retry" | "exhausted";

/**
 * Records one failed attempt and logs it. Returns "exhausted" once the item
 * has failed for the whole retry window; the caller then marks it terminal
 * and removes it from the queue, leaving the post's stored action untouched.
 */
export async function recordLegacyMigrationFailure(
  redis: RedisClient,
  postId: string,
  error: unknown,
  nowMs = Date.now(),
): Promise<LegacyMigrationFailureOutcome> {
  let repeatCount = 1;
  let firstFailedAt = nowMs;
  try {
    const [storedCount, storedFirst] = await redis.hMGet(
      legacyAfterSubscribeActionMigrationAttemptsKey,
      [postId, firstFailureField(postId)],
    );
    if (storedFirst != null && Number.isFinite(Number(storedFirst))) {
      firstFailedAt = Number(storedFirst);
      repeatCount = (Number(storedCount) || 0) + 1;
    }
    await redis.hSet(legacyAfterSubscribeActionMigrationAttemptsKey, {
      [postId]: String(repeatCount),
      [firstFailureField(postId)]: String(firstFailedAt),
    });
  } catch (historyError) {
    // The item stays queued; without its history it simply retries.
    logDiagnostic(
      "warn",
      "migration_failure_history_failed",
      { workflow, phase: "failure_history", postId },
      historyError,
    );
  }
  logDiagnostic(
    "error",
    "migration_record_failed",
    { workflow, phase: "record", postId, repeatCount, firstFailedAt },
    error,
  );
  return nowMs - firstFailedAt >=
    legacyAfterSubscribeActionMigrationRetryWindowMs
    ? "exhausted"
    : "retry";
}

export async function clearLegacyMigrationFailure(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  await redis.hDel(legacyAfterSubscribeActionMigrationAttemptsKey, [
    postId,
    firstFailureField(postId),
  ]);
}

export function logLegacyMigrationItemBusy(postId: string): void {
  logDiagnostic("info", "migration_record_skipped", {
    workflow,
    phase: "record_lock",
    postId,
    reason: "lock_busy",
  });
}
