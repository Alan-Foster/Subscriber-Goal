import {
  automaticGoalPrerequisiteRetriesKey,
  automaticGoalPrerequisiteRetryFields,
  prepareAutomaticGoalReconciliationRearm,
  prepareAutomaticGoalRetryGeneration,
} from "../core/automaticGoalRetry";
import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import { writeAutoGoalState } from "./autoGoalStateWrite";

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

const prerequisiteResetFields = (postId: string) =>
  automaticGoalPrerequisiteRetryFields(`auto-next:${postId}`);

const dueAt = (redis: RedisClient, postId: string) =>
  redis.zScore(autoCreateNextGoalQueueKey, postId);

// The retry counter is written by this module only, always as a canonical
// non-negative integer; a missing field is 0. Anything else (blank,
// zero-padded, signed, fractional, text) is corrupt (R-S9-15) and counts as
// the last retry: never a fresh window, and never exhausted outright.
const lastAutoGoalRetry = autoCreateNextGoalRetryDelayMs.length;

function parseFailureCount(
  raw: string | undefined,
  postId: string,
): { count: number; corrupt: boolean } {
  if (raw === undefined) return { count: 0, corrupt: false };
  if (/^(0|[1-9]\d*)$/.test(raw) && Number.isSafeInteger(Number(raw))) {
    return { count: Number(raw), corrupt: false };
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
  return { count: lastAutoGoalRetry, corrupt: true };
}

// Confirms a due entry at `runAt` and the absence of the cleared fields.
function confirmQueued(
  redis: RedisClient,
  postId: string,
  runAt: number,
  phase: string,
  cleared: string[],
) {
  return {
    phase,
    postId,
    check: async () => {
      const [score, ...fields] = await Promise.all([
        dueAt(redis, postId),
        ...cleared.map((key) => redis.hGet(key, postId)),
      ]);
      return score === runAt && fields.every((value) => value === undefined);
    },
  };
}

export async function scheduleAutoCreateNextGoal(
  redis: RedisClient,
  postId: string,
  completedTime: number,
): Promise<void> {
  const runAt = completedTime + autoCreateNextGoalDelayMs;
  await writeAutoGoalState(
    redis,
    async (tx) => {
      await tx.hDel(
        automaticGoalPrerequisiteRetriesKey,
        prerequisiteResetFields(postId),
      );
      await tx.zAdd(autoCreateNextGoalQueueKey, {
        member: postId,
        score: runAt,
      });
      await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
      await tx.hDel(autoCreateNextGoalExhaustedKey, [postId]);
    },
    confirmQueued(redis, postId, runAt, "schedule", [
      autoCreateNextGoalRetryAttemptsKey,
      autoCreateNextGoalExhaustedKey,
    ]),
  );
}

export type AutoCreateNextGoalRepairResult = {
  status: "scheduled" | "queued" | "retrying" | "exhausted";
  runAt?: number;
  failureCount: number;
};

// Re-arms an exhausted reconciliation: the creation operation, its retry
// generation, the cleared marker and the new due entry commit together, so a
// failed re-arm can be replayed without advancing the generation twice.
async function rearmReconciliation(
  redis: RedisClient,
  postId: string,
  operationId: string,
  runAt: number,
  nowMs: number,
): Promise<boolean> {
  const rearm = await prepareAutomaticGoalReconciliationRearm(
    redis,
    operationId,
    nowMs,
    true,
  );
  if (!rearm) return false;
  await writeAutoGoalState(
    redis,
    async (tx) => {
      await rearm(tx);
      await tx.hDel(autoCreateNextGoalReconciliationExhaustedKey, [postId]);
      await tx.zAdd(autoCreateNextGoalQueueKey, {
        member: postId,
        score: runAt,
      });
    },
    confirmQueued(redis, postId, runAt, "reconciliation_rearm", [
      autoCreateNextGoalReconciliationExhaustedKey,
    ]),
  );
  return true;
}

// Re-arms ordinary exhaustion in one transaction: generation, cleared
// exhaustion and attempts, and the new due entry.
async function rearmExhaustedSource(
  redis: RedisClient,
  postId: string,
  runAt: number,
): Promise<void> {
  const advanceGeneration = await prepareAutomaticGoalRetryGeneration(
    redis,
    `auto-next:${postId}`,
  );
  await writeAutoGoalState(
    redis,
    async (tx) => {
      await advanceGeneration(tx);
      await tx.hDel(autoCreateNextGoalExhaustedKey, [postId]);
      await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
      await tx.zAdd(autoCreateNextGoalQueueKey, {
        member: postId,
        score: runAt,
      });
    },
    confirmQueued(redis, postId, runAt, "exhaustion_rearm", [
      autoCreateNextGoalExhaustedKey,
      autoCreateNextGoalRetryAttemptsKey,
    ]),
  );
}

async function requeueRetry(
  redis: RedisClient,
  postId: string,
  runAt: number,
  failureCount: number,
  corrupt: boolean,
): Promise<void> {
  await writeAutoGoalState(
    redis,
    async (tx) => {
      await tx.zAdd(autoCreateNextGoalQueueKey, {
        member: postId,
        score: runAt,
      });
      // Replace a corrupt counter with the value it was counted as.
      if (corrupt) {
        await tx.hSet(autoCreateNextGoalRetryAttemptsKey, {
          [postId]: String(failureCount),
        });
      }
    },
    {
      ...confirmQueued(redis, postId, runAt, "retry_repair", []),
      check: async () =>
        (await dueAt(redis, postId)) === runAt &&
        (!corrupt ||
          (await redis.hGet(autoCreateNextGoalRetryAttemptsKey, postId)) ===
            String(failureCount)),
    },
  );
}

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
  const { count: failureCount, corrupt } = parseFailureCount(
    rawFailureCount,
    postId,
  );
  const ordinaryRunAt = completedTime + autoCreateNextGoalDelayMs;
  if (reconciliationExhausted && rearmExhausted) {
    const runAt = Math.max(queuedAt ?? nowMs, ordinaryRunAt);
    if (
      await rearmReconciliation(
        redis,
        postId,
        reconciliationExhausted,
        runAt,
        nowMs,
      )
    ) {
      return { status: "scheduled", runAt, failureCount };
    }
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
    await rearmExhaustedSource(redis, postId, ordinaryRunAt);
    return { status: "scheduled", runAt: ordinaryRunAt, failureCount: 0 };
  }
  if (exhausted) {
    return {
      status: "exhausted",
      failureCount: Number(exhausted) || failureCount,
    };
  }
  const retryDelay = autoCreateNextGoalRetryDelayMs[failureCount - 1];
  if (failureCount > 0 && retryDelay !== undefined) {
    const runAt = nowMs + retryDelay;
    await requeueRetry(redis, postId, runAt, failureCount, corrupt);
    return { status: "retrying", runAt, failureCount };
  }
  if (failureCount > autoCreateNextGoalRetryDelayMs.length) {
    await redis.hSet(autoCreateNextGoalExhaustedKey, {
      [postId]: String(failureCount),
    });
    return { status: "exhausted", failureCount };
  }

  await writeAutoGoalState(
    redis,
    async (tx) => {
      await tx.zAdd(autoCreateNextGoalQueueKey, {
        member: postId,
        score: ordinaryRunAt,
      });
      await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
    },
    confirmQueued(redis, postId, ordinaryRunAt, "repair_schedule", [
      autoCreateNextGoalRetryAttemptsKey,
    ]),
  );
  return { status: "scheduled", runAt: ordinaryRunAt, failureCount: 0 };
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

// Ends a source's retries: the terminal record is written with the removal of
// its due entry. If the record can't be confirmed, the due entry comes back,
// so the source is never left neither queued nor terminal.
async function markTerminal(
  redis: RedisClient,
  postId: string,
  key: string,
  value: string,
  phase: string,
): Promise<void> {
  const priorRunAt = await dueAt(redis, postId);
  await writeAutoGoalState(
    redis,
    async (tx) => {
      await tx.hSet(key, { [postId]: value });
      await tx.zRem(autoCreateNextGoalQueueKey, [postId]);
    },
    {
      phase,
      postId,
      check: async () => {
        const [stored, score] = await Promise.all([
          redis.hGet(key, postId),
          dueAt(redis, postId),
        ]);
        return stored === value && score === undefined;
      },
      restore: async () => {
        if (priorRunAt === undefined) return;
        if ((await redis.hGet(key, postId)) === value) return;
        await redis.zAdd(autoCreateNextGoalQueueKey, {
          member: postId,
          score: priorRunAt,
        });
      },
    },
  );
}

export async function markAutoCreateNextGoalReconciliationExhausted(
  redis: RedisClient,
  postId: string,
  operationId: string,
): Promise<void> {
  await markTerminal(
    redis,
    postId,
    autoCreateNextGoalReconciliationExhaustedKey,
    operationId,
    "reconciliation_exhausted",
  );
}

export async function markAutoCreateNextGoalExhausted(
  redis: RedisClient,
  postId: string,
  failureCount: number,
): Promise<void> {
  await markTerminal(
    redis,
    postId,
    autoCreateNextGoalExhaustedKey,
    String(failureCount),
    "exhausted",
  );
}

// Saves the new count together with the next due score (or alone when the
// retries are used up). WATCH on the counter hash keeps a concurrent change
// from being overwritten; a conflict re-reads and tries again.
export async function recordAutoCreateNextGoalFailure(
  redis: RedisClient,
  postId: string,
  nowMs: number,
): Promise<{ failureCount: number; retryAt: number | null }> {
  const outcome = await runWatchedTransaction({
    redis,
    keys: [autoCreateNextGoalRetryAttemptsKey],
    attempts: 3,
    exhaustedError: () =>
      new Error("AutoGoal failure count kept changing; not recorded"),
    prepare: async () => {
      const raw = await redis.hGet(autoCreateNextGoalRetryAttemptsKey, postId);
      const parsed = parseFailureCount(raw, postId);
      // A corrupt counter is replaced by the last retry, not incremented.
      const failureCount = parsed.corrupt ? parsed.count : parsed.count + 1;
      const retryDelay = autoCreateNextGoalRetryDelayMs[failureCount - 1];
      const retryAt = retryDelay === undefined ? null : nowMs + retryDelay;
      return {
        result: { failureCount, retryAt },
        write: async (tx) => {
          await tx.hSet(autoCreateNextGoalRetryAttemptsKey, {
            [postId]: String(failureCount),
          });
          if (retryAt !== null) {
            await tx.zAdd(autoCreateNextGoalQueueKey, {
              member: postId,
              score: retryAt,
            });
          }
        },
      };
    },
  });
  const [storedCount, score] = await Promise.all([
    redis.hGet(autoCreateNextGoalRetryAttemptsKey, postId),
    dueAt(redis, postId),
  ]);
  if (
    storedCount !== String(outcome.failureCount) ||
    (outcome.retryAt !== null && score !== outcome.retryAt)
  ) {
    logDiagnostic("warn", "auto_goal_state_unconfirmed", {
      workflow: "auto_create_next_goal",
      phase: "record_failure",
      postId,
    });
    throw new Error("AutoGoal state write was not confirmed");
  }
  return outcome;
}

export async function cancelAutoCreateNextGoal(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  await writeAutoGoalState(
    redis,
    async (tx) => {
      await tx.hDel(
        automaticGoalPrerequisiteRetriesKey,
        prerequisiteResetFields(postId),
      );
      await tx.zRem(autoCreateNextGoalQueueKey, [postId]);
      await tx.hDel(autoCreateNextGoalRetryAttemptsKey, [postId]);
      await tx.hDel(autoCreateNextGoalExhaustedKey, [postId]);
    },
    {
      phase: "cancel",
      postId,
      check: async () => (await dueAt(redis, postId)) === undefined,
    },
  );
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
