import type { RedisClient } from "../types";
import { execWatchedTransaction } from "../utils/watchedTransaction";

export const appAccountRecoveryStateKey = "app_account_recovery_v1_state";

export type RecoveryStatus =
  | "pending"
  | "processing"
  | "healthy"
  | "missing"
  | "insufficient_permissions"
  | "acceptance_failed"
  | "verification_failed"
  | "exhausted";

export function toRecoveryResultStatus(
  value: string | undefined,
): RecoveryStatus {
  const statuses = new Set<RecoveryStatus>([
    "pending",
    "processing",
    "healthy",
    "missing",
    "insufficient_permissions",
    "acceptance_failed",
    "verification_failed",
    "exhausted",
  ]);
  return statuses.has(value as RecoveryStatus)
    ? (value as RecoveryStatus)
    : "pending";
}

export function isTerminalRecoveryStatus(status: string | undefined): boolean {
  return [
    "missing",
    "insufficient_permissions",
    "acceptance_failed",
    "verification_failed",
    "exhausted",
  ].includes(status ?? "");
}

/**
 * Whether moderators were told by PM that the app account was removed, and it
 * hasn't been a moderator since. A later upgrade or reinvite carries that
 * forward; a reinstall starts over (F-12-2).
 */
export function isRemovalNoticeDelivered(
  recovery: Record<string, string>,
): boolean {
  const delivered =
    recovery.reason === "removal"
      ? recovery.notification === "sent"
      : recovery.removalNotice === "sent";
  return (
    delivered &&
    recovery.status !== "healthy" &&
    recovery.status !== "insufficient_permissions" &&
    !(Number(recovery.recoveredAt || 0) >= Number(recovery.createdAt))
  );
}

/** Update only the incident and verification generation that was inspected. */
export async function updateRecoveryState(
  redis: RedisClient,
  expected: Record<string, string>,
  fields: Record<string, string>,
): Promise<boolean> {
  const tx = await redis.watch(appAccountRecoveryStateKey);
  let inMulti = false;
  try {
    const current = await redis.hGetAll(appAccountRecoveryStateKey);
    if (
      ["incidentToken", "status", "verificationToken"].some(
        (key) => current[key] !== expected[key],
      )
    ) {
      await tx.unwatch();
      return false;
    }
    await tx.multi();
    inMulti = true;
    await tx.hSet(appAccountRecoveryStateKey, fields);
    return (await execWatchedTransaction(tx)).length > 0;
  } catch (error) {
    if (inMulti) await tx.discard();
    else await tx.unwatch();
    throw error;
  }
}
