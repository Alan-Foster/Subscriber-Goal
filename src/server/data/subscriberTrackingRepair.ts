import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  execWatchedTransaction,
  runWatchedTransaction,
} from "../utils/watchedTransaction";
import {
  subscriberTrackingGenerationKey,
  subscriberTrackingPendingByOperationKey,
  subscriberTrackingPendingByUserKey,
  subscriberTrackingQueueKey,
  subscriberTrackingUsernameToUserIdKey,
} from "./subscriberTrackingKeys";
import {
  decode,
  decodePendingUsernameOwnership,
  encode,
  generationExpiration,
  matchesDurableGeneration,
  normalizeUsername,
  type PendingSubscriberTracking,
} from "./subscriberTrackingRecord";
import {
  applySubscriberTracking,
  cleanupSubscriberTracking,
} from "./subscriberTracking";

const retryDelay = (attempts: number): number =>
  attempts === 0
    ? 60_000
    : attempts === 1
      ? 5 * 60_000
      : attempts === 2
        ? 15 * 60_000
        : 60 * 60_000;

// About 24 hours of retries: 1, 5 and 15 minutes, then hourly.
export const subscriberTrackingRepairMaxAttempts = 27;

const subscriberTrackingRepairCursorKey =
  "subscriber_tracking_repair_cursor_v1";
export const subscriberTrackingReadFailuresKey =
  "subscriber_tracking_read_failures_v1";
const subscriberTrackingReadFailuresTtlSeconds = 7 * 24 * 60 * 60;
const subscriberTrackingReadUnknownDelayMs = 60 * 60_000;
export const subscriberTrackingReadExhaustedRecheckMs = 24 * 60 * 60_000;

type ReadFailureRecord = {
  count: number;
  firstSeenAt: number;
  exhaustedAt?: number;
};

async function removeUnusableQueueEntry(
  redis: RedisClient,
  operationId: string,
  expectedRaw: string | undefined,
): Promise<boolean> {
  for (let retry = 0; retry < 3; retry += 1) {
    const tx = await redis.watch(
      subscriberTrackingPendingByOperationKey,
      subscriberTrackingQueueKey,
    );
    const currentRaw = await redis.hGet(
      subscriberTrackingPendingByOperationKey,
      operationId,
    );
    if (currentRaw !== expectedRaw) {
      await tx.unwatch();
      return false;
    }
    await tx.multi();
    await tx.zRem(subscriberTrackingQueueKey, [operationId]);
    const result = await execWatchedTransaction(tx);
    if (result.length > 0) return true;
  }
  throw new Error("subscriber_tracking_unusable_cleanup_conflict");
}

async function rescheduleSubscriberTracking(
  redis: RedisClient,
  operation: PendingSubscriberTracking,
  runAt: number,
): Promise<"rescheduled" | "invalidated" | "exhausted"> {
  for (let retry = 0; retry < 3; retry += 1) {
    const generationKey = subscriberTrackingGenerationKey(operation.userId);
    const normalized = normalizeUsername(operation.username);
    const tx = await redis.watch(
      generationKey,
      subscriberTrackingPendingByUserKey,
      subscriberTrackingPendingByOperationKey,
      subscriberTrackingQueueKey,
      subscriberTrackingUsernameToUserIdKey,
    );
    const [generation, currentOperationId, currentRaw, usernameOwnershipRaw] =
      await Promise.all([
        redis.get(generationKey),
        redis.hGet(subscriberTrackingPendingByUserKey, operation.userId),
        redis.hGet(
          subscriberTrackingPendingByOperationKey,
          operation.operationId,
        ),
        redis.hGet(subscriberTrackingUsernameToUserIdKey, normalized),
      ]);
    const current = decode(currentRaw);
    const usernameOwnership =
      decodePendingUsernameOwnership(usernameOwnershipRaw);
    if (
      currentOperationId !== operation.operationId ||
      !current ||
      !matchesDurableGeneration(generation, operation, current)
    ) {
      await tx.unwatch();
      return "invalidated";
    }
    const next = { ...current, attempts: current.attempts + 1 };
    // #206 (F-06-3): at the cap, remove the pending operation, pending-by-user
    // pointer, username mapping (when still owned by this user/operation), and
    // queue entry atomically so no exhausted record continues holding PII.
    const exhausted = next.attempts >= subscriberTrackingRepairMaxAttempts;
    await tx.multi();
    if (exhausted) {
      await tx.hDel(subscriberTrackingPendingByOperationKey, [
        operation.operationId,
      ]);
      await tx.hDel(subscriberTrackingPendingByUserKey, [operation.userId]);
      await tx.zRem(subscriberTrackingQueueKey, [operation.operationId]);
      if (
        usernameOwnership?.userId === operation.userId &&
        (!usernameOwnership.operationId ||
          usernameOwnership.operationId === operation.operationId)
      ) {
        await tx.hDel(subscriberTrackingUsernameToUserIdKey, [normalized]);
      }
    } else {
      await tx.hSet(subscriberTrackingPendingByOperationKey, {
        [operation.operationId]: encode(next),
      });
      await tx.zAdd(subscriberTrackingQueueKey, {
        member: operation.operationId,
        score: runAt,
      });
    }
    if (generation)
      await tx.set(generationKey, generation, generationExpiration());
    const result = await execWatchedTransaction(tx);
    if (result.length > 0) return exhausted ? "exhausted" : "rescheduled";
  }
  throw new Error("subscriber_tracking_reschedule_conflict");
}

