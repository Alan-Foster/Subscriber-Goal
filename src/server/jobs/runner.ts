import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { withRedisLock } from "../utils/redisOwnedLock";
import { boundedLockTtlMs, userFacingLockTtlMs } from "../utils/lockTtl";
import { getJobRetry, type BackoffPolicy } from "./backoff";
import {
  dueJobsKey,
  indexStoredJob,
  isDueJobRecord,
  updateJobRecord,
  type JobStorage,
} from "./queue";
import type { JobRecord } from "./record";

export const jobRunnerBudgetMs = 20_000;
// Each run holds its job's lock only within one request.
export const jobRunnerLockTtlMs = boundedLockTtlMs(
  "job_runner",
  userFacingLockTtlMs,
);

export type RunResult =
  | "not_due"
  | "busy"
  | "complete"
  | "deferred"
  | "rescheduled"
  | "retry"
  | "exhausted"
  | "budget";

// Result-map entry for a run that hit its deadline before it knew which jobs
// were due (sweep 06A), so callers can tell deferred work from an empty queue.
export const jobRunnerBudgetEntry = "job_runner";
type JobOutcome<T extends JobRecord> =
  | { status: "complete"; fields?: Partial<T> }
  | { status: "remove" }
  | { status: "defer"; nextRunAt: number }
  | { status: "retry"; message: string };

type RunWindow = { now: () => number; deadlineMs: number };
type Job = {
  id: string;
  dueKey: string;
  index(redis: RedisClient, nowMs: number): Promise<void>;
  run(redis: RedisClient, window: RunWindow): Promise<RunResult>;
};

type JobWorker<T extends JobRecord> = {
  storage: JobStorage<T>;
  lockKey: string;
  lockTtlMs: number;
  backoff: BackoffPolicy;
  index?(this: void, redis: RedisClient, nowMs: number): Promise<void>;
  handle(
    record: Partial<T>,
    startedAt: number,
    canStart: () => boolean,
  ): Promise<JobOutcome<T>>;
};

export function defineDueJob<T extends JobRecord>(worker: JobWorker<T>): Job {
  return {
    id: worker.storage.id,
    dueKey: worker.storage.dueKey ?? dueJobsKey,
    index: worker.index ?? ((redis) => indexStoredJob(redis, worker.storage)),
    run: (redis, window) => runDueJob(redis, worker, window),
  };
}

export async function dispatchDueJobs(
  redis: RedisClient,
  jobs: readonly Job[],
  {
    now = Date.now,
    deadlineMs = now() + jobRunnerBudgetMs,
    onIndexFailure,
  }: Partial<RunWindow> & { onIndexFailure?: (jobId: string) => void } = {},
): Promise<Map<string, RunResult>> {
  const results = new Map<string, RunResult>();
  const budgetExit = () => {
    logBudget();
    return results.set(jobRunnerBudgetEntry, "budget");
  };
  if (now() >= deadlineMs) return budgetExit();
  for (const job of jobs) {
    if (now() >= deadlineMs) return budgetExit();
    try {
      await job.index(redis, now());
    } catch (error) {
      logDiagnostic(
        "warn",
        "job_runner_job_failed",
        {
          workflow: "job_runner",
          phase: "index",
          jobId: job.id,
        },
        error,
      );
      onIndexFailure?.(job.id);
    }
  }
  if (now() >= deadlineMs) return budgetExit();
  const due = await getDueJobs(redis, jobs, { now, deadlineMs });
  if (due === undefined) return results.set(jobRunnerBudgetEntry, "budget");
  for (const [index, { member, job }] of due.entries()) {
    if (now() >= deadlineMs) {
      logBudget(due.length - index);
      results.set(member, "budget");
      break;
    }
    const jobStartedAt = Date.now();
    try {
      const result = await job.run(redis, { now, deadlineMs });
      // Logging only: one line per due job that ran, with its duration.
      console.info(
        `[job-runner] job=${member} result=${result} ms=${Date.now() - jobStartedAt}`,
      );
      if (result === "busy") {
        logDiagnostic("info", "job_runner_job_skipped", {
          workflow: "job_runner",
          jobId: member,
          reason: "lock_busy",
        });
      }
      results.set(member, result);
      if (result === "budget") {
        logBudget(due.length - index);
        break;
      }
    } catch (error) {
      logDiagnostic(
        "warn",
        "job_runner_job_failed",
        {
          workflow: "job_runner",
          phase: "run",
          jobId: member,
        },
        error,
      );
      results.set(member, "retry");
    }
  }
  return results;
}

