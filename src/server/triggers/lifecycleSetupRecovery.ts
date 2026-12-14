import { randomUUID } from "node:crypto";
import { isRecord } from "../utils/runtimeValidation";
import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { withRedisLock } from "../utils/redisOwnedLock";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import {
  jobRunnerBudgetMs,
  jobRunnerLockTtlMs,
  type RunResult,
} from "../jobs/runner";

const checkpointKey = "app_lifecycle_setup_v1";
const leaseKey = "app_lifecycle_setup_v1_lock";
const maximumAttempts = 5;
const retentionMs = 24 * 60 * 60 * 1000;

export type LifecycleSetupInput = {
  lifecycleSource: "install" | "upgrade";
  installerUsername?: string;
};
type Checkpoint = LifecycleSetupInput & {
  id: string;
  firstSeenAt: number;
  attempts: number;
};
type RunSetup = (input: LifecycleSetupInput) => Promise<void>;

export async function recordAndRunLifecycleSetup(
  redis: RedisClient,
  input: LifecycleSetupInput,
  run: RunSetup,
): Promise<void> {
  const checkpoint: Checkpoint = {
    ...input,
    id: randomUUID(),
    firstSeenAt: Date.now(),
    attempts: 0,
  };
  const raw = JSON.stringify(checkpoint);
  await redis.set(checkpointKey, raw, {
    expiration: new Date(checkpoint.firstSeenAt + retentionMs),
  });
  await runCheckpoint(redis, raw, checkpoint, run);
}

export async function recoverAppLifecycleSetup(
  redis: RedisClient,
  run: RunSetup,
  deadlineMs: number,
): Promise<RunResult> {
  try {
    const raw = await redis.get(checkpointKey);
    if (!raw) return "not_due";
    if (deadlineMs - Date.now() < jobRunnerBudgetMs) {
      logDiagnostic("info", "app_lifecycle_setup_skipped", {
        workflow: "app_changed",
        reason: "budget_exhausted",
      });
      return "budget";
    }
    const checkpoint = parseCheckpoint(raw);
    if (!checkpoint) {
      await replaceCheckpoint(redis, raw);
      logDiagnostic("warn", "app_lifecycle_setup_invalid", {
        workflow: "app_changed",
      });
      return "exhausted";
    }
    return await runCheckpoint(redis, raw, checkpoint, run);
  } catch (error) {
    logDiagnostic(
      "warn",
      "app_lifecycle_setup_retry_failed",
      {
        workflow: "app_changed",
      },
      error,
    );
    return "retry";
  }
}

async function runCheckpoint(
  redis: RedisClient,
  raw: string,
  checkpoint: Checkpoint,
  run: RunSetup,
): Promise<RunResult> {
  const context = {
    workflow: "app_changed",
    lifecycleSource: checkpoint.lifecycleSource,
    firstSeenAt: checkpoint.firstSeenAt,
    attempts: checkpoint.attempts + 1,
  };
  const claim = await withRedisLock(
    redis,
    leaseKey,
    jobRunnerLockTtlMs,
    async (): Promise<RunResult> => {
      if (checkpoint.attempts >= maximumAttempts) {
        if (!(await replaceCheckpoint(redis, raw))) return "not_due";
        logDiagnostic("error", "app_lifecycle_setup_exhausted", {
          ...context,
          attempts: checkpoint.attempts,
        });
        return "exhausted";
      }
      const active = JSON.stringify({
        ...checkpoint,
        attempts: context.attempts,
      });
      if (
        !(await replaceCheckpoint(redis, raw, active, checkpoint.firstSeenAt))
      ) {
        logDiagnostic("info", "app_lifecycle_setup_skipped", {
          ...context,
          reason: "superseded",
        });
        return "not_due";
      }
      try {
        await run(checkpoint);
      } catch (error) {
        logDiagnostic("warn", "app_lifecycle_setup_incomplete", context, error);
        throw error;
      }
      await replaceCheckpoint(redis, active);
      logDiagnostic("info", "app_lifecycle_setup_complete", context);
      return "complete";
    },
  );

  if (claim.acquired) return claim.result;
  logDiagnostic("info", "app_lifecycle_setup_skipped", {
    ...context,
    reason: "busy",
  });
  return "busy";
}

function replaceCheckpoint(
  redis: RedisClient,
  expected: string,
  next?: string,
  firstSeenAt = 0,
): Promise<boolean> {
  return runWatchedTransaction({
    redis,
    keys: [checkpointKey],
    attempts: 3,
    exhaustedError: () => new Error("app_lifecycle_setup_checkpoint_conflict"),
    prepare: async () => {
      if ((await redis.get(checkpointKey)) !== expected)
        return { result: false };
      return {
        result: true,
        write: async (tx) => {
          if (next === undefined) await tx.del(checkpointKey);
          else
            await tx.set(checkpointKey, next, {
              expiration: new Date(firstSeenAt + retentionMs),
            });
        },
      };
    },
  });
}

function parseCheckpoint(raw: string): Checkpoint | undefined {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    // diagnostic-allow-silent: the caller logs and drops an invalid checkpoint.
    return undefined;
  }
  if (
    !isRecord(data) ||
    (data.lifecycleSource !== "install" &&
      data.lifecycleSource !== "upgrade") ||
    typeof data.id !== "string" ||
    typeof data.firstSeenAt !== "number" ||
    !Number.isSafeInteger(data.firstSeenAt) ||
    typeof data.attempts !== "number" ||
    !Number.isSafeInteger(data.attempts) ||
    data.attempts < 0
  )
    return undefined;
  return {
    id: data.id,
    lifecycleSource: data.lifecycleSource,
    firstSeenAt: data.firstSeenAt,
    attempts: data.attempts,
    ...(typeof data.installerUsername === "string"
      ? { installerUsername: data.installerUsername }
      : {}),
  };
}
