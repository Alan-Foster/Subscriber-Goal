import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { execWatchedTransaction } from "../utils/watchedTransaction";

export type AutoGoalTransaction = Awaited<ReturnType<RedisClient["watch"]>>;

export type AutoGoalStateConfirmation = {
  /** Names the transition in the log line. */
  phase: string;
  postId: string;
  /** Reads the state back; true only when every write it needs landed. */
  check: () => Promise<boolean>;
  /** Puts back what an unconfirmed write may have removed (the due entry). */
  restore?: () => Promise<void>;
};

async function discardQuietly(tx: AutoGoalTransaction): Promise<void> {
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
}

async function restoreAfterUnconfirmedWrite(
  confirmation: AutoGoalStateConfirmation,
): Promise<void> {
  try {
    await confirmation.restore?.();
  } catch (restoreError) {
    logDiagnostic(
      "error",
      "auto_goal_state_restore_failed",
      {
        workflow: "auto_create_next_goal",
        phase: confirmation.phase,
        postId: confirmation.postId,
      },
      restoreError,
    );
  }
}

/**
 * Queues one AutoGoal transition in a single MULTI/EXEC (R-S7-04), then reads
 * the result back. Redis doesn't roll back the other commands when one fails
 * inside EXEC, and the EXEC result doesn't reliably say so, so the read-back
 * is the confirmation. An unconfirmed write restores what it may have removed,
 * logs, and throws: the caller must not treat it as applied.
 */
export async function writeAutoGoalState(
  redis: RedisClient,
  write: (tx: AutoGoalTransaction) => Promise<void>,
  confirmation: AutoGoalStateConfirmation,
): Promise<void> {
  const tx = await redis.watch();
  await tx.multi();
  try {
    await write(tx);
  } catch (error) {
    await discardQuietly(tx);
    throw error;
  }
  // Nothing is watched, so an empty (conflict) result is not expected.
  const results = await execWatchedTransaction(tx);
  if (results.length > 0 && (await confirmation.check())) return;
  await restoreAfterUnconfirmedWrite(confirmation);
  logDiagnostic("warn", "auto_goal_state_unconfirmed", {
    workflow: "auto_create_next_goal",
    phase: confirmation.phase,
    postId: confirmation.postId,
  });
  throw new Error("AutoGoal state write was not confirmed");
}
