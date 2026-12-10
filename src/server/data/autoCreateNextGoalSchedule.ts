import {
  rearmAutomaticGoalReconciliation,
  beginAutomaticGoalRetryGeneration,
  resetAutomaticGoalPrerequisiteRetry,
} from "../core/automaticGoalRetry";
import type { RedisClient } from "../types";

export const autoCreateNextGoalQueueKey = "auto_create_next_goal_queue";

export const autoCreateNextGoalSuccessorsKey =
  "auto_create_next_goal_v1_successors";

export const autoCreateNextGoalRetryAttemptsKey =
  "auto_create_next_goal_retry_attempts_v1";

export const autoCreateNextGoalExhaustedKey =
  "auto_create_next_goal_exhausted_v1";

export const autoCreateNextGoalReconciliationExhaustedKey =
  "auto_create_next_goal_reconciliation_exhausted_v1";

export const autoCreateNextGoalRetryDelayMs = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
  180 * 60 * 1000,
] as const;

export const autoCreateNextGoalDelayMs = 24 * 60 * 60 * 1000;

export async function scheduleAutoCreateNextGoal(
  redis: RedisClient,
  postId: string,
  completedTime: number,
): Promise<void> {
  await Promise.all([
    resetAutomaticGoalPrerequisiteRetry(redis, `auto-next:${postId}`),
    redis.zAdd(autoCreateNextGoalQueueKey, {
      member: postId,
      score: completedTime + autoCreateNextGoalDelayMs,
    }),
    redis.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]),
    redis.hDel(autoCreateNextGoalExhaustedKey, [postId]),
  ]);
}

export type AutoCreateNextGoalRepairResult = {
  status: "scheduled" | "queued" | "retrying" | "exhausted";
  runAt?: number;
  failureCount: number;
};

export async function repairAutoCreateNextGoal(
  redis: RedisClient,
  postId: string,
  completedTime: number,
  nowMs = Date.now(),
  rearmExhausted = false,
): Promise<AutoCreateNextGoalRepairResult> {
  const [queuedAt, rawFailureCount, exhausted, reconciliationExhausted] =
    await Promise.all([
      getAutoCreateNextGoalRunAt(redis, postId),
      redis.hGet(autoCreateNextGoalRetryAttemptsKey, postId),
      redis.hGet(autoCreateNextGoalExhaustedKey, postId),
      redis.hGet(autoCreateNextGoalReconciliationExhaustedKey, postId),
    ]);
  let failureCount = Number(rawFailureCount) || 0;
  if (
    reconciliationExhausted &&
    rearmExhausted &&
    (await rearmAutomaticGoalReconciliation(
      redis,
      reconciliationExhausted,
      nowMs,
      true,
    ))
  ) {
    await redis.hDel(autoCreateNextGoalReconciliationExhaustedKey, [postId]);
    const runAt = Math.max(
      queuedAt ?? nowMs,
      completedTime + autoCreateNextGoalDelayMs,
    );
    await scheduleAutoCreateNextGoalReconciliation(redis, postId, runAt);
    return { status: "scheduled", runAt, failureCount };
  }
  if (reconciliationExhausted) {
    await redis.zRem(autoCreateNextGoalQueueKey, [postId]);
    return { status: "exhausted", failureCount };
  }
  if (queuedAt !== undefined) {
    return {
      status: failureCount > 0 ? "retrying" : "queued",
      runAt: queuedAt,
      failureCount,
    };
  }
  if (
    rearmExhausted &&
    (exhausted || failureCount > autoCreateNextGoalRetryDelayMs.length)
  ) {
    await beginAutomaticGoalRetryGeneration(redis, `auto-next:${postId}`);
    await Promise.all([
      redis.hDel(autoCreateNextGoalExhaustedKey, [postId]),
      redis.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]),
    ]);
    failureCount = 0;
  } else if (exhausted) {
    return {
      status: "exhausted",
      failureCount: Number(exhausted) || failureCount,
    };
  }
  const retryDelay = autoCreateNextGoalRetryDelayMs[failureCount - 1];
  if (failureCount > 0 && retryDelay !== undefined) {
    const runAt = nowMs + retryDelay;
    await redis.zAdd(autoCreateNextGoalQueueKey, {
      member: postId,
      score: runAt,
    });
    return { status: "retrying", runAt, failureCount };
  }
  if (failureCount > autoCreateNextGoalRetryDelayMs.length) {
    await redis.hSet(autoCreateNextGoalExhaustedKey, {
      [postId]: String(failureCount),
    });
    return { status: "exhausted", failureCount };
  }

  const runAt = completedTime + autoCreateNextGoalDelayMs;
  await Promise.all([
    redis.zAdd(autoCreateNextGoalQueueKey, { member: postId, score: runAt }),
    redis.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]),
  ]);
  return { status: "scheduled", runAt, failureCount: 0 };
}

