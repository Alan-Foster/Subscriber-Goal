import { ScheduledActionManager } from "@devvit/protos/json/devvit/plugin/scheduler/scheduler.js";
import { scheduler } from "@devvit/web/server";
import {
  logDiagnostic,
  sanitizeDiagnosticText,
} from "../../shared/diagnostics";
import { getJobRetry } from "../jobs/backoff";
import type { RedisClient } from "../types";
import { withTimeout } from "../utils/redditUtils";
import { runWatchedTransaction } from "../utils/watchedTransaction";

const cleanupStateKey = "scheduler_job_cleanup_v1";
const retentionSeconds = 30 * 24 * 60 * 60;
const attemptPolicy = { baseMs: 0, maxMs: 0, maxAttempts: 5 };
const maxCancelsPerRepair = 10;
const maxNamedJobGroups = 20;
const repairCompletionReserveMs = 1_000;
const context = { workflow: "app_repair", phase: "scheduler_job_cleanup" };

type Job = Awaited<ReturnType<typeof scheduler.listJobs>>[number];
const managers = [
  ["DEVVIT_JSON", ScheduledActionManager.DEVVIT_JSON],
  ["USER", ScheduledActionManager.USER],
  ["MANAGER_UNSPECIFIED", ScheduledActionManager.MANAGER_UNSPECIFIED],
] as const;
type Manager = (typeof managers)[number][0] | "unknown";
type InventoryJob = { job: Job; manager: Manager };

const oneOffSchedule = "one-off";

/** The jobs the current code creates. Keep in step with audit/scheduled-jobs.md. */
export const expectedScheduledJobs: Record<
  string,
  { manager: Manager; schedule: string }
> = {
  "posts-updater-job": { manager: "DEVVIT_JSON", schedule: "*/1 * * * *" },
  "app-account-recovery-job": { manager: "USER", schedule: oneOffSchedule },
  "milestone-notification-job": { manager: "USER", schedule: oneOffSchedule },
};
type Inventory = {
  jobs: InventoryJob[];
  observedIds: Set<string>;
  cancelledIds: Set<string>;
  /** Jobs that one listing shows and another doesn't, or shows differently. */
  conflicts: Map<string, Job>;
};
type Attempt = {
  name: string;
  attempts: number;
  firstSeenMs: number;
  lastError: string;
};
type BoundedCall = <T>(action: () => Promise<T>) => Promise<T>;
type Summary = {
  DEVVIT_JSON: number;
  USER: number;
  MANAGER_UNSPECIFIED: number;
  unknown: number;
  cancelled: number;
  kept: number;
  uncertain: number;
  exhausted: number;
  exhaustedAttempts?: number;
  oldestExhaustedFirstSeenMs?: number;
  deferred: number;
  /** Jobs left after the cleanup, how many weren't expected, and how many weren't named. */
  remaining?: number;
  unexpected?: number;
  unnamed?: number;
  /** Jobs the listings disagree about. Replaces the three totals above. */
  conflicting?: number;
};

function mayCancel({ job, manager }: InventoryJob): boolean {
  if (manager !== "USER" && manager !== "MANAGER_UNSPECIFIED") return false;
  // Blocks cron: 4783d61^:_original/src/triggers/appChanged.ts.
  if ("cron" in job)
    return job.name === "postsUpdaterJob" && job.cron === "* * * * *";
  // Runtime one-off from 32c29d7:src/server/core/inviteNewSubs.ts, removed in b6a12c4.
  return (
    job.name === "invite-new-subs-delivery-job" &&
    Number.isFinite(job.runAt.getTime())
  );
}

