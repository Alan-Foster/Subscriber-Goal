import type { CronActionOutcome, CronFailureReporter } from "../utils/cronRun";
import type { RunResult } from "./runner";

/**
 * R-S9-08 (sweep 06A): turns `dispatchDueJobs` results into one cron outcome,
 * so the run summary shows which workers ran and how. A job that failed this
 * run (`retry`) or ran out of attempts (`exhausted`) is reported through
 * `fail`, which gives a recurring failure its repeat count. The runner has
 * already logged each of these. A saved deferral (`deferred`) and a new due
 * time saved while the job ran (`rescheduled`, #506) are normal outcomes and
 * are only listed. A `budget` entry (keyed by the job, or by
 * `jobRunnerBudgetEntry` when the deadline passed before due jobs were known)
 * shows the run deferred work.
 */
export function dueJobsOutcome(
  results: ReadonlyMap<string, RunResult>,
  fail: CronFailureReporter,
): CronActionOutcome {
  const ran = [...results].filter(([, result]) => result !== "not_due");
  for (const [jobId, result] of ran) {
    if (result === "retry" || result === "exhausted")
      fail(`${jobId}:${result}`);
  }
  if (ran.length === 0) return { status: "idle" };
  if (ran.every(([, result]) => result === "busy"))
    return { status: "skipped", reason: "lock_busy" };
  // The runner's deadline passed before any job finished: work is deferred,
  // not absent.
  if (ran.every(([, result]) => result === "budget"))
    return { status: "skipped", reason: "budget_exhausted" };
  return {
    status: "acted",
    detail: ran.map(([jobId, result]) => `${jobId}:${result}`).join(","),
  };
}
