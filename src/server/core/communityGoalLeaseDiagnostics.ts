import { logDiagnostic } from "../../shared/diagnostics";

// Timing and contention evidence for the community-wide mutation lease
// (silent-error audit #237, record R-S7-01). Log lines only: no Redis call,
// so diagnostics never add time to taking the lease or to a busy answer.
// The caller holding the lease for long is named by community_lease_timing.

/** Waits at or above this are logged even when the lease was acquired. */
export const leaseWaitLogThresholdMs = 1_000;
/** Holds at or above this are logged at release. */
export const leaseHoldLogThresholdMs = 5_000;

export function logLeaseBusy(label: string, waitedMs: number): void {
  logDiagnostic("info", "community_lease_busy", {
    workflow: "community_goal_mutation",
    phase: "acquire",
    reason: "lock_busy",
    label,
    waitedMs,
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
