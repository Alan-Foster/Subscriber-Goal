import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { withTimeout } from "./redditUtils";

// R-S8-04, R-W8-01 (sweep 06A): a minute with no run, or a run killed before
// its summary, leaves no line of its own. Each run records when it started,
// and when a run finishes it records which start finished. The next run
// compares them and reports the result in its summary line (D15: no extra
// lines). This is observational only: it never changes job ownership, and a
// failed read just reports "unknown".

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
  try {
    return await withTimeout(
      (async () => {
        // A missing mark stays undefined and becomes NaN below, which
        // describeCadence reads as "no previous run" or "not finished".
        const previousStart = await redis.hGet(key, "startedMs");
        const finishedStart = await redis.hGet(key, "finishedStartedMs");
        await redis.hSet(key, { startedMs: String(startedMs) });
        await redis.expire(key, cronRunMarksTtlSeconds);
        return describeCadence(
          startedMs,
          Number(previousStart),
          Number(finishedStart),
          intervalMs,
        );
      })(),
      cronRunMarkTimeoutMs,
      "cron run marks timed out",
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "cron_run_marks_unavailable",
      { workflow: job, phase: "run_start" },
      error,
    );
    return { previousRun: "unknown" };
  }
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
  try {
    await withTimeout(
      (async () => {
        await redis.hSet(key, { finishedStartedMs: String(startedMs) });
        await redis.expire(key, cronRunMarksTtlSeconds);
      })(),
      cronRunMarkTimeoutMs,
      "cron run marks timed out",
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "cron_run_marks_unavailable",
      { workflow: job, phase: "run_finish" },
      error,
    );
  }
}