// Reads only this dispatcher's own due entries, so IDs owned by other
// dispatchers (or left by removed jobs) can neither block nor be dequeued here.
async function getDueJobs(
  redis: RedisClient,
  jobs: readonly Job[],
  { now, deadlineMs }: RunWindow,
) {
  const nowMs = now();
  const due: Array<{ member: string; job: Job; score: number }> = [];
  for (const job of jobs) {
    if (now() >= deadlineMs) {
      logBudget();
      return undefined;
    }
    try {
      const score = await redis.zScore(job.dueKey, job.id);
      if (score != null && score <= nowMs)
        due.push({ member: job.id, job, score });
    } catch (error) {
      logDiagnostic(
        "warn",
        "job_runner_job_failed",
        { workflow: "job_runner", phase: "due_score", jobId: job.id },
        error,
      );
    }
  }
  return due.sort((a, b) => a.score - b.score);
}

async function runDueJob<T extends JobRecord>(
  redis: RedisClient,
  worker: JobWorker<T>,
  { now, deadlineMs }: RunWindow,
): Promise<RunResult> {
  const { storage, lockKey, lockTtlMs } = worker;
  const locked = await withRedisLock(
    redis,
    lockKey,
    lockTtlMs,
    async (activeRunId): Promise<RunResult> => {
      const startedAt = now();
      if (startedAt >= deadlineMs) return "budget";
      let interrupted: InterruptedClaim | undefined;
      const claimed = await updateJobRecord(redis, storage, (current) => {
        interrupted = undefined;
        if (
          now() >= deadlineMs ||
          !isDueJobRecord(current, storage.version, startedAt)
        )
          return undefined;
        if (current.status !== "processing")
          return { status: "processing", startedAt, activeRunId };
        interrupted = countInterruptedClaim(worker.backoff, current);
        return interrupted.exhausted
          ? interrupted.patch
          : {
              ...interrupted.patch,
              status: "processing",
              startedAt,
              activeRunId,
            };
      });
      if (!claimed) {
        if (now() >= deadlineMs) return "budget";
        await updateJobRecord(redis, storage, () => ({}));
        return "not_due";
      }
      if (interrupted) logInterruptedClaim(storage.id, claimed, interrupted);
      if (interrupted?.exhausted) return "exhausted";
      const record = interrupted
        ? {
            ...claimed,
            status: "pending" as const,
            attempts: interrupted.patch.attempts,
          }
        : claimed;
      if (now() >= deadlineMs) {
        // The claim itself can consume the remaining budget. Preserve the
        // original due time and any force request made during the claim.
        await updateJobRecord(redis, storage, (current) =>
          current.version === storage.version &&
          current.activeRunId === activeRunId &&
          current.status === "processing"
            ? {
                status: record.status ?? "pending",
                startedAt: record.startedAt ?? null,
                activeRunId: "",
              }
            : undefined,
        );
        return "budget";
      }
      const outcome = await executeJob(
        worker,
        record,
        startedAt,
        () => now() < deadlineMs,
      );
      return persistJobOutcome(
        redis,
        worker,
        { record, activeRunId, startedAt },
        outcome,
      );
    },
    { nowMs: now() },
  );
  return locked.acquired ? locked.result : "busy";
}

type InterruptedClaim = {
  exhausted: boolean;
  patch: Partial<JobRecord> & { attempts: number };
};

// A record still marked processing when this run holds the job lock was left
// by a run that ended (or was killed) without recording its outcome: the lock
// outlives every request. It counts as a failed attempt.
function countInterruptedClaim(
  backoff: BackoffPolicy,
  current: Partial<JobRecord>,
): InterruptedClaim {
  const attempts = (current.attempts ?? 0) + 1;
  const exhausted = getJobRetry(backoff, attempts).exhausted;
  return {
    exhausted,
    patch: {
      attempts,
      lastError: interruptedClaimError,
      ...(exhausted
        ? { status: "exhausted", nextRunAt: null, activeRunId: "" }
        : {}),
    },
  };
}