type SubscriberTrackingRepairCounts = {
  completed: number;
  failed: number;
  failedReschedule: boolean;
};

export async function processSubscriberTrackingRepairs(
  redis: RedisClient,
  options: { nowMs?: number; batchSize?: number } = {},
): Promise<{ read: number; completed: number; failed: number }> {
  const nowMs = options.nowMs ?? Date.now();
  const batchSize = Math.max(1, options.batchSize ?? 25);
  const offset = parseInt(
    (await redis.get(subscriberTrackingRepairCursorKey)) ?? "0",
    10,
  );
  const safeOffset = Number.isFinite(offset) && offset >= 0 ? offset : 0;
  const entries = await redis.zRange(
    subscriberTrackingQueueKey,
    safeOffset,
    safeOffset + batchSize - 1,
  );
  if (entries.length === 0 && safeOffset > 0) {
    await redis.set(subscriberTrackingRepairCursorKey, "0");
  }
  const counts: SubscriberTrackingRepairCounts = {
    completed: 0,
    failed: 0,
    failedReschedule: false,
  };
  for (const entry of entries) {
    if (entry.score > nowMs) continue;
    await repairSubscriberTrackingEntry(
      redis,
      entry.member,
      entry.score,
      nowMs,
      counts,
    );
  }
  await redis.set(
    subscriberTrackingRepairCursorKey,
    counts.failedReschedule && entries.length === batchSize
      ? String(safeOffset + entries.length)
      : "0",
  );
  return {
    read: entries.length,
    completed: counts.completed,
    failed: counts.failed,
  };
}

async function repairSubscriberTrackingEntry(
  redis: RedisClient,
  operationId: string,
  expectedScore: number,
  nowMs: number,
  counts: SubscriberTrackingRepairCounts,
): Promise<void> {
  let raw: string | undefined;
  try {
    raw = await redis.hGet(
      subscriberTrackingPendingByOperationKey,
      operationId,
    );
  } catch (error) {
    // diagnostic-allow-silent: logged with repeatCount and firstSeenAt by handlePendingReadFailure.
    await handlePendingReadFailure(
      redis,
      operationId,
      expectedScore,
      nowMs,
      counts,
      error,
    );
    return;
  }
  try {
    await redis.hDel(subscriberTrackingReadFailuresKey, [operationId]);
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_tracking_read_failure_clear_failed",
      {
        workflow: "subscriber_tracking_repair",
        phase: "pending_read",
        operationId,
      },
      error,
    );
  }
  const operation = decode(raw);
  if (!operation) {
    try {
      const removed = await removeUnusableQueueEntry(redis, operationId, raw);
      if (removed) {
        counts.completed += 1;
        logDiagnostic("warn", "subscriber_tracking_unusable_removed", {
          workflow: "subscriber_tracking_repair",
          phase: raw === undefined ? "orphan" : "invalid_payload",
          operationId,
        });
      } else {
        logDiagnostic("info", "subscriber_tracking_unusable_skipped", {
          workflow: "subscriber_tracking_repair",
          phase: raw === undefined ? "orphan" : "invalid_payload",
          operationId,
          reason: "replaced_concurrently",
        });
      }
    } catch (error) {
      counts.failed += 1;
      counts.failedReschedule = true;
      logDiagnostic(
        "error",
        "subscriber_tracking_unusable_cleanup_failed",
        {
          workflow: "subscriber_tracking_repair",
          phase: raw === undefined ? "orphan" : "invalid_payload",
          operationId,
        },
        error,
      );
    }
    return;
  }
  await applyTrackingRepair(redis, operation, nowMs, counts);
}

