import {
  logDiagnostic,
  maxDiagnosticContextTextLength,
} from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { withTimeout } from "./redditUtils";
import { execWatchedTransaction } from "./watchedTransaction";

// Cron rule (AGENTS.md, "Silent failures"): every action a repeating job
// performs has a command-line outcome and error handling, and a failure that
// recurs across runs is visible as recurring. Each run ends with one summary
// line that also proves the job ran.
//
// Failure history is diagnostics, so no Redis call happens while actions run.
// A failure is logged at once; its repeat count is saved and shown in the
// summary at the end of the run, within one time limit.

export type CronActionOutcome =
  | { status: "acted"; detail?: string }
  | { status: "skipped"; reason: string }
  | { status: "idle" };

type FailureHistory = { count: number; firstRecordedMs: number };

type RecordedOutcome =
  | CronActionOutcome
  | { status: "ran" }
  | { status: "failed"; history?: FailureHistory; detail?: string };

/**
 * One hash per job and action: `count` and `firstRecordedMs`. Every failure
 * adds 1 and renews the expiry; a success leaves it alone. So the count
 * covers a streak of failures with no full day between them.
 */
export const cronActionFailureKey = (job: string, action: string): string =>
  `cron_action_failures_v2:${job}:${action}`;
export const cronActionFailureTtlSeconds = 24 * 60 * 60;

// Only failures renew the expiry. Reuse that timestamp without another write.
export async function startupRefreshCoolingDown(
  redis: RedisClient,
  action: "blacklist_refresh" | "icon_refresh",
): Promise<boolean> {
  const expires = await withTimeout(
    redis.expireTime(cronActionFailureKey("posts_updater", action)),
    250,
    "Refresh failure history timed out",
  );
  const age = Date.now() - (expires - cronActionFailureTtlSeconds) * 1000;
  return expires > 0 && age >= 0 && age < 3 * 60_000;
}
/** All failure-history Redis calls must finish this long after the run starts. */
export const cronHistoryDeadlineMs = 25_000;
/** A WATCH conflict with an overlapping run is retried this many times. */
export const cronHistoryMaxAttempts = 2;
/** Successful steps at or above this duration get their own step line. */
export const cronSlowStepMs = 1_000;

function describeOutcome(
  outcome: RecordedOutcome,
  durationMs: number,
  final: boolean,
): string {
  const timing = `${durationMs}ms`;
  switch (outcome.status) {
    case "skipped":
      return `skipped(${outcome.reason}) ${timing}`;
    case "failed": {
      // The action's own outcome (e.g. each due worker's result) stays
      // beside the failure count (sweep 06A).
      const detail = outcome.detail ? `; ${outcome.detail}` : "";
      if (!final)
        return outcome.detail
          ? `failed(${outcome.detail}) ${timing}`
          : `failed ${timing}`;
      const history = outcome.history;
      return history
        ? `failed(x${history.count} first recorded ${new Date(history.firstRecordedMs).toISOString()}${detail}) ${timing}`
        : `failed(history unavailable${detail}) ${timing}`;
    }
    case "acted":
      return outcome.detail
        ? `acted(${outcome.detail}) ${timing}`
        : `acted ${timing}`;
    default:
      return `${outcome.status} ${timing}`;
  }
}

