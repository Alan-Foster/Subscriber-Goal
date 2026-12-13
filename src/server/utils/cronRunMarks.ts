import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { withTimeout } from "./redditUtils";
import { runWatchedTransaction } from "./watchedTransaction";

// R-S8-04, R-W8-01 (sweep 06A): a minute with no run, or a run killed before
// its summary, leaves no line of its own. Each run records when it started,
// and when a run finishes it records which start finished. The next run
// compares them and reports the result in its summary line (D15: no extra
// lines). This is observational only: it never changes job ownership, and a
// failed read just reports "unknown".
//
// Runs can overlap, and a timed-out call can still resume later, so every
// write is a WATCH/MULTI that checks the stored start first: a start never
// replaces a newer start, a finish is saved only while its own start is the
// latest, and no write begins after the mark deadline. The expiry is set in
// the same MULTI, so the key never exists without a TTL.

/** One small hash per job: `startedMs` and `finishedStartedMs`. */
export const cronRunMarksKey = (job: string): string =>
  `cron_run_marks_v1:${job}`;
export const cronRunMarksTtlSeconds = 7 * 24 * 60 * 60;
/** Marks are diagnostics: stop waiting for Redis after this long. */
export const cronRunMarkTimeoutMs = 2_000;
/** A gap longer than this between two starts means a minute had no run. */
export const cronRunGapMs = 90_000;
/** No run lasts longer than the 30-second request limit. */
export const cronRunMaxDurationMs = 30_000;

export type CronCadence = Record<string, string | number>;

/**
 * Reads the previous run's marks, then records this run's start. Returns
 * summary fields: `previousRun` (`finished`, `unfinished`, `overlapping`,
 * `none` or `unknown`) and, after a gap, `previousRunGapMs` and `missedRuns`.
 */
export async function observeCronRunStart(
  redis: RedisClient,
  job: string,
  startedMs: number,
  intervalMs = 60_000,
): Promise<CronCadence> {
  const key = cronRunMarksKey(job);
  return withMarkDeadline(
    job,
    "run_start",
    { previousRun: "unknown" },
    (open) =>
      runWatchedTransaction({
        redis,
        keys: [key],
        attempts: 2,
        beforeAttempt: open.assert,
        exhaustedError: () => new Error("cron run marks kept changing"),
        prepare: async () => {
          // A missing mark stays undefined and becomes NaN below, which
          // describeCadence reads as "no previous run" or "not finished".
          const previousRaw = await redis.hGet(key, "startedMs");
          const finishedRaw = await redis.hGet(key, "finishedStartedMs");
          const previousStart = Number(previousRaw);
          const finishedStart = Number(finishedRaw);
          const result = describeCadence(
            startedMs,
            previousStart,
            finishedStart,
            intervalMs,
          );
          if (previousStart >= startedMs) return { result };
          open.assert();
          return {
            result,
            write: async (tx) => {
              await tx.hSet(key, { startedMs: String(startedMs) });
              await tx.expire(key, cronRunMarksTtlSeconds);
            },
          };
        },
      }),
  );
}

function describeCadence(
  startedMs: number,
  previousStart: number,
  finishedStart: number,
  intervalMs: number,
): CronCadence {
  if (!Number.isFinite(previousStart) || previousStart <= 0)
    return { previousRun: "none" };
  const gapMs = startedMs - previousStart;
  const previousRun =
    finishedStart === previousStart
      ? "finished"
      : gapMs > cronRunMaxDurationMs
        ? "unfinished"
        : "overlapping";
  if (gapMs <= cronRunGapMs) return { previousRun };
  return {
    previousRun,
    previousRunGapMs: gapMs,
    missedRuns: Math.max(1, Math.round(gapMs / intervalMs) - 1),
  };
}

/** Records that the run which started at `startedMs` reached its end. */
export async function recordCronRunFinish(
  redis: RedisClient,
  job: string,
  startedMs: number,
): Promise<void> {
  const key = cronRunMarksKey(job);
  await withMarkDeadline(job, "run_finish", undefined, (open) =>
    runWatchedTransaction({
      redis,
      keys: [key],
      attempts: 2,
      beforeAttempt: open.assert,
      exhaustedError: () => new Error("cron run marks kept changing"),
      prepare: async () => {
        // A newer run has started: this finish says nothing about it.
        const latestStart = await redis.hGet(key, "startedMs");
        if (Number(latestStart) !== startedMs) return { result: undefined };
        open.assert();
        return {
          result: undefined,
          write: async (tx) => {
            await tx.hSet(key, { finishedStartedMs: String(startedMs) });
            await tx.expire(key, cronRunMarksTtlSeconds);
          },
        };
      },
    }),
  );
}

type MarkWindow = { assert: () => void };

/**
 * Runs one mark update within `cronRunMarkTimeoutMs`. After the deadline the
 * caller gets `fallback` and a warning, and the update starts no new write
 * if it resumes later.
 */
async function withMarkDeadline<T>(
  job: string,
  phase: "run_start" | "run_finish",
  fallback: T,
  update: (window: MarkWindow) => Promise<T>,
): Promise<T> {
  const deadlineMs = Date.now() + cronRunMarkTimeoutMs;
  let expired = false;
  const window: MarkWindow = {
    assert: () => {
      if (expired || Date.now() >= deadlineMs)
        throw new Error("cron run marks timed out");
    },
  };
  try {
    return await withTimeout(
      update(window),
      cronRunMarkTimeoutMs,
      "cron run marks timed out",
    );
  } catch (error) {
    expired = true;
    logDiagnostic(
      "warn",
      "cron_run_marks_unavailable",
      { workflow: job, phase },
      error,
    );
    return fallback;
  }
}
