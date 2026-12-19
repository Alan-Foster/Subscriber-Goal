import { logDiagnostic } from "../../shared/diagnostics";
import type { RedditClient, RedisClient } from "../types";
import { backgroundLockTtlMs, boundedLockTtlMs } from "../utils/lockTtl";
import { withRedisLock } from "../utils/redisOwnedLock";
import { eraseFromRecentSubscribers } from "./recentSubscribers";

export const pendingLegacyErasureDueKey =
  "subscriber_legacy_erasure_retry_due_v1";
export const pendingLegacyErasureStateKey =
  "subscriber_legacy_erasure_retry_state_v1";
export const pendingLegacyErasureLockKey =
  "subscriber_legacy_erasure_retry_lock_v1";

export const legacyErasureLockTtlMs = boundedLockTtlMs(
  "legacy_erasure_retry",
  backgroundLockTtlMs,
);

/**
 * Bounded retry schedule (~31 hours total) for transient username lookup
 * failures during ID-only erasure (#514). Caps retention of userIds so
 * permanently deleted accounts (#458) are not kept indefinitely.
 */
export const legacyErasureRetryBackoffMs = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
] as const;

export const maxLegacyErasureRetryAttempts = legacyErasureRetryBackoffMs.length;
export const legacyErasureBatchLimit = 10;
export const legacyErasureStateTtlSeconds = 7 * 24 * 60 * 60;

export type LegacyErasureSource = "erase_user_data" | "erase_self";

type PendingLegacyErasureState = {
  attempts: number;
  firstQueuedAt: number;
  nextRunAt: number;
  source: LegacyErasureSource;
};

export type LegacyErasureRetrySummary = {
  checked: number;
  completed: number;
  retried: number;
  exhausted: number;
  failed: number;
  deferred: number;
};

function normalizeUserId(
  value: string | undefined,
): `t2_${string}` | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().toLowerCase();
  const prefixed = trimmed.startsWith("t2_") ? trimmed : `t2_${trimmed}`;
  return /^t2_[a-z0-9]+$/.test(prefixed)
    ? (prefixed as `t2_${string}`)
    : undefined;
}

function parsePendingState(raw: string): PendingLegacyErasureState | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<PendingLegacyErasureState>;
    if (
      typeof parsed.attempts === "number" &&
      Number.isInteger(parsed.attempts) &&
      parsed.attempts >= 0 &&
      typeof parsed.firstQueuedAt === "number" &&
      Number.isFinite(parsed.firstQueuedAt) &&
      typeof parsed.nextRunAt === "number" &&
      Number.isFinite(parsed.nextRunAt) &&
      (parsed.source === "erase_user_data" || parsed.source === "erase_self")
    ) {
      return {
        attempts: parsed.attempts,
        firstQueuedAt: parsed.firstQueuedAt,
        nextRunAt: parsed.nextRunAt,
        source: parsed.source,
      };
    }
    return undefined;
  } catch (error) {
    logDiagnostic(
      "warn",
      "legacy_erasure_retry_state_invalid",
      { workflow: "legacy_erasure_retry", reason: "parse_error" },
      error,
    );
    return undefined;
  }
}

async function savePendingState(
  redis: RedisClient,
  userId: `t2_${string}`,
  state: PendingLegacyErasureState,
): Promise<void> {
  await Promise.all([
    redis.hSet(pendingLegacyErasureStateKey, {
      [userId]: JSON.stringify(state),
    }),
    redis.zAdd(pendingLegacyErasureDueKey, {
      member: userId,
      score: state.nextRunAt,
    }),
  ]);
  await Promise.all([
    redis.expire(pendingLegacyErasureStateKey, legacyErasureStateTtlSeconds),
    redis.expire(pendingLegacyErasureDueKey, legacyErasureStateTtlSeconds),
  ]);
}

