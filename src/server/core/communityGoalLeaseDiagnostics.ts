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

/**
 * Every caller that takes the lease. Add a new caller here: the type makes an
 * unlisted name fail the build, so a holder can always be read back.
 */
export const communityLeaseLabels = [
  "app_repair",
  "auto_create_next_goal",
  "completed_goal_reconciliation",
  "completed_update_cleanup",
  "completion_check",
  "delete_goal",
  "goal_creation",
  "goal_refresh",
  "highlight_reconciliation",
  "onboarding_lifecycle",
  "onboarding_reminder",
  "onboarding_subscriber_goal",
  "scheduled_post_displacement",
  "source_post_deletion",
] as const;

export type CommunityLeaseLabel = (typeof communityLeaseLabels)[number];

/** Who holds the lease, read back from the lock value. */
export type LeaseHolder = { label: CommunityLeaseLabel; acquiredAtMs: number };

/**
 * A unique lock token that also names its holder: `label|acquiredAtMs|uuid`.
 * The time is taken just before the lock is written, so an age worked out from
 * it includes the holder's own acquire time. The holder logs its exact hold.
 */
export function createLeaseToken(
  label: CommunityLeaseLabel,
  acquiredAtMs: number,
): string {
  return `${label}|${acquiredAtMs}|${randomUUID()}`;
}

/**
 * Undefined for a lock that expired before it was read, or one taken by an
 * earlier version, whose token was a bare UUID.
 */
export function parseLeaseHolder(
  token: string | undefined,
): LeaseHolder | undefined {
  const [name, acquiredAt, id] = (token ?? "").split("|");
  const label = communityLeaseLabels.find((known) => known === name);
  return label && id && /^\d{1,15}$/.test(acquiredAt ?? "")
    ? { label, acquiredAtMs: Number(acquiredAt) }
    : undefined;
}

/** Log fields naming the holder. `holderHeldMs` is approximate, absent when unknown. */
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
  label: CommunityLeaseLabel,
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
  label: CommunityLeaseLabel,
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