/** The text an action's own outcome adds to a failed entry, if any. */
function describeTypedDetail(outcome: CronActionOutcome): string | undefined {
  if (outcome.status === "acted") return outcome.detail;
  if (outcome.status === "skipped") return `skipped:${outcome.reason}`;
  return undefined;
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
   * Runs one action. A thrown error is logged and swallowed so later actions
   * still run; the result is then `undefined`.
   */
  action<T>(
    name: string,
    run: (fail: CronFailureReporter) => Promise<T>,
    outcomeOf?: (result: T) => CronActionOutcome,
  ): Promise<T | undefined>;
  /** Records an action that was deliberately not run, with its reason. */
  skip(name: string, reason: string): void;
  /**
   * Adds run-level fields (for example the missing-tick observation) to the
   * summary line, so they need no line of their own.
   */
  annotate(fields: Record<string, string | number>): void;
  /** Saves failure counts and prints the run's summary line. */
  finish(): Promise<void>;
};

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
  const outcomes = new Map<string, { outcome: RecordedOutcome; ms: number }>();
  /** Failed action → when the failed attempt started. */
  const failures = new Map<string, number>();
  const notes: Record<string, string | number> = {};

  // A thrown error is logged at error level with the error itself. A failure
  // the action reported through `fail` was already logged by the action, so
  // this adds a warn line with the reason.
  const recordFailure = (
    name: string,
    actionStart: number,
    detail: string,
    thrown?: { error: unknown },
    outcomeDetail?: string,
  ): void => {
    failures.set(name, actionStart);
    outcomes.set(name, {
      outcome: {
        status: "failed",
        ...(outcomeDetail ? { detail: outcomeDetail } : {}),
      },
      ms: nowMs() - actionStart,
    });
    logDiagnostic(
      thrown ? "error" : "warn",
      "cron_action_failed",
      { workflow: job, phase: name, ...(thrown ? {} : { reason: detail }) },
      thrown?.error,
    );
  };

  // Failed and slow steps print a line as they finish, so a run cut off at
  // the 30-second limit still shows what went wrong or took the time. Every
  // other outcome is in the summary.
  const logStep = (name: string): void => {
    const entry = outcomes.get(name);
    if (!entry) return;
    if (entry.outcome.status !== "failed" && entry.ms < cronSlowStepMs) return;
    console.info(
      `[${job.replaceAll("_", "-")}] step=${name} ${describeOutcome(entry.outcome, entry.ms, false)}`,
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
          recordFailure(
            name,
            actionStart,
            [...new Set(reported)].join(","),
            undefined,
            outcomeOf ? describeTypedDetail(outcomeOf(result)) : undefined,
          );
        } else {
          const outcome = outcomeOf ? outcomeOf(result) : { status: "ran" };
          outcomes.set(name, {
            outcome: outcome as RecordedOutcome,
            ms: nowMs() - actionStart,
          });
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

    annotate(fields) {
      Object.assign(notes, fields);
    },

    async finish() {
      let histories = new Map<string, FailureHistory>();
      try {
        histories = await saveFailureHistory(
          redis,
          job,
          failures,
          startedAt + cronHistoryDeadlineMs,
          nowMs,
        );
      } finally {
        for (const [name, history] of histories) {
          const previous = outcomes.get(name);
          const detail =
            previous?.outcome.status === "failed"
              ? previous.outcome.detail
              : undefined;
          outcomes.set(name, {
            outcome: {
              status: "failed",
              history,
              ...(detail ? { detail } : {}),
            },
            ms: previous?.ms ?? 0,
          });
        }
        logRunSummary(job, outcomes, failures.size, nowMs() - startedAt, notes);
      }
    },
  };
}

function logRunSummary(
  job: string,
  outcomes: Map<string, { outcome: RecordedOutcome; ms: number }>,
  failed: number,
  durationMs: number,
  notes: Record<string, string | number>,
): void {
  const context: Record<string, string | number | boolean> = {
    ...notes,
    workflow: job,
    phase: "run_summary",
    durationMs,
    failed,
    recurringFailures: [...outcomes.values()].filter(
      ({ outcome }) =>
        outcome.status === "failed" && (outcome.history?.count ?? 0) > 1,
    ).length,
  };
  // Fast idle actions are listed by name only, to keep the line short.
  const idle: string[] = [];
  for (const [name, { outcome, ms }] of outcomes) {
    if (outcome.status === "idle" && ms < cronSlowStepMs) idle.push(name);
    else
      context[`a_${name}`] = fitSummaryField(
        job,
        name,
        describeOutcome(outcome, ms, true),
      );
  }
  if (idle.length > 0) context.idle = idle.join(",");
  logDiagnostic(failed > 0 ? "warn" : "info", "cron_run_summary", context);
}

/**
 * A diagnostic field keeps 300 characters. A longer outcome prints whole on
 * `cron_run_summary_detail` lines, split at commas, and the summary field
 * keeps its start and the duration, so nothing is cut off silently.
 */