async function clearPendingState(
  redis: RedisClient,
  userId: string,
): Promise<void> {
  await Promise.all([
    redis.zRem(pendingLegacyErasureDueKey, [userId]),
    redis.hDel(pendingLegacyErasureStateKey, [userId]),
  ]);
}

/**
 * Queues a bounded background retry when ID-only erasure hits `username_unknown`
 * so legacy name-only recent-subscriber entries can be cleared once username
 * ownership is positively verified via `reddit.getUserById(userId)`.
 */
export async function queuePendingLegacyErasure(
  redis: RedisClient,
  rawUserId: string,
  source: LegacyErasureSource,
  nowMs = Date.now(),
): Promise<boolean> {
  const userId = normalizeUserId(rawUserId);
  if (!userId) return false;
  const existingRaw = await redis.hGet(pendingLegacyErasureStateKey, userId);
  const existing = existingRaw ? parsePendingState(existingRaw) : undefined;
  const firstDueAt = nowMs + legacyErasureRetryBackoffMs[0];
  const state: PendingLegacyErasureState = {
    attempts: 0,
    firstQueuedAt: existing ? existing.firstQueuedAt : nowMs,
    nextRunAt: firstDueAt,
    source,
  };
  await savePendingState(redis, userId, state);
  logDiagnostic("info", "legacy_erasure_retry_queued", {
    workflow: "legacy_erasure_retry",
    phase: "queue",
    source: state.source,
    attempts: state.attempts,
    nextRunAt: state.nextRunAt,
    maxAttempts: maxLegacyErasureRetryAttempts,
  });
  return true;
}

async function resolveVerifiedUsername(
  reddit: RedditClient,
  userId: `t2_${string}`,
): Promise<{ username?: string; error?: unknown }> {
  try {
    const user = await reddit.getUserById(userId);
    if (
      user &&
      typeof user.username === "string" &&
      user.username.trim().length > 0 &&
      normalizeUserId(user.id) === userId
    ) {
      return { username: user.username.trim() };
    }
    return {};
  } catch (error) {
    logDiagnostic(
      "warn",
      "legacy_erasure_username_lookup_failed",
      { workflow: "legacy_erasure_retry", phase: "identity_lookup" },
      error,
    );
    return { error };
  }
}

async function recordRetryFailure(
  redis: RedisClient,
  userId: `t2_${string}`,
  state: PendingLegacyErasureState,
  nowMs: number,
  reason: "lookup_failed" | "username_unverified" | "erasure_failed",
  error: unknown,
  summary: LegacyErasureRetrySummary,
): Promise<void> {
  const nextAttempts = state.attempts + 1;
  if (nextAttempts >= maxLegacyErasureRetryAttempts) {
    await clearPendingState(redis, userId);
    summary.exhausted += 1;
    logDiagnostic(
      "warn",
      "legacy_erasure_retry_exhausted",
      {
        workflow: "legacy_erasure_retry",
        phase: "process",
        source: state.source,
        attempts: nextAttempts,
        repeatCount: nextAttempts,
        firstSeenAt: state.firstQueuedAt,
        reason,
      },
      error,
    );
    return;
  }

  const delayMs =
    legacyErasureRetryBackoffMs[nextAttempts] ??
    legacyErasureRetryBackoffMs[legacyErasureRetryBackoffMs.length - 1] ??
    24 * 60 * 60 * 1000;
  const nextRunAt = nowMs + delayMs;
  await savePendingState(redis, userId, {
    ...state,
    attempts: nextAttempts,
    nextRunAt,
  });
  summary.retried += 1;
  logDiagnostic(
    "warn",
    "legacy_erasure_retry_deferred",
    {
      workflow: "legacy_erasure_retry",
      phase: "process",
      source: state.source,
      attempts: nextAttempts,
      repeatCount: nextAttempts,
      firstSeenAt: state.firstQueuedAt,
      nextRunAt,
      reason,
    },
    error,
  );
}

