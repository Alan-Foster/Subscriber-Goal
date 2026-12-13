import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";

type Transaction = Awaited<ReturnType<RedisClient["watch"]>>;

export type WatchedTransactionUpdate<Result> = {
  result: Result;
  write?: (tx: Transaction) => Promise<void>;
};

type WatchedTransactionOptions<Result> = {
  redis: RedisClient;
  keys: string[];
  attempts: number;
  /** Receives the watched transaction, so it can WATCH keys it discovers. */
  prepare: (
    tx: Transaction,
  ) =>
    | WatchedTransactionUpdate<Result>
    | Promise<WatchedTransactionUpdate<Result>>;
  exhaustedError: () => Error;
  /** Runs before every attempt's WATCH, including retries; throw to stop. */
  beforeAttempt?: () => void;
};

function isTransactionConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "2 UNKNOWN: redis: transaction failed"
  );
}

/**
 * Runs EXEC and reports a WATCH conflict as an empty result.
 *
 * Devvit 0.15.7 throws `2 UNKNOWN: redis: transaction failed` when a watched
 * key changed, instead of returning an empty result. Callers written for the
 * empty-result contract (retry loop, named conflict error or `false`) keep
 * their designed lost-race handling. Other errors are rethrown unchanged.
 */
export async function execWatchedTransaction<Result>(tx: {
  exec(): Promise<Result[]>;
  discard(): Promise<unknown>;
}): Promise<Result[]> {
  try {
    return await tx.exec();
  } catch (error) {
    if (!isTransactionConflict(error)) throw error;
    try {
      await tx.discard();
    } catch (cleanupError) {
      logDiagnostic(
        "warn",
        "watched_transaction_cleanup_failed",
        { workflow: "redis" },
        cleanupError,
      );
    }
    return [];
  }
}

function isSuccessfulExecution(result: unknown): boolean {
  return Array.isArray(result) && result.length > 0;
}

export async function runWatchedTransaction<Result>({
  redis,
  keys,
  attempts,
  prepare,
  exhaustedError,
  beforeAttempt,
}: WatchedTransactionOptions<Result>): Promise<Result> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    beforeAttempt?.();
    const tx = await redis.watch(...keys);
    let inMulti = false;
    try {
      const { result, write } = await prepare(tx);
      if (!write) {
        await tx.unwatch();
        return result;
      }
      await tx.multi();
      inMulti = true;
      await write(tx);
      let execution: unknown;
      try {
        execution = await tx.exec();
      } catch (error) {
        if (!isTransactionConflict(error)) throw error;
        try {
          await tx.discard();
        } catch (cleanupError) {
          logDiagnostic(
            "warn",
            "watched_transaction_cleanup_failed",
            { workflow: "redis" },
            cleanupError,
          );
        }
        continue;
      }
      if (isSuccessfulExecution(execution)) return result;
    } catch (error) {
      try {
        await (inMulti ? tx.discard() : tx.unwatch());
      } catch (cleanupError) {
        logDiagnostic(
          "warn",
          "watched_transaction_cleanup_failed",
          { workflow: "redis" },
          cleanupError,
        );
      }
      throw error;
    }
  }
  throw exhaustedError();
}
