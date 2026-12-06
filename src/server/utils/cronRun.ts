import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";

// Cron rule (AGENTS.md, "Silent failures"): every action a repeating job
// performs has a command-line outcome and error handling, and a failure that
// recurs across runs is visible as recurring. Each run ends with one summary
// line that also proves the job ran.
//
// Failure history is diagnostics, so it never runs before the job's real
// work: it's read the first time an action fails, or at the end of the run,
// and saved in one WATCH/MULTI transaction so overlapping runs can't lose or
// clear each other's records.

export type CronActionOutcome =
  | { status: "acted"; detail?: string }
  | { status: "skipped"; reason: string }
  | { status: "idle" };

type RecordedOutcome =
  | CronActionOutcome
  | { status: "ran" }
  | { status: "failed"; repeatCount: number };

type FailureRecord = {
  count: number;
  firstSeenMs: number;
  lastError: string;
  /** When the latest failure happened. Missing in records written before it existed. */
  lastSeenMs?: number;
};
type RunFailure = { failedAtMs: number; lastError: string };

/** One Redis hash per job: field = action name, value = FailureRecord JSON. */
export const cronActionFailuresKey = (job: string): string =>
  `cron_action_failures_v1:${job}`;
/** Failure records expire after a week without any failure. */
export const cronActionFailureTtlSeconds = 7 * 24 * 60 * 60;
/**
 * Failure history isn't saved once a run has used this much of the 30-second
 * job limit, so diagnostics never push real work past it.
 */
export const cronFailureStateCutoffMs = 25_000;
/** WATCH conflicts with an overlapping run are retried this many times. */
export const cronFailureStateMaxAttempts = 2;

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
        ...(typeof value.lastSeenMs === "number"
          ? { lastSeenMs: value.lastSeenMs }
          : {}),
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

async function readFailureState(
  redis: RedisClient,
  key: string,
  job: string,
): Promise<Record<string, string>> {
  try {
    return (await redis.hGetAll(key)) ?? {};
  } catch (error) {
    logDiagnostic(
      "warn",
      "cron_failure_state_unavailable",
      { workflow: job, phase: "load" },
      error,
    );
    return {};
  }
}

/**
 * Starts a cron run. It makes no Redis call, so the job's real work starts at
 * once; it stays async so callers don't change if setup ever needs I/O.
 */
export function startCronRun(
  redis: RedisClient,
  job: string,
  nowMs: () => number = Date.now,
): Promise<CronRun> {
  return Promise.resolve(createCronRun(redis, job, nowMs));
}

