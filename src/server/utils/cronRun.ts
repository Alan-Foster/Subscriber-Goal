import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";

// Cron rule (AGENTS.md, "Silent failures"): every action a repeating job
// performs has a command-line outcome and error handling, and a failure that
// recurs across runs is visible as recurring. Each run ends with one summary
// line that also proves the job ran.

export type CronActionOutcome =
  | { status: "acted"; detail?: string }
  | { status: "skipped"; reason: string }
  | { status: "idle" };

type RecordedOutcome =
  | CronActionOutcome
  | { status: "ran" }
  | { status: "failed"; repeatCount: number };

type FailureRecord = { count: number; firstSeenMs: number; lastError: string };

/** One Redis hash per job: field = action name, value = FailureRecord JSON. */
export const cronActionFailuresKey = (job: string): string =>
  `cron_action_failures_v1:${job}`;
/** Failure records expire after a week without any failure. */
export const cronActionFailureTtlSeconds = 7 * 24 * 60 * 60;

const maxErrorTextLength = 200;

function parseFailure(raw: string | undefined): FailureRecord | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<FailureRecord>;
    if (
      typeof value.count === "number" &&
      typeof value.firstSeenMs === "number"
    ) {
      return {
        count: value.count,
        firstSeenMs: value.firstSeenMs,
        lastError: String(value.lastError ?? ""),
      };
    }
  } catch {
    // diagnostic-allow-silent: an unreadable record is replaced on the next failure and reported in the summary as a fresh failure.
  }
  return undefined;
}

function describeOutcome(outcome: RecordedOutcome, durationMs: number): string {
  const timing = `${durationMs}ms`;
  switch (outcome.status) {
    case "skipped":
      return `skipped(${outcome.reason}) ${timing}`;
    case "failed":
      return `failed(x${outcome.repeatCount}) ${timing}`;
    case "acted":
      return outcome.detail
        ? `acted(${outcome.detail}) ${timing}`
        : `acted ${timing}`;
    default:
      return `${outcome.status} ${timing}`;
  }
}

/**
 * Lets an action report a failure it caught and logged itself, so the run
 * still counts it (repeat count, summary) even though nothing was thrown.
 * `reason` should be short and stable across runs, e.g. a workflow name or
 * `post:t3_abc`, because it's shown in the summary.
 */
export type CronFailureReporter = (reason: string) => void;

/** Default for actions called outside a cron run. */
export const ignoreCronFailure: CronFailureReporter = () => undefined;

export type CronRun = {
  /**
   * Runs one action. A thrown error is logged with its repeat count and
   * swallowed so later actions still run; the result is then `undefined`.
   */
  action<T>(
    name: string,
    run: (fail: CronFailureReporter) => Promise<T>,
    outcomeOf?: (result: T) => CronActionOutcome,
  ): Promise<T | undefined>;
  /** Records an action that was deliberately not run, with its reason. */
  skip(name: string, reason: string): void;
  /** Persists failure counts and prints the run's summary line. */
  finish(): Promise<void>;
};

