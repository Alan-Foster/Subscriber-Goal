import { randomUUID } from "node:crypto";
import { logDiagnostic } from "../../shared/diagnostics";

// Timing and contention evidence for the community-wide mutation lease
// (silent-error audit #237, record R-S7-01). Log lines only: no Redis call,
// so diagnostics never add time to taking the lease or to a busy answer.
// The lock's own value names its holder, and taking the lock already reads it.

/** Waits at or above this are logged even when the lease was acquired. */
export const leaseWaitLogThresholdMs = 1_000;
/** Holds at or above this are logged at release. */
export const leaseHoldLogThresholdMs = 5_000;

/** Who holds the lease, read back from the lock value. */
export type LeaseHolder = { label: string; acquiredAtMs: number };

/** A unique lock token that also names its holder: `label|acquiredAtMs|uuid`. */
export function createLeaseToken(label: string, acquiredAtMs: number): string {
  return `${label}|${acquiredAtMs}|${randomUUID()}`;
}

/**
 * Undefined for a lock that expired before it was read, or one taken by an
 * earlier version, whose token was a bare UUID.
 */
export function parseLeaseHolder(
  token: string | undefined,
): LeaseHolder | undefined {
  const match = /^([a-z_]{1,64})\|(\d{1,15})\|/.exec(token ?? "");
  return match?.[1] && match[2]
    ? { label: match[1], acquiredAtMs: Number(match[2]) }
    : undefined;
}

/** Log fields naming the holder. `holderHeldMs` is absent when unknown. */
export function leaseHolderFields(holder: LeaseHolder | undefined): {
  holder: string;
  holderHeldMs?: number;
} {
  if (!holder) return { holder: "unknown" };
  return {
    holder: holder.label,
    holderHeldMs: Math.max(0, Date.now() - holder.acquiredAtMs),
  };
}

export function logLeaseBusy(
  label: string,
  waitedMs: number,
  holder: LeaseHolder | undefined,
): void {
  logDiagnostic("info", "community_lease_busy", {
    workflow: "community_goal_mutation",
    phase: "acquire",
    reason: "lock_busy",
    label,
    waitedMs,
    ...leaseHolderFields(holder),
  });
}

export function logLeaseTiming(
  label: string,
  waitedMs: number,
  heldMs: number,
): void {
  if (waitedMs < leaseWaitLogThresholdMs && heldMs < leaseHoldLogThresholdMs)
    return;
  logDiagnostic("info", "community_lease_timing", {
    workflow: "community_goal_mutation",
    phase: "release",
    label,
    waitedMs,
    heldMs,
  });
}