async function applyTrackingRepair(
  redis: RedisClient,
  operation: PendingSubscriberTracking,
  nowMs: number,
  counts: SubscriberTrackingRepairCounts,
): Promise<void> {
  try {
    const result = await applySubscriberTracking(redis, operation);
    if (
      result === "applied" ||
      result === "complete" ||
      result === "obsolete"
    ) {
      const latest = decode(
        await redis.hGet(
          subscriberTrackingPendingByOperationKey,
          operation.operationId,
        ),
      ) ?? { ...operation, phase: "complete" as const };
      if (await cleanupSubscriberTracking(redis, latest)) counts.completed += 1;
      else throw new Error("subscriber_tracking_cleanup_not_committed");
    } else if (result === "invalidated") {
      await redis.zRem(subscriberTrackingQueueKey, [operation.operationId]);
      counts.completed += 1;
    }
  } catch (error) {
    counts.failed += 1;
    logDiagnostic(
      "warn",
      "subscriber_tracking_repair_failed",
      {
        workflow: "subscriber_tracking_repair",
        phase: "apply_or_cleanup",
        operationId: operation.operationId,
        repeatCount: operation.attempts + 1,
        firstSeenAt: operation.timestamp,
      },
      error,
    );
    try {
      const result = await rescheduleSubscriberTracking(
        redis,
        operation,
        nowMs + retryDelay(operation.attempts),
      );
      if (result === "invalidated") {
        await redis.zRem(subscriberTrackingQueueKey, [operation.operationId]);
        counts.completed += 1;
      } else if (result === "exhausted") {
        logDiagnostic(
          "error",
          "subscriber_tracking_repair_exhausted",
          {
            workflow: "subscriber_tracking_repair",
            phase: "apply_or_cleanup",
            operationId: operation.operationId,
            repeatCount: operation.attempts + 1,
            firstSeenAt: operation.timestamp,
          },
          error,
        );
      }
    } catch (rescheduleError) {
      // The old due queue member remains discoverable if rescheduling fails.
      counts.failedReschedule = true;
      logDiagnostic(
        "error",
        "subscriber_tracking_reschedule_failed",
        {
          workflow: "subscriber_tracking_repair",
          phase: "reschedule",
          operationId: operation.operationId,
        },
        rescheduleError,
      );
    }
  }
}

function parseReadFailureRecord(
  raw: string | undefined,
  operationId: string,
): ReadFailureRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ReadFailureRecord>;
    if (
      typeof parsed.count === "number" &&
      Number.isInteger(parsed.count) &&
      parsed.count > 0 &&
      typeof parsed.firstSeenAt === "number" &&
      Number.isFinite(parsed.firstSeenAt) &&
      (parsed.exhaustedAt === undefined ||
        (typeof parsed.exhaustedAt === "number" &&
          Number.isFinite(parsed.exhaustedAt)))
    ) {
      return {
        count: parsed.count,
        firstSeenAt: parsed.firstSeenAt,
        ...(parsed.exhaustedAt === undefined
          ? {}
          : { exhaustedAt: parsed.exhaustedAt }),
      };
    }
    logDiagnostic("warn", "subscriber_tracking_read_failure_state_invalid", {
      workflow: "subscriber_tracking_repair",
      phase: "pending_read",
      operationId,
    });
    return undefined;
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_tracking_read_failure_state_invalid",
      {
        workflow: "subscriber_tracking_repair",
        phase: "pending_read",
        operationId,
      },
      error,
    );
    return undefined;
  }
}

type PendingReadFailureCommitResult =
  | { status: "stale" }
  | {
      status: "committed";
      nextCount: number;
      firstSeenAt: number;
      newlyExhausted: boolean;
    }
  | { status: "state_read_failed" };

async function commitPendingReadFailure(
  redis: RedisClient,
  operationId: string,
  expectedScore: number,
  nowMs: number,
): Promise<PendingReadFailureCommitResult> {
  return runWatchedTransaction<PendingReadFailureCommitResult>({
    redis,
    keys: [subscriberTrackingQueueKey, subscriberTrackingReadFailuresKey],
    attempts: 3,
    prepare: async () => {
      const currentScore = await redis.zScore(
        subscriberTrackingQueueKey,
        operationId,
      );
      if (currentScore === undefined || currentScore !== expectedScore) {
        return { result: { status: "stale" as const } };
      }
      let rawState: string | undefined;
      try {
        rawState = await redis.hGet(
          subscriberTrackingReadFailuresKey,
          operationId,
        );
      } catch (stateError) {
        logDiagnostic(
          "warn",
          "subscriber_tracking_read_failure_state_unavailable",
          {
            workflow: "subscriber_tracking_repair",
            phase: "pending_read",
            operationId,
          },
          stateError,
        );
        return { result: { status: "state_read_failed" as const } };
      }
      const previous = parseReadFailureRecord(rawState, operationId);
      const nextCount = (previous?.count ?? 0) + 1;
      const firstSeenAt = previous?.firstSeenAt ?? nowMs;
      const exhausted = nextCount >= subscriberTrackingRepairMaxAttempts;
      const exhaustedAt = exhausted
        ? (previous?.exhaustedAt ?? nowMs)
        : undefined;
      const newlyExhausted = exhausted && previous?.exhaustedAt === undefined;
      const delayMs = exhausted
        ? subscriberTrackingReadExhaustedRecheckMs
        : retryDelay(nextCount - 1);
      return {
        result: {
          status: "committed" as const,
          nextCount,
          firstSeenAt,
          newlyExhausted,
        },
        write: async (tx) => {
          await tx.hSet(subscriberTrackingReadFailuresKey, {
            [operationId]: JSON.stringify({
              count: nextCount,
              firstSeenAt,
              ...(exhaustedAt === undefined ? {} : { exhaustedAt }),
            }),
          });
          await tx.expire(
            subscriberTrackingReadFailuresKey,
            subscriberTrackingReadFailuresTtlSeconds,
          );
          await tx.zAdd(subscriberTrackingQueueKey, {
            member: operationId,
            score: nowMs + delayMs,
          });
        },
      };
    },
    exhaustedError: () =>
      new Error("subscriber_tracking_read_failure_conflict"),
  });
}