export async function cleanupScheduledJobs(
  redis: RedisClient,
  nowMs: number,
  remainingMs: () => number,
): Promise<void> {
  const summary: Summary = {
    DEVVIT_JSON: 0,
    USER: 0,
    MANAGER_UNSPECIFIED: 0,
    unknown: 0,
    cancelled: 0,
    kept: 0,
    uncertain: 0,
    exhausted: 0,
    deferred: 0,
  };
  const hasBudget = () => remainingMs() > repairCompletionReserveMs;
  const call: BoundedCall = async (action) => {
    const timeout = remainingMs() - repairCompletionReserveMs;
    if (timeout <= 0) throw new Error("Scheduler cleanup budget exhausted");
    return withTimeout(action(), timeout, "Scheduler cleanup deadline");
  };
  let reason = "completed";
  let inventory: Inventory | undefined;
  try {
    if (!hasBudget()) {
      reason = "budget";
    } else {
      inventory = await listInventory(call, summary);
      reason = inventory
        ? await cleanupInventory(
            redis,
            inventory,
            nowMs,
            call,
            hasBudget,
            summary,
          )
        : "inventory_unavailable";
    }
    if (reason === "nothing_to_cancel" || reason === "budget") {
      logDiagnostic("info", "scheduler_job_cleanup_skipped", {
        ...context,
        reason,
      });
    }
  } catch (error) {
    reason = "cleanup_failed";
    logDiagnostic("warn", "scheduler_job_cleanup_failed", context, error);
  } finally {
    if (inventory) reportRemainingJobs(inventory, summary);
    logDiagnostic("info", "scheduler_job_cleanup_summary", {
      ...context,
      ...summary,
      reason,
    });
  }
}

/**
 * Names every job left after the cleanup (R-S8-01), one line per name, schedule
 * and manager, so a log check can compare them with audit/scheduled-jobs.md. A
 * job the code doesn't expect is a warning, and is listed first. When the
 * listings disagree, the totals are left out, so the summary can't look complete.
 */
function reportRemainingJobs(
  { jobs, cancelledIds, conflicts }: Inventory,
  summary: Summary,
): void {
  const groups = new Map<
    string,
    { name: string; manager: Manager; schedule: string; count: number }
  >();
  const remaining = jobs.filter(({ job }) => !cancelledIds.has(job.id));
  for (const { job, manager } of remaining) {
    const schedule = "cron" in job ? job.cron : oneOffSchedule;
    const key = JSON.stringify([job.name, manager, schedule]);
    const group = groups.get(key) ?? {
      name: job.name,
      manager,
      schedule,
      count: 0,
    };
    group.count += 1;
    groups.set(key, group);
  }
  const named = [...groups.values()]
    .map((group) => ({ ...group, expected: isExpectedJobGroup(group) }))
    .sort((a, b) => Number(a.expected) - Number(b.expected));
  const countJobs = (list: typeof named) =>
    list.reduce((total, { count }) => total + count, 0);
  if (conflicts.size) {
    summary.conflicting = conflicts.size;
    reportConflicts(conflicts);
  } else {
    summary.remaining = remaining.length;
    summary.unexpected = countJobs(named.filter(({ expected }) => !expected));
    summary.unnamed = countJobs(named.slice(maxNamedJobGroups));
  }
  for (const group of named.slice(0, maxNamedJobGroups)) {
    logDiagnostic(group.expected ? "info" : "warn", "scheduler_job_remaining", {
      ...context,
      ...group,
    });
  }
}

function reportConflicts(conflicts: ReadonlyMap<string, Job>): void {
  // A one-off can be added or run between two listings. A cron should not change.
  const jobs = [...conflicts.values()].sort(
    (a, b) => Number("cron" in b) - Number("cron" in a),
  );
  for (const job of jobs.slice(0, maxNamedJobGroups)) {
    const recurring = "cron" in job;
    logDiagnostic(recurring ? "warn" : "info", "scheduler_job_list_conflict", {
      ...context,
      name: job.name,
      schedule: recurring ? job.cron : oneOffSchedule,
    });
  }
}