const interruptedClaimError = "interrupted_claim";

function logInterruptedClaim(
  jobId: string,
  previous: Partial<JobRecord>,
  { exhausted, patch }: InterruptedClaim,
): void {
  logDiagnostic(
    "warn",
    exhausted
      ? "job_runner_attempts_exhausted"
      : "job_runner_claim_interrupted",
    {
      workflow: "job_runner",
      jobId,
      attempts: patch.attempts,
      interruptedStartedAt: previous.startedAt ?? undefined,
      reason: interruptedClaimError,
    },
  );
}

type JobClaim<T extends JobRecord> = {
  record: Partial<T>;
  activeRunId: string;
  startedAt: number;
};

async function executeJob<T extends JobRecord>(
  worker: JobWorker<T>,
  record: Partial<T>,
  startedAt: number,
  canStart: () => boolean,
): Promise<JobOutcome<T>> {
  try {
    return await worker.handle(record, startedAt, canStart);
  } catch (error) {
    logDiagnostic(
      "warn",
      "job_runner_job_failed",
      {
        workflow: "job_runner",
        phase: "handler",
        jobId: worker.storage.id,
      },
      error,
    );
    return {
      status: "retry",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function persistJobOutcome<T extends JobRecord>(
  redis: RedisClient,
  { storage, backoff }: JobWorker<T>,
  claim: JobClaim<T>,
  outcome: JobOutcome<T>,
): Promise<RunResult> {
  const { activeRunId, startedAt } = claim;
  if (outcome.status === "retry")
    return retryJob(redis, storage, claim, backoff, outcome.message);
  let rescheduled = false;
  const finished = await updateJobRecord(redis, storage, (current) => {
    const ownsRecord =
      current.version === storage.version &&
      current.activeRunId === activeRunId;
    // Assigned on every attempt, because the transaction can run this again.
    // The handler or a concurrent request asked for another run and saved its
    // due time. The work itself succeeded, so this isn't a failed attempt.
    rescheduled = ownsRecord && current.status === "pending";
    if (!ownsRecord || current.status !== "processing") return;
    if (outcome.status === "remove") return null;
    return outcome.status === "defer"
      ? {
          status: "pending",
          nextRunAt: outcome.nextRunAt,
          activeRunId: "",
        }
      : {
          ...outcome.fields,
          status: "complete",
          completedAt: startedAt,
          lastError: "",
          activeRunId: "",
        };
  });
  if (!finished) return rescheduled ? "rescheduled" : "retry";
  return outcome.status === "defer" ? "deferred" : "complete";
}

async function retryJob<T extends JobRecord>(
  redis: RedisClient,
  storage: JobStorage<T>,
  { record, activeRunId, startedAt }: JobClaim<T>,
  backoff: BackoffPolicy,
  message: string,
): Promise<"retry" | "exhausted"> {
  const attempts = (record.attempts ?? 0) + 1;
  const retry = getJobRetry(backoff, attempts);
  const previous = await updateJobRecord(redis, storage, (current) => {
    if (
      current.version !== storage.version ||
      current.activeRunId !== activeRunId
    )
      return;
    if (current.status === "pending") {
      return {
        attempts,
        lastError: message,
        activeRunId: "",
        ...(retry.exhausted
          ? {}
          : {
              nextRunAt: Math.min(
                startedAt + retry.delayMs,
                current.nextRunAt ?? Infinity,
              ),
            }),
      };
    }
    if (current.status !== "processing") return;
    return {
      status: retry.exhausted ? "exhausted" : "pending",
      nextRunAt: retry.exhausted ? null : startedAt + retry.delayMs,
      attempts,
      lastError: message,
      activeRunId: "",
    };
  });
  if (!retry.exhausted || previous?.status !== "processing") return "retry";
  logDiagnostic("warn", "job_runner_attempts_exhausted", {
    workflow: "job_runner",
    jobId: storage.id,
    attempts,
  });
  return "exhausted";
}

function logBudget(deferred?: number): void {
  logDiagnostic("info", "job_runner_budget_deferred", {
    workflow: "job_runner",
    deferred,
  });
}
