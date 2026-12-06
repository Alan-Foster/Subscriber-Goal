import type { RedisClient } from "../types";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { boundedLockTtlMs, userFacingLockTtlMs } from "../utils/lockTtl";
import {
  logLeaseBusy,
  logLeaseTiming,
  recordLeaseHolder,
} from "./communityGoalLeaseDiagnostics";

export const communityGoalMutationLockKey =
  "subscriber_goal_community_mutation_v1_lock";
export const communityGoalMutationLockTtlMs = boundedLockTtlMs(
  "community_goal_mutation",
  userFacingLockTtlMs,
);

export type CommunityGoalMutationLease = {
  key: typeof communityGoalMutationLockKey;
  token: string;
};

export class CommunityGoalMutationInProgressError extends Error {
  constructor() {
    super("Another Subscriber Goal change is already in progress.");
    this.name = "CommunityGoalMutationInProgressError";
  }
}

async function takeCommunityGoalMutationLease(
  redis: RedisClient,
  nowMs: number,
): Promise<CommunityGoalMutationLease | undefined> {
  const token = await acquireRedisLock(
    redis,
    communityGoalMutationLockKey,
    communityGoalMutationLockTtlMs,
    { nowMs },
  );
  return token ? { key: communityGoalMutationLockKey, token } : undefined;
}

/**
 * Takes the lease and records its holder. Callers must release it in a
 * `finally` that starts right after this returns (see autoCreateNextGoal).
 * The holder write is capped and can't throw.
 */
export async function acquireCommunityGoalMutationLease(
  redis: RedisClient,
  nowMs = Date.now(),
  label = "unlabeled",
): Promise<CommunityGoalMutationLease | undefined> {
  const lease = await takeCommunityGoalMutationLease(redis, nowMs);
  if (lease)
    await recordLeaseHolder(
      redis,
      label,
      nowMs,
      communityGoalMutationLockTtlMs,
    );
  return lease;
}

export async function releaseCommunityGoalMutationLease(
  redis: RedisClient,
  lease: CommunityGoalMutationLease,
): Promise<void> {
  await releaseRedisLock(redis, lease.key, lease.token);
}

/**
 * Runs `operation` while holding the community-wide mutation lease.
 * `label` names the caller in timing and "lock busy" logs (#237, R-S7-01).
 */
export async function withCommunityGoalMutationLease<T>(
  redis: RedisClient,
  operation: (lease: CommunityGoalMutationLease) => Promise<T>,
  existingLease?: CommunityGoalMutationLease,
  retry?: { maxWaitMs: number; intervalMs: number },
  label = "unlabeled",
): Promise<T> {
  if (existingLease) return operation(existingLease);
  const startedAt = Date.now();
  const deadline = startedAt + (retry?.maxWaitMs ?? 0);
  let lease = await takeCommunityGoalMutationLease(redis, startedAt);
  while (!lease && retry) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(retry.intervalMs, remaining)),
    );
    lease = await takeCommunityGoalMutationLease(redis, Date.now());
  }
  const acquiredAt = Date.now();
  if (!lease) {
    await logLeaseBusy(redis, label, acquiredAt - startedAt, acquiredAt);
    throw new CommunityGoalMutationInProgressError();
  }
  try {
    // Diagnostic only, inside the try so the lease is always released.
    await recordLeaseHolder(
      redis,
      label,
      acquiredAt,
      communityGoalMutationLockTtlMs,
    );
    return await operation(lease);
  } finally {
    await releaseCommunityGoalMutationLease(redis, lease);
    logLeaseTiming(label, acquiredAt - startedAt, Date.now() - acquiredAt);
  }
}