function isExpectedJobGroup(group: {
  name: string;
  manager: Manager;
  schedule: string;
  count: number;
}): boolean {
  if (!Object.hasOwn(expectedScheduledJobs, group.name)) return false;
  const expected = expectedScheduledJobs[group.name];
  return (
    expected?.manager === group.manager &&
    expected.schedule === group.schedule &&
    // A second copy of a recurring job runs its work twice.
    (group.schedule === oneOffSchedule || group.count === 1)
  );
}

async function listInventory(
  call: BoundedCall,
  summary: Summary,
): Promise<Inventory | undefined> {
  const [manifest, user, unspecified, all] = await Promise.all([
    listJobs(call, "DEVVIT_JSON", managers[0][1]),
    listJobs(call, "USER", managers[1][1]),
    listJobs(call, "MANAGER_UNSPECIFIED", managers[2][1]),
    listJobs(call, "all"),
  ]);
  if (!manifest || !user || !unspecified || !all) return;
  summary.DEVVIT_JSON = manifest.length;
  summary.USER = user.length;
  summary.MANAGER_UNSPECIFIED = unspecified.length;
  const manifestIds = new Set(manifest.map(({ id }) => id));
  const userJobs = new Map(user.map((job) => [job.id, job]));
  const unspecifiedJobs = new Map(unspecified.map((job) => [job.id, job]));
  const jobs: InventoryJob[] = Array.from(
    new Map(all.map((job) => [job.id, job])).values(),
    (job) => {
      if (manifestIds.has(job.id)) return { job, manager: "DEVVIT_JSON" };
      const userJob = userJobs.get(job.id);
      const unspecifiedJob = unspecifiedJobs.get(job.id);
      if (userJob && !unspecifiedJob && sameSchedule(job, userJob))
        return { job, manager: "USER" };
      if (unspecifiedJob && !userJob && sameSchedule(job, unspecifiedJob))
        return { job, manager: "MANAGER_UNSPECIFIED" };
      summary.unknown += 1;
      return { job, manager: "unknown" };
    },
  );
  const observedIds = new Set(
    [...manifest, ...user, ...unspecified, ...all].map(({ id }) => id),
  );
  return {
    jobs,
    observedIds,
    cancelledIds: new Set(),
    conflicts: findListConflicts(all, [...manifest, ...user, ...unspecified]),
  };
}

/** Each job listed by manager must be in the full listing once, unchanged. */
function findListConflicts(all: Job[], byManager: Job[]): Map<string, Job> {
  const allJobs = new Map(all.map((job) => [job.id, job]));
  const seen = new Set<string>();
  const conflicts = new Map<string, Job>();
  for (const job of byManager) {
    const listed = allJobs.get(job.id);
    if (!listed || !sameSchedule(listed, job) || seen.has(job.id))
      conflicts.set(job.id, job);
    seen.add(job.id);
  }
  return conflicts;
}

/** After the cancels, only the jobs sent for cancellation may have gone. */
function addConfirmationConflicts(
  { jobs, conflicts }: Inventory,
  fresh: Job[],
  targetIds: ReadonlySet<string>,
): void {
  const before = new Map(jobs.map(({ job }) => [job.id, job]));
  const after = new Set(fresh.map(({ id }) => id));
  for (const job of fresh) {
    const known = before.get(job.id);
    if (!known || !sameSchedule(known, job)) conflicts.set(job.id, job);
  }
  for (const job of before.values()) {
    if (!after.has(job.id) && !targetIds.has(job.id))
      conflicts.set(job.id, job);
  }
}

function sameSchedule(first: Job, second: Job): boolean {
  if (first.name !== second.name) return false;
  return "cron" in first
    ? "cron" in second && first.cron === second.cron
    : "runAt" in second && first.runAt.getTime() === second.runAt.getTime();
}

async function listJobs(
  call: BoundedCall,
  filter: string,
  manager?: ScheduledActionManager,
) {
  try {
    return await call(() =>
      manager === undefined
        ? scheduler.listJobs()
        : scheduler.listJobs([manager]),
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "scheduler_job_cleanup_list_failed",
      { ...context, filter },
      error,
    );
  }
}