async function deferQueueEntryIfUnchanged(
  redis: RedisClient,
  operationId: string,
  expectedScore: number,
  nextRunAt: number,
): Promise<"deferred" | "stale"> {
  return runWatchedTransaction<"deferred" | "stale">({
    redis,
    keys: [subscriberTrackingQueueKey],
    attempts: 3,
    prepare: async () => {
      const currentScore = await redis.zScore(
        subscriberTrackingQueueKey,
        operationId,
      );
      if (currentScore === undefined || currentScore !== expectedScore) {
        return { result: "stale" as const };
      }
      return {
        result: "deferred" as const,
        write: async (tx) => {
          await tx.zAdd(subscriberTrackingQueueKey, {
            member: operationId,
            score: nextRunAt,
          });
        },
      };
    },
    exhaustedError: () => new Error("subscriber_tracking_read_defer_conflict"),
  });
}

function logPendingReadStale(operationId: string): void {
  logDiagnostic("info", "subscriber_tracking_pending_read_stale", {
    workflow: "subscriber_tracking_repair",
    phase: "pending_read",
    operationId,
    reason: "queue_entry_changed",
  });
}

async function handlePendingReadFailure(
  redis: RedisClient,
  operationId: string,
  expectedScore: number,
  nowMs: number,
  counts: SubscriberTrackingRepairCounts,
  error: unknown,
): Promise<void> {
  counts.failed += 1;
  try {
    const outcome = await commitPendingReadFailure(
      redis,
      operationId,
      expectedScore,
      nowMs,
    );
    if (outcome.status === "stale") {
      logDiagnostic(
        "warn",
        "subscriber_tracking_pending_read_failed",
        {
          workflow: "subscriber_tracking_repair",
          phase: "pending_read",
          operationId,
        },
        error,
      );
      logPendingReadStale(operationId);
      return;
    }
    if (outcome.status === "committed") {
      logDiagnostic(
        "warn",
        "subscriber_tracking_pending_read_failed",
        {
          workflow: "subscriber_tracking_repair",
          phase: "pending_read",
          operationId,
          repeatCount: outcome.nextCount,
          firstSeenAt: outcome.firstSeenAt,
        },
        error,
      );
      if (outcome.newlyExhausted) {
        logDiagnostic(
          "error",
          "subscriber_tracking_pending_read_exhausted",
          {
            workflow: "subscriber_tracking_repair",
            phase: "pending_read",
            operationId,
            repeatCount: outcome.nextCount,
            firstSeenAt: outcome.firstSeenAt,
          },
          error,
        );
      }
      return;
    }
  } catch (saveError) {
    logDiagnostic(
      "warn",
      "subscriber_tracking_read_failure_state_save_failed",
      {
        workflow: "subscriber_tracking_repair",
        phase: "pending_read",
        operationId,
      },
      saveError,
    );
  }

  logDiagnostic(
    "warn",
    "subscriber_tracking_pending_read_failed",
    {
      workflow: "subscriber_tracking_repair",
      phase: "pending_read",
      operationId,
      stateUnavailable: true,
    },
    error,
  );
  try {
    const deferOutcome = await deferQueueEntryIfUnchanged(
      redis,
      operationId,
      expectedScore,
      nowMs + subscriberTrackingReadUnknownDelayMs,
    );
    if (deferOutcome === "stale") {
      logPendingReadStale(operationId);
    }
  } catch (deferError) {
    counts.failedReschedule = true;
    logDiagnostic(
      "error",
      "subscriber_tracking_reschedule_failed",
      {
        workflow: "subscriber_tracking_repair",
        phase: "read_failure_defer",
        operationId,
      },
      deferError,
    );
  }
}
