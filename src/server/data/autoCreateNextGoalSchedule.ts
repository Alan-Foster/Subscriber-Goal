import {
  automaticGoalPrerequisiteRetriesKey,
  automaticGoalPrerequisiteRetryFields,
  rearmAutomaticGoalReconciliation,
  beginAutomaticGoalRetryGeneration,
} from "../core/automaticGoalRetry";
import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { execWatchedTransaction } from "../utils/watchedTransaction";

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

type AutoGoalTransaction = Awaited<ReturnType<RedisClient["watch"]>>;

// One source's due entry and state hashes change together or not at all
// (R-S7-04). An error while queuing discards the transaction and is rethrown
// to the caller.
async function writeAutoGoalState(
  redis: RedisClient,
  write: (tx: AutoGoalTransaction) => Promise<void>,
): Promise<void> {
  const tx = await redis.watch();
  await tx.multi();
  try {
    await write(tx);
  } catch (error) {
    try {
      await tx.discard();
    } catch (cleanupError) {
      logDiagnostic(
        "warn",
        "watched_transaction_cleanup_failed",
        { workflow: "auto_create_next_goal", phase: "discard" },
        cleanupError,
      );
    }
    throw error;
  }
  // Nothing is watched, so a conflict (an empty result) is not expected; if
  // one happens nothing was written, and the caller must not assume it was.
  const results = await execWatchedTransaction(tx);
  if (results.length === 0) {
    throw new Error("AutoGoal state transaction was not applied");
  }
}

const prerequisiteResetFields = (postId: string) =>
  automaticGoalPrerequisiteRetryFields(`auto-next:${postId}`);

// The retry counter is written only by hIncrBy and repair, so anything other
// than a non-negative integer is corrupt (R-S9-15). A corrupt counter counts
// as the last retry: never a fresh window, and never exhausted outright.
const lastAutoGoalRetry = autoCreateNextGoalRetryDelayMs.length;

function parseFailureCount(raw: string | undefined, postId: string): number {
  if (raw === undefined || raw === "") return 0;
  if (/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) {
    return Number(raw);
  }
  logDiagnosticOnce(
    `${postId}:failure_count`,
    "warn",
    "stored_state_conflict",
    {
      workflow: "auto_create_next_goal",
      phase: "auto_goal_failure_count",
      postId,
      record: "R-S9-15",
      treatedAs: lastAutoGoalRetry,
    },
  );
  return -1;
}

export async function scheduleAutoCreateNextGoal(
  redis: RedisClient,
  postId: string,
  completedTime: number,
): Promise<void> {
  await writeAutoGoalState(redis, async (tx) => {
    await tx.hDel(
      automaticGoalPrerequisiteRetriesKey,
      prerequisiteResetFields(postId),
    );
    await tx.zAdd(autoCreateNextGoalQueueKey, {
      member: postId,
      score: completedTime + autoCreateNextGoalDelayMs,
    });
    await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
    await tx.hDel(autoCreateNextGoalExhaustedKey, [postId]);
  });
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
  const parsedFailureCount = parseFailureCount(rawFailureCount, postId);
  const corruptFailureCount = parsedFailureCount < 0;
  let failureCount = corruptFailureCount
    ? lastAutoGoalRetry
    : parsedFailureCount;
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
    const runAt = Math.max(
      queuedAt ?? nowMs,
      completedTime + autoCreateNextGoalDelayMs,
    );
    // Clear the marker only together with the new due entry (R-S7-04).
    await writeAutoGoalState(redis, async (tx) => {
      await tx.hDel(autoCreateNextGoalReconciliationExhaustedKey, [postId]);
      await tx.zAdd(autoCreateNextGoalQueueKey, {
        member: postId,
        score: runAt,
      });
    });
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
    await writeAutoGoalState(redis, async (tx) => {
      await tx.hDel(autoCreateNextGoalExhaustedKey, [postId]);
      await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
    });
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
    await writeAutoGoalState(redis, async (tx) => {
      await tx.zAdd(autoCreateNextGoalQueueKey, {
        member: postId,
        score: runAt,
      });
      // Replace a corrupt counter with the value it was counted as.
      if (corruptFailureCount) {
        await tx.hSet(autoCreateNextGoalRetryAttemptsKey, {
          [postId]: String(failureCount),
        });
      }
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
  await writeAutoGoalState(redis, async (tx) => {
    await tx.zAdd(autoCreateNextGoalQueueKey, { member: postId, score: runAt });
    await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
  });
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
  await writeAutoGoalState(redis, async (tx) => {
    await tx.zRem(autoCreateNextGoalQueueKey, [postId]);
    await tx.hSet(autoCreateNextGoalReconciliationExhaustedKey, {
      [postId]: operationId,
    });
  });
}

export async function markAutoCreateNextGoalExhausted(
  redis: RedisClient,
  postId: string,
  failureCount: number,
): Promise<void> {
  await writeAutoGoalState(redis, async (tx) => {
    await tx.zRem(autoCreateNextGoalQueueKey, [postId]);
    await tx.hSet(autoCreateNextGoalExhaustedKey, {
      [postId]: String(failureCount),
    });
  });
}

// Counts one more failure. A corrupt counter is replaced by the last retry
// instead of being incremented (Redis rejects HINCRBY on a non-integer).
async function incrementFailureCount(
  redis: RedisClient,
  postId: string,
): Promise<number> {
  const raw = await redis.hGet(autoCreateNextGoalRetryAttemptsKey, postId);
  if (parseFailureCount(raw, postId) >= 0) {
    return redis.hIncrBy(autoCreateNextGoalRetryAttemptsKey, postId, 1);
  }
  await redis.hSet(autoCreateNextGoalRetryAttemptsKey, {
    [postId]: String(lastAutoGoalRetry),
  });
  return lastAutoGoalRetry;
}

export async function recordAutoCreateNextGoalFailure(
  redis: RedisClient,
  postId: string,
  nowMs: number,
): Promise<{ failureCount: number; retryAt: number | null }> {
  const failureCount = await incrementFailureCount(redis, postId);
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
  await writeAutoGoalState(redis, async (tx) => {
    await tx.hDel(
      automaticGoalPrerequisiteRetriesKey,
      prerequisiteResetFields(postId),
    );
    await tx.zRem(autoCreateNextGoalQueueKey, [postId]);
    await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
    await tx.hDel(autoCreateNextGoalExhaustedKey, [postId]);
  });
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