export async function startCronRun(
  redis: RedisClient,
  job: string,
  nowMs: () => number = Date.now,
): Promise<CronRun> {
  const startedAt = nowMs();
  const key = cronActionFailuresKey(job);
  let previous: Record<string, string> = {};
  try {
    previous = (await redis.hGetAll(key)) ?? {};
  } catch (error) {
    logDiagnostic(
      "warn",
      "cron_failure_state_unavailable",
      { workflow: job, phase: "load" },
      error,
    );
  }
  const outcomes = new Map<string, { outcome: RecordedOutcome; ms: number }>();
  const failures = new Map<string, FailureRecord>();
  const recovered: string[] = [];

  // A thrown error is logged here at error level with the error itself. A
  // failure the action reported through `fail` was already logged by the
  // action, so this adds only the repeat count at warn level.
  const recordFailure = (
    name: string,
    actionStart: number,
    detail: string,
    thrown?: { error: unknown },
  ): void => {
    const prior = parseFailure(previous[name]);
    const failure: FailureRecord = {
      count: (prior?.count ?? 0) + 1,
      firstSeenMs: prior?.firstSeenMs ?? actionStart,
      lastError: detail.slice(0, maxErrorTextLength),
    };
    failures.set(name, failure);
    outcomes.set(name, {
      outcome: { status: "failed", repeatCount: failure.count },
      ms: nowMs() - actionStart,
    });
    logDiagnostic(
      thrown ? "error" : "warn",
      "cron_action_failed",
      {
        workflow: job,
        phase: name,
        repeatCount: failure.count,
        firstSeenAt: new Date(failure.firstSeenMs).toISOString(),
        recurring: failure.count > 1,
        ...(thrown ? {} : { reason: detail }),
      },
      thrown?.error,
    );
  };

  const recordSuccess = (
    name: string,
    actionStart: number,
    outcome: RecordedOutcome,
  ): void => {
    outcomes.set(name, { outcome, ms: nowMs() - actionStart });
    const prior = parseFailure(previous[name]);
    if (!prior) return;
    recovered.push(name);
    logDiagnostic("info", "cron_action_recovered", {
      workflow: job,
      phase: name,
      previousFailures: prior.count,
      firstSeenAt: new Date(prior.firstSeenMs).toISOString(),
    });
  };

  // One line per action as it finishes, so a run cut off at the 30-second
  // limit still shows which actions completed and how long each took.
  const logStep = (name: string): void => {
    const entry = outcomes.get(name);
    if (!entry) return;
    console.info(
      `[${job.replaceAll("_", "-")}] step=${name} ${describeOutcome(entry.outcome, entry.ms)}`,
    );
  };

  return {
    async action(name, run, outcomeOf) {
      const actionStart = nowMs();
      const reported: string[] = [];
      try {
        const result = await run((reason) => {
          reported.push(reason);
        });
        if (reported.length > 0) {
          recordFailure(name, actionStart, [...new Set(reported)].join(","));
        } else {
          recordSuccess(
            name,
            actionStart,
            outcomeOf ? outcomeOf(result) : { status: "ran" },
          );
        }
        logStep(name);
        return result;
      } catch (error) {
        // diagnostic-allow-silent: recordFailure logs cron_action_failed at error level with this error.
        recordFailure(
          name,
          actionStart,
          error instanceof Error ? error.message : String(error),
          { error },
        );
        logStep(name);
        return undefined;
      }
    },

    skip(name, reason) {
      outcomes.set(name, { outcome: { status: "skipped", reason }, ms: 0 });
      logStep(name);
    },

    async finish() {
      await persistFailureState(redis, key, job, failures, recovered);
      const context: Record<string, string | number | boolean> = {
        workflow: job,
        phase: "run_summary",
        durationMs: nowMs() - startedAt,
        failed: failures.size,
        recurringFailures: [...failures.values()].filter((f) => f.count > 1)
          .length,
      };
      for (const [name, { outcome, ms }] of outcomes) {
        context[`a_${name}`] = describeOutcome(outcome, ms);
      }
      logDiagnostic(
        failures.size > 0 ? "warn" : "info",
        "cron_run_summary",
        context,
      );
    },
  };
}

async function persistFailureState(
  redis: RedisClient,
  key: string,
  job: string,
  failures: Map<string, FailureRecord>,
  recovered: string[],
): Promise<void> {
  try {
    if (failures.size > 0) {
      await redis.hSet(
        key,
        Object.fromEntries(
          [...failures].map(([name, failure]) => [
            name,
            JSON.stringify(failure),
          ]),
        ),
      );
      await redis.expire(key, cronActionFailureTtlSeconds);
    }
    if (recovered.length > 0) await redis.hDel(key, recovered);
  } catch (error) {
    logDiagnostic(
      "warn",
      "cron_failure_state_unavailable",
      { workflow: job, phase: "persist" },
      error,
    );
  }
}