export async function scheduleAutoCreateNextGoalReconciliation(
  redis: RedisClient,
  postId: string,
  nextRunAt: number,
): Promise<void> {
  await redis.zAdd(autoCreateNextGoalQueueKey, {
    member: postId,
    score: nextRunAt,
  });
}

export async function markAutoCreateNextGoalReconciliationExhausted(
  redis: RedisClient,
  postId: string,
  operationId: string,
): Promise<void> {
  await Promise.all([
    redis.zRem(autoCreateNextGoalQueueKey, [postId]),
    redis.hSet(autoCreateNextGoalReconciliationExhaustedKey, {
      [postId]: operationId,
    }),
  ]);
}

export async function markAutoCreateNextGoalExhausted(
  redis: RedisClient,
  postId: string,
  failureCount: number,
): Promise<void> {
  await Promise.all([
    redis.zRem(autoCreateNextGoalQueueKey, [postId]),
    redis.hSet(autoCreateNextGoalExhaustedKey, {
      [postId]: String(failureCount),
    }),
  ]);
}

export async function recordAutoCreateNextGoalFailure(
  redis: RedisClient,
  postId: string,
  nowMs: number,
): Promise<{ failureCount: number; retryAt: number | null }> {
  const failureCount = await redis.hIncrBy(
    autoCreateNextGoalRetryAttemptsKey,
    postId,
    1,
  );
  const retryDelay = autoCreateNextGoalRetryDelayMs[failureCount - 1];
  if (retryDelay === undefined) {
    return { failureCount, retryAt: null };
  }
  const retryAt = nowMs + retryDelay;
  await redis.zAdd(autoCreateNextGoalQueueKey, {
    member: postId,
    score: retryAt,
  });
  return { failureCount, retryAt };
}

export async function cancelAutoCreateNextGoal(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  await Promise.all([
    resetAutomaticGoalPrerequisiteRetry(redis, `auto-next:${postId}`),
    redis.zRem(autoCreateNextGoalQueueKey, [postId]),
    redis.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]),
    redis.hDel(autoCreateNextGoalExhaustedKey, [postId]),
  ]);
}

export async function cancelAllAutoCreateNextGoals(
  redis: RedisClient,
): Promise<void> {
  const pending = await redis.zRange(autoCreateNextGoalQueueKey, 0, -1);
  const postIds = pending.map((entry) => entry.member);
  if (postIds.length) {
    await Promise.all([
      redis.zRem(autoCreateNextGoalQueueKey, postIds),
      redis.hDel(autoCreateNextGoalRetryAttemptsKey, postIds),
      redis.hDel(autoCreateNextGoalExhaustedKey, postIds),
    ]);
  }
}

export async function getDueAutoCreateNextGoalPostIds(
  redis: RedisClient,
  nowMs: number,
): Promise<string[]> {
  const pending = await redis.zRange(
    autoCreateNextGoalQueueKey,
    "-inf",
    nowMs,
    {
      by: "score",
      limit: { offset: 0, count: 10 },
    },
  );
  return pending
    .filter(({ score }) => score <= nowMs)
    .map(({ member }) => member);
}

export async function getAutoCreateNextGoalRunAt(
  redis: RedisClient,
  postId: string,
): Promise<number | undefined> {
  return redis.zScore(autoCreateNextGoalQueueKey, postId);
}