function jobContext({ job, manager }: InventoryJob) {
  return {
    ...context,
    id: job.id,
    name: job.name,
    manager,
    ...("cron" in job ? { cron: job.cron } : { runAt: job.runAt.getTime() }),
  };
}

function readAttempt(
  raw: string | undefined,
  name: string,
): Attempt | undefined {
  if (raw === undefined) return;
  const entry = JSON.parse(raw) as Partial<Attempt> | null;
  if (
    entry?.name !== name ||
    typeof entry.attempts !== "number" ||
    !Number.isSafeInteger(entry.attempts) ||
    entry.attempts < 1 ||
    typeof entry.firstSeenMs !== "number" ||
    !Number.isFinite(entry.firstSeenMs) ||
    typeof entry.lastError !== "string"
  )
    throw new Error("Invalid stored scheduler cleanup attempt");
  return {
    name,
    attempts: entry.attempts,
    firstSeenMs: entry.firstSeenMs,
    lastError: entry.lastError,
  };
}

function collectCancellationCandidates(
  jobs: InventoryJob[],
  history: Record<string, string>,
  summary: Summary,
) {
  const candidates: { item: InventoryJob; prior?: Attempt }[] = [];

  for (const item of jobs) {
    if (!mayCancel(item)) {
      summary.kept += 1;
      // Poll was configured in devvit.json at 32c29d7. Never cancel it.
      if (
        item.manager === "unknown" ||
        item.job.name === "invite-new-subs-poll-job"
      ) {
        logDiagnostic("info", "scheduler_job_cleanup_kept", {
          ...jobContext(item),
          reason:
            item.manager === "unknown" ? "unknown_manager" : "manifest_managed",
        });
      }
      continue;
    }
    let prior: Attempt | undefined;
    try {
      prior = readAttempt(history[item.job.id], item.job.name);
    } catch (error) {
      // Never cancel on unreadable history, and let other jobs proceed (#344).
      summary.kept += 1;
      logDiagnostic(
        "warn",
        "scheduler_job_cleanup_kept",
        { ...jobContext(item), reason: "attempt_history_unreadable" },
        error,
      );
      continue;
    }
    if (prior && getJobRetry(attemptPolicy, prior.attempts).exhausted) {
      summary.exhausted += 1;
      summary.exhaustedAttempts = attemptPolicy.maxAttempts;
      summary.oldestExhaustedFirstSeenMs = Math.min(
        summary.oldestExhaustedFirstSeenMs ?? prior.firstSeenMs,
        prior.firstSeenMs,
      );
      logDiagnostic("info", "scheduler_job_cleanup_kept", {
        ...jobContext(item),
        outcome: "exhausted",
        attempts: prior.attempts,
        firstSeenMs: prior.firstSeenMs,
      });
    } else {
      candidates.push(prior ? { item, prior } : { item });
    }
  }
  return candidates;
}

async function cleanupInventory(
  redis: RedisClient,
  inventory: Inventory,
  nowMs: number,
  call: BoundedCall,
  hasBudget: () => boolean,
  summary: Summary,
): Promise<string> {
  const { jobs, observedIds } = inventory;
  const history = await call(() => redis.hGetAll(cleanupStateKey));
  const absent = Object.keys(history).filter((id) => !observedIds.has(id));
  if (absent.length) await call(() => redis.hDel(cleanupStateKey, absent));
  const candidates = collectCancellationCandidates(jobs, history, summary);

  if (!candidates.length) return "nothing_to_cancel";
  // Prefer unattempted jobs so a partial repair cannot starve later candidates.
  candidates.sort(
    (a, b) => (a.prior?.attempts ?? 0) - (b.prior?.attempts ?? 0),
  );
  const awaitingConfirmation: { item: InventoryJob; attempt: Attempt }[] = [];
  for (const { item, prior } of candidates.slice(0, maxCancelsPerRepair)) {
    if (!hasBudget()) break;
    const attempt = await cancelCandidate(
      redis,
      item,
      prior,
      nowMs,
      call,
      summary,
    );
    if (attempt) awaitingConfirmation.push({ item, attempt });
  }
  summary.deferred =
    candidates.length - awaitingConfirmation.length - summary.uncertain;
  if (awaitingConfirmation.length) {
    await confirmCancellations(
      redis,
      awaitingConfirmation,
      call,
      summary,
      inventory,
    );
  }
  return summary.deferred > 0 ? "budget_or_batch" : "completed";
}