function fitSummaryField(job: string, name: string, text: string): string {
  const limit = maxDiagnosticContextTextLength;
  if (text.length <= limit) return text;
  const parts: string[] = [];
  let part = "";
  for (const piece of text.split(/(?<=,)/)) {
    if (part && part.length + piece.length > limit) {
      parts.push(part);
      part = "";
    }
    part += piece;
  }
  parts.push(part);
  for (const [index, detail] of parts.entries())
    logDiagnostic("info", "cron_run_summary_detail", {
      workflow: job,
      phase: name,
      part: index + 1,
      parts: parts.length,
      detail: detail.slice(0, limit),
    });
  const duration = text.slice(text.lastIndexOf(" "));
  const marker = ` …(${parts.length} cron_run_summary_detail lines)`;
  return (
    text.slice(0, limit - marker.length - duration.length) + marker + duration
  );
}

/**
 * Adds this run's failures to each action's streak, all in one transaction
 * with the expiry, within the run's history deadline. Returns what was saved;
 * an action missing from the result is shown as "history unavailable".
 */
async function saveFailureHistory(
  redis: RedisClient,
  job: string,
  failures: Map<string, number>,
  deadlineMs: number,
  nowMs: () => number,
): Promise<Map<string, FailureHistory>> {
  if (failures.size === 0) return new Map();
  const context = { workflow: job, phase: "save_history" };
  // The timeout only stops this caller waiting. A transaction still in
  // flight checks this before EXEC, so nothing is saved after the summary
  // already said "history unavailable".
  let abandoned = false;
  const mayCommit = () => !abandoned && nowMs() < deadlineMs;
  for (let attempt = 1; attempt <= cronHistoryMaxAttempts; attempt++) {
    const remainingMs = deadlineMs - nowMs();
    if (remainingMs <= 0) {
      logDiagnostic("warn", "cron_failure_state_skipped", {
        ...context,
        reason: "run_deadline",
        failed: failures.size,
      });
      return new Map();
    }
    try {
      const saved = await withTimeout(
        commitFailureHistory(redis, job, failures, mayCommit),
        remainingMs,
        "cron failure history timed out",
      );
      if (saved) return saved;
    } catch (error) {
      abandoned = true;
      logDiagnostic("warn", "cron_failure_state_unavailable", context, error);
      return new Map();
    }
  }
  logDiagnostic("warn", "cron_failure_state_conflict", {
    ...context,
    reason: "watch_conflict_retries_exhausted",
    attempts: cronHistoryMaxAttempts,
  });
  return new Map();
}

const commandsPerAction = 4;

/**
 * One MULTI: per action hIncrBy, hSetNX, hGet, expire. `undefined` on a
 * WATCH conflict. Discards instead of sending EXEC once `mayCommit` is false.
 */
async function commitFailureHistory(
  redis: RedisClient,
  job: string,
  failures: Map<string, number>,
  mayCommit: () => boolean,
): Promise<Map<string, FailureHistory> | undefined> {
  const names = [...failures.keys()];
  const keys = names.map((name) => cronActionFailureKey(job, name));
  const tx = await redis.watch(...keys);
  let inMulti = false;
  try {
    await tx.multi();
    inMulti = true;
    for (const [index, name] of names.entries()) {
      const key = keys[index] ?? cronActionFailureKey(job, name);
      await tx.hIncrBy(key, "count", 1);
      await tx.hSetNX(key, "firstRecordedMs", String(failures.get(name)));
      await tx.hGet(key, "firstRecordedMs");
      await tx.expire(key, cronActionFailureTtlSeconds);
    }
    if (!mayCommit())
      throw new Error("cron failure history deadline passed before EXEC");
    const results = (await execWatchedTransaction(tx)) as
      unknown[] | null | undefined;
    if (!results || results.length < names.length * commandsPerAction)
      return undefined;
    const saved = new Map<string, FailureHistory>();
    for (const [index, name] of names.entries()) {
      const count = Number(results[index * commandsPerAction]);
      const firstRecordedMs = Number(results[index * commandsPerAction + 2]);
      if (Number.isFinite(count) && Number.isFinite(firstRecordedMs))
        saved.set(name, { count, firstRecordedMs });
    }
    return saved;
  } catch (error) {
    try {
      await (inMulti ? tx.discard() : tx.unwatch());
    } catch {
      // diagnostic-allow-silent: the original error is logged by saveFailureHistory; this only releases the WATCH.
    }
    throw error;
  }
}
