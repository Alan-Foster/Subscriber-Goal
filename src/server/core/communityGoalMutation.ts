import type { RedisClient } from "../types";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { boundedLockTtlMs, userFacingLockTtlMs } from "../utils/lockTtl";
import {
  createLeaseToken,
  logLeaseBusy,
  logLeaseTiming,
  parseLeaseHolder,
  type CommunityLeaseLabel,
  type LeaseHolder,
} from "./communityGoalLeaseDiagnostics";

export const communityGoalMutationLockKey =
  "subscriber_goal_community_mutation_v1_lock";
/**
 * Bounded wait for a moderator form that meets a busy lease (R-S7-01):
 * background holders usually finish within a few seconds, and the form
 * request keeps most of its 30-second budget for its own work.
 */
export const moderatorFormLeaseRetry = { maxWaitMs: 4_000, intervalMs: 500 };

export const communityGoalMutationLockTtlMs = boundedLockTtlMs(
  "community_goal_mutation",
  userFacingLockTtlMs,
);

export type CommunityGoalMutationLease = {
  key: typeof communityGoalMutationLockKey;
  token: string;
  /** This run's own clock, started once Redis confirmed it owns the lock. */
  timing?: {
    label: CommunityLeaseLabel;
    acquiredAtMs: number;
    waitedMs: number;
  };
};

export class CommunityGoalMutationInProgressError extends Error {
  constructor() {
    super("Another Subscriber Goal change is already in progress.");
    this.name = "CommunityGoalMutationInProgressError";
  }
}

/**
 * Takes the lease without waiting. `label` is stored in the lock value so a
 * caller that finds it busy can say who holds it; `onBusy` receives that holder.
 */
export async function acquireCommunityGoalMutationLease(
  redis: RedisClient,
  nowMs: number,
  label: CommunityLeaseLabel,
  onBusy?: (holder: LeaseHolder | undefined) => void,
): Promise<CommunityGoalMutationLease | undefined> {
  const startedAt = Date.now();
  const token = await acquireRedisLock(
    redis,
    communityGoalMutationLockKey,
    communityGoalMutationLockTtlMs,
    {
      nowMs,
      token: createLeaseToken(label, startedAt),
      onBusy: (ownerToken) => onBusy?.(parseLeaseHolder(ownerToken)),
    },
  );
  if (!token) return undefined;
  const acquiredAtMs = Date.now();
  return {
    key: communityGoalMutationLockKey,
    token,
    timing: { label, acquiredAtMs, waitedMs: acquiredAtMs - startedAt },
  };
}

/** Releases the lease and logs a long wait or hold. */
export async function releaseCommunityGoalMutationLease(
  redis: RedisClient,
  lease: CommunityGoalMutationLease,
  waitedMs = lease.timing?.waitedMs ?? 0,
): Promise<void> {
  await releaseRedisLock(redis, lease.key, lease.token);
  if (lease.timing) {
    const { label, acquiredAtMs } = lease.timing;
    logLeaseTiming(label, waitedMs, Date.now() - acquiredAtMs);
  }
}

/**
 * Runs `operation` while holding the community-wide mutation lease.
 * `label` names the caller in timing and "lock busy" logs (#237, R-S7-01). It is
 * required so that no caller can hold or wait for the lease unnamed.
 */
export async function withCommunityGoalMutationLease<T>(
  redis: RedisClient,
  operation: (lease: CommunityGoalMutationLease) => Promise<T>,
  existingLease: CommunityGoalMutationLease | undefined,
  retry: { maxWaitMs: number; intervalMs: number } | undefined,
  label: CommunityLeaseLabel,
): Promise<T> {
  if (existingLease) return operation(existingLease);
  const startedAt = Date.now();
  const deadline = startedAt + (retry?.maxWaitMs ?? 0);
  let holder: LeaseHolder | undefined;
  const acquire = (nowMs: number) =>
    acquireCommunityGoalMutationLease(redis, nowMs, label, (busyHolder) => {
      holder = busyHolder;
    });
  let lease = await acquire(startedAt);
  while (!lease && retry) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(retry.intervalMs, remaining)),
    );
    lease = await acquire(Date.now());
  }
  const waitedMs = Date.now() - startedAt;
  if (!lease) {
    logLeaseBusy(label, waitedMs, holder);
    throw new CommunityGoalMutationInProgressError();
  }
  try {
    return await operation(lease);
  } finally {
    await releaseCommunityGoalMutationLease(redis, lease, waitedMs);
  }
}