async function writeAttempt(
  redis: RedisClient,
  call: BoundedCall,
  id: string,
  attempt: Attempt,
) {
  // The app-repair worker already owns the lease. Store the attempt and TTL
  // together before dispatch, so a killed run cannot lose the cap.
  await call(() =>
    runWatchedTransaction({
      redis,
      keys: [cleanupStateKey],
      attempts: 1,
      exhaustedError: () => new Error("Scheduler cleanup history changed"),
      prepare: () => ({
        result: undefined,
        write: async (tx) => {
          await tx.hSet(cleanupStateKey, { [id]: JSON.stringify(attempt) });
          await tx.expire(cleanupStateKey, retentionSeconds);
        },
      }),
    }),
  );
}

async function cancelCandidate(
  redis: RedisClient,
  item: InventoryJob,
  prior: Attempt | undefined,
  nowMs: number,
  call: BoundedCall,
  summary: Summary,
): Promise<Attempt | undefined> {
  const attempt = {
    name: item.job.name,
    attempts: (prior?.attempts ?? 0) + 1,
    firstSeenMs: prior?.firstSeenMs ?? nowMs,
    lastError: "cancellation_unconfirmed",
  };
  await writeAttempt(redis, call, item.job.id, attempt);
  try {
    await call(() => scheduler.cancelJob(item.job.id));
    return attempt;
  } catch (error) {
    // diagnostic-allow-silent: reportUncertainty logs the cancellation error with its persisted attempt.
    reportUncertainty(item, attempt, "cancel_failed", summary, error);
    if (error instanceof Error)
      await writeAttempt(redis, call, item.job.id, {
        ...attempt,
        lastError: sanitizeDiagnosticText(error),
      });
  }
}

function reportUncertainty(
  item: InventoryJob,
  attempt: Attempt,
  reason: string,
  summary: Summary,
  error?: unknown,
) {
  summary.uncertain += 1;
  logDiagnostic(
    "warn",
    "scheduler_job_cleanup_uncertain",
    {
      ...jobContext(item),
      reason,
      attempts: attempt.attempts,
      firstSeenMs: attempt.firstSeenMs,
    },
    error,
  );
}

async function confirmCancellations(
  redis: RedisClient,
  pending: { item: InventoryJob; attempt: Attempt }[],
  call: BoundedCall,
  summary: Summary,
  inventory: Inventory,
) {
  const fresh = await listJobs(call, "confirmation");
  if (fresh)
    addConfirmationConflicts(
      inventory,
      fresh,
      new Set(pending.map(({ item }) => item.job.id)),
    );
  const present = new Set(fresh?.map(({ id }) => id));
  const confirmed: string[] = [];
  for (const { item, attempt } of pending) {
    if (!fresh || present.has(item.job.id)) {
      reportUncertainty(
        item,
        attempt,
        fresh ? "still_listed" : "confirmation_unavailable",
        summary,
      );
      continue;
    }
    confirmed.push(item.job.id);
    inventory.cancelledIds.add(item.job.id);
    summary.cancelled += 1;
    logDiagnostic("info", "scheduler_job_cleanup_cancelled", {
      ...jobContext(item),
      outcome: "cancelled",
    });
  }
  if (confirmed.length)
    await call(() => redis.hDel(cleanupStateKey, confirmed));
}