async function processSinglePendingLegacyErasure(
  reddit: RedditClient,
  redis: RedisClient,
  rawUserId: string,
  nowMs: number,
  deadlineMs: number,
  summary: LegacyErasureRetrySummary,
): Promise<void> {
  const userId = normalizeUserId(rawUserId);
  const rawState = await redis.hGet(pendingLegacyErasureStateKey, rawUserId);
  const state = rawState ? parsePendingState(rawState) : undefined;
  if (!userId || !state) {
    await clearPendingState(redis, rawUserId);
    logDiagnostic("warn", "legacy_erasure_retry_state_invalid", {
      workflow: "legacy_erasure_retry",
      phase: "process",
      reason: !userId ? "invalid_user_id" : "missing_or_invalid_state",
    });
    return;
  }

  summary.checked += 1;
  const lookup = await resolveVerifiedUsername(reddit, userId);
  if (lookup.username) {
    try {
      await eraseFromRecentSubscribers(
        redis,
        lookup.username,
        userId,
        deadlineMs,
        { legacyOnly: true },
      );
    } catch (error) {
      // diagnostic-allow-silent: logged with repeatCount and firstSeenAt by recordRetryFailure.
      await recordRetryFailure(
        redis,
        userId,
        state,
        nowMs,
        "erasure_failed",
        error,
        summary,
      );
      return;
    }
    await clearPendingState(redis, userId);
    summary.completed += 1;
    logDiagnostic("info", "legacy_erasure_retry_completed", {
      workflow: "legacy_erasure_retry",
      phase: "process",
      source: state.source,
      attempts: state.attempts + 1,
    });
    return;
  }

  await recordRetryFailure(
    redis,
    userId,
    state,
    nowMs,
    lookup.error ? "lookup_failed" : "username_unverified",
    lookup.error,
    summary,
  );
}

/**
 * Drains a bounded batch of due `username_unknown` legacy erasure retries.
 * Protected by an owned Redis lock; safe under concurrent or repeated runs.
 */
export async function processPendingLegacyErasures(
  reddit: RedditClient,
  redis: RedisClient,
  {
    nowMs = Date.now(),
    deadlineMs = nowMs + 10_000,
  }: { nowMs?: number; deadlineMs?: number } = {},
): Promise<{ summary: LegacyErasureRetrySummary } | { skipped: string }> {
  const peek = await redis.zRange(pendingLegacyErasureDueKey, 0, nowMs, {
    by: "score",
    limit: { offset: 0, count: legacyErasureBatchLimit },
  });
  if (peek.length === 0) return { skipped: "none_due" };

  const locked = await withRedisLock(
    redis,
    pendingLegacyErasureLockKey,
    legacyErasureLockTtlMs,
    async () => {
      const summary: LegacyErasureRetrySummary = {
        checked: 0,
        completed: 0,
        retried: 0,
        exhausted: 0,
        failed: 0,
        deferred: 0,
      };
      const due = await redis.zRange(pendingLegacyErasureDueKey, 0, nowMs, {
        by: "score",
        limit: { offset: 0, count: legacyErasureBatchLimit },
      });
      for (const { member } of due) {
        if (Date.now() >= deadlineMs) {
          summary.deferred += 1;
          continue;
        }
        try {
          await processSinglePendingLegacyErasure(
            reddit,
            redis,
            member,
            nowMs,
            deadlineMs,
            summary,
          );
        } catch (error) {
          summary.failed += 1;
          logDiagnostic(
            "error",
            "legacy_erasure_retry_failed",
            { workflow: "legacy_erasure_retry", phase: "process" },
            error,
          );
        }
      }
      return summary;
    },
    { nowMs },
  );

  if (!locked.acquired) {
    logDiagnostic("info", "legacy_erasure_retry_skipped", {
      workflow: "legacy_erasure_retry",
      phase: "lock",
      reason: "lock_busy",
    });
    return { skipped: "lock_busy" };
  }
  return { summary: locked.result };
}