function createCronRun(
  redis: RedisClient,
  job: string,
  nowMs: () => number,
): CronRun {
  const startedAt = nowMs();
  const key = cronActionFailuresKey(job);
  let previous: Promise<Record<string, string>> | undefined;
  const loadPrevious = () => (previous ??= readFailureState(redis, key, job));
  const outcomes = new Map<string, { outcome: RecordedOutcome; ms: number }>();
  const failures = new Map<string, RunFailure>();
  /** Action name → when the successful attempt started. */
  const succeeded = new Map<string, number>();

  // A thrown error is logged here at error level with the error itself. A
  // failure the action reported through `fail` was already logged by the
  // action, so this adds only the repeat count at warn level.
  const recordFailure = async (
    name: string,
    actionStart: number,
    detail: string,
    thrown?: { error: unknown },
  ): Promise<void> => {
    const prior = parseFailure((await loadPrevious())[name]);
    const count = (prior?.count ?? 0) + 1;
    const firstSeenMs = prior?.firstSeenMs ?? actionStart;
    failures.set(name, {
      failedAtMs: actionStart,
      lastError: detail.slice(0, maxErrorTextLength),
    });
    outcomes.set(name, {
      outcome: { status: "failed", repeatCount: count },
      ms: nowMs() - actionStart,
    });
    logDiagnostic(
      thrown ? "error" : "warn",
      "cron_action_failed",
      {
        workflow: job,
        phase: name,
        repeatCount: count,
        firstSeenAt: new Date(firstSeenMs).toISOString(),
        recurring: count > 1,
        ...(thrown ? {} : { reason: detail }),
      },
      thrown?.error,
    );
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
          await recordFailure(
            name,
            actionStart,
            [...new Set(reported)].join(","),
          );
        } else {
          const outcome = outcomeOf ? outcomeOf(result) : { status: "ran" };
          outcomes.set(name, {
            outcome: outcome as RecordedOutcome,
            ms: nowMs() - actionStart,
          });
          succeeded.set(name, actionStart);
        }
        logStep(name);
        return result;
      } catch (error) {
        // diagnostic-allow-silent: recordFailure logs cron_action_failed at error level with this error.
        await recordFailure(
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
      await persistFailureState({
        redis,
        key,
        job,
        failures,
        succeeded,
        loadPrevious,
        elapsedMs: nowMs() - startedAt,
      });
      const context: Record<string, string | number | boolean> = {
        workflow: job,
        phase: "run_summary",
        durationMs: nowMs() - startedAt,
        failed: failures.size,
        recurringFailures: [...outcomes.values()].filter(
          ({ outcome }) =>
            outcome.status === "failed" && outcome.repeatCount > 1,
        ).length,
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

type FailureStatePlan = {
  writes: Record<string, string>;
  recovered: { name: string; prior: FailureRecord }[];
};

/** What this run changes, computed against the stored records it read. */
function planFailureState(
  stored: Record<string, string>,
  failures: Map<string, RunFailure>,
  succeeded: Map<string, number>,
): FailureStatePlan {
  const writes: Record<string, string> = {};
  for (const [name, failure] of failures) {
    const prior = parseFailure(stored[name]);
    writes[name] = JSON.stringify({
      count: (prior?.count ?? 0) + 1,
      firstSeenMs: prior?.firstSeenMs ?? failure.failedAtMs,
      lastError: failure.lastError,
      lastSeenMs: failure.failedAtMs,
    } satisfies FailureRecord);
  }
  const recovered: FailureStatePlan["recovered"] = [];
  for (const [name, succeededAtMs] of succeeded) {
    if (stored[name] === undefined) continue;
    const prior = parseFailure(stored[name]) ?? {
      count: 0,
      firstSeenMs: 0,
      lastError: "",
    };
    // An overlapping run failed this action after our success began: its
    // record is newer than our outcome, so it stays.
    if (prior.lastSeenMs !== undefined && prior.lastSeenMs > succeededAtMs)
      continue;
    recovered.push({ name, prior });
  }
  return { writes, recovered };
}

const planIsEmpty = (plan: FailureStatePlan): boolean =>
  Object.keys(plan.writes).length === 0 && plan.recovered.length === 0;

/**
 * Applies the plan in one transaction, re-read under WATCH. Returns the plan
 * that was committed, `undefined` after a WATCH conflict, or an empty plan
 * when there turned out to be nothing to change.
 */
async function commitFailureState(
  redis: RedisClient,
  key: string,
  failures: Map<string, RunFailure>,
  succeeded: Map<string, number>,
): Promise<FailureStatePlan | undefined> {
  const tx = await redis.watch(key);
  let inMulti = false;
  try {
    const plan = planFailureState(
      (await redis.hGetAll(key)) ?? {},
      failures,
      succeeded,
    );
    if (planIsEmpty(plan)) {
      await tx.unwatch();
      return plan;
    }
    await tx.multi();
    inMulti = true;
    if (Object.keys(plan.writes).length > 0) {
      await tx.hSet(key, plan.writes);
      await tx.expire(key, cronActionFailureTtlSeconds);
    }
    if (plan.recovered.length > 0)
      await tx.hDel(
        key,
        plan.recovered.map(({ name }) => name),
      );
    const result = await tx.exec();
    return result && result.length > 0 ? plan : undefined;
  } catch (error) {
    try {
      await (inMulti ? tx.discard() : tx.unwatch());
    } catch {
      // diagnostic-allow-silent: the original error is logged by persistFailureState; this only releases the WATCH.
    }
    throw error;
  }
}

async function persistFailureState({
  redis,
  key,
  job,
  failures,
  succeeded,
  loadPrevious,
  elapsedMs,
}: {
  redis: RedisClient;
  key: string;
  job: string;
  failures: Map<string, RunFailure>;
  succeeded: Map<string, number>;
  loadPrevious: () => Promise<Record<string, string>>;
  elapsedMs: number;
}): Promise<void> {
  if (elapsedMs >= cronFailureStateCutoffMs) {
    logDiagnostic("warn", "cron_failure_state_skipped", {
      workflow: job,
      phase: "persist",
      reason: "run_deadline",
      elapsedMs,
      failed: failures.size,
    });
    return;
  }
  // One plain read per run; the transaction runs only when something changes.
  if (planIsEmpty(planFailureState(await loadPrevious(), failures, succeeded)))
    return;
  try {
    for (let attempt = 1; attempt <= cronFailureStateMaxAttempts; attempt++) {
      const committed = await commitFailureState(
        redis,
        key,
        failures,
        succeeded,
      );
      if (!committed) continue;
      for (const { name, prior } of committed.recovered) {
        logDiagnostic("info", "cron_action_recovered", {
          workflow: job,
          phase: name,
          previousFailures: prior.count,
          firstSeenAt: new Date(prior.firstSeenMs).toISOString(),
        });
      }
      return;
    }
    logDiagnostic("warn", "cron_failure_state_conflict", {
      workflow: job,
      phase: "persist",
      reason: "watch_conflict_retries_exhausted",
      attempts: cronFailureStateMaxAttempts,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "cron_failure_state_unavailable",
      { workflow: job, phase: "persist" },
      error,
    );
  }
}
