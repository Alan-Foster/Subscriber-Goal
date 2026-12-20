import { redis, scheduler } from "@devvit/web/server";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { logDiagnostic } from "../../shared/diagnostics";
import { getJobBackoffDelay } from "../jobs/backoff";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  isMilestoneNotificationJob,
  countMilestonePageDeferral,
  milestoneNotificationPageDeferMaxAttempts,
  milestonePageDeferralCounterKey,
  parseState,
  type MilestoneNotificationPageState,
  type StateRedis,
  milestoneNotificationRecoveryKey,
  markContinuationScheduled,
  stateExpiration,
} from "./milestoneNotificationState";
import {
  type SchedulerClient,
  type MilestoneNotificationCampaignData,
  MILESTONE_NOTIFICATION_DELIVERY_ENABLED,
  milestoneNotificationDeadline,
  isMilestoneCampaignEligible,
  milestoneNotificationJobName,
  milestoneNotificationBatchDelayMs,
} from "./milestoneNotificationCampaign";

export const milestoneNotificationRecoveryBatchSize = 20;

type MilestoneRecoveryOptions = {
  redisClient?: StateRedis;
  schedulerClient?: SchedulerClient;
  getCampaign: (
    job: MilestoneNotificationJob,
  ) => Promise<MilestoneNotificationCampaignData | undefined>;
  deliveryEnabled?: boolean;
  now?: () => number;
  canStart?: () => boolean;
};

export type MilestoneRecoverySummary = {
  due: number;
  scheduled: number;
  failed: number;
  expired: number;
  /** Entries with nothing left to schedule, removed from the index. */
  stale: number;
  /** Due entries this run didn't settle; the next run takes them. */
  left: number;
};

// The key holds the post ID; the rest of it can contain a user ID.
const postIdFromPageKey = (key: string): string | undefined =>
  /:(t3_\w+):/.exec(key)?.[1];

export async function recoverMilestoneNotificationContinuations(
  options: MilestoneRecoveryOptions,
): Promise<MilestoneRecoverySummary> {
  const summary: MilestoneRecoverySummary = {
    due: 0,
    scheduled: 0,
    failed: 0,
    expired: 0,
    stale: 0,
    left: 0,
  };
  if (!(options.deliveryEnabled ?? MILESTONE_NOTIFICATION_DELIVERY_ENABLED))
    return summary;
  const client = options.redisClient ?? redis;
  const now = (options.now ?? Date.now)();
  const due = await client.zRange(milestoneNotificationRecoveryKey, 0, now, {
    by: "score",
    limit: { offset: 0, count: milestoneNotificationRecoveryBatchSize },
  });
  summary.due = due.length;
  for (const [index, { member: key }] of due.entries()) {
    if (options.canStart && !options.canStart()) {
      summary.left += due.length - index;
      break;
    }
    await recoverDuePage(client, key, now, options, summary);
  }
  return summary;
}
async function recoverDuePage(
  client: StateRedis,
  key: string,
  now: number,
  options: MilestoneRecoveryOptions,
  summary: MilestoneRecoverySummary,
): Promise<void> {
  let state: MilestoneNotificationPageState | undefined;
  try {
    const raw = await client.get(key);
    state = parseState(raw);
    if (!state?.child || state.continuation !== "pending") {
      const outcome = await removeStaleRecovery(client, key, raw);
      if (outcome !== "settled_elsewhere") summary[outcome] += 1;
      if (outcome === "stale" && !state) logLostCampaign(key, raw);
      return;
    }
    if ((state.nextRecoveryAt ?? 0) > now) {
      summary.left += 1;
      return;
    }
    const outcome = await recoverMilestoneContinuation(
      client,
      key,
      state,
      state.child,
      now,
      options,
    );
    if (outcome !== "settled_elsewhere") summary[outcome] += 1;
  } catch (error) {
    summary.failed += 1;
    logDiagnostic(
      "warn",
      "milestone_notification_recovery_failed",
      {
        workflow: "milestone_notification",
        phase: "continuation_recovery",
        postId: postIdFromPageKey(key),
        // Unknown when the saved page itself couldn't be read.
        attempts: state && (state.recoveryAttempts ?? 0) + 1,
      },
      error,
    );
    try {
      if (state?.child && state.continuation === "pending")
        await retryMilestoneContinuation(client, key, state, now);
    } catch (persistenceError) {
      logDiagnostic(
        "error",
        "milestone_notification_recovery_persistence_failed",
        {
          workflow: "milestone_notification",
          phase: "recovery_backoff",
          postId: postIdFromPageKey(key),
        },
        persistenceError,
      );
    }
  }
}

async function recoverMilestoneContinuation(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  job: MilestoneNotificationJob,
  now: number,
  options: MilestoneRecoveryOptions,
): Promise<"scheduled" | "expired" | "left" | "settled_elsewhere"> {
  // The route rejects a job that runs at or after the deadline.
  const runAt = now + milestoneNotificationBatchDelayMs;
  if (
    !isMilestoneNotificationJob(job) ||
    runAt >= milestoneNotificationDeadline(job.completedTime)
  ) {
    return endCampaign(client, key, state, now, "expired_or_invalid", {
      reason: "campaign_deadline",
    });
  }
  if (
    state.phase === "deferred" &&
    Number(await client.get(milestonePageDeferralCounterKey(state.job))) >=
      milestoneNotificationPageDeferMaxAttempts
  ) {
    return endCampaign(client, key, state, now, "page_attempt_cap", {
      reason: "page_attempt_cap",
    });
  }
  const campaign = await options.getCampaign(job);
  if (!campaign || !isMilestoneCampaignEligible(job, campaign, now)) {
    return endCampaign(client, key, state, now, "expired_or_ineligible");
  }
  if (options.canStart && !options.canStart()) return "left";
  // A provisional intent can survive a failed counter write or an interrupted
  // request. Charge it before sending it back through the scheduler.
  if (state.phase === "deferred" && !state.deferralCounted) {
    const attempts = await countMilestonePageDeferral(client, job, now);
    if (attempts >= milestoneNotificationPageDeferMaxAttempts) {
      return endCampaign(client, key, state, now, "page_attempt_cap", {
        reason: "page_attempt_cap",
        attempts,
      });
    }
    if (options.canStart && !options.canStart()) return "left";
  }
  await (options.schedulerClient ?? scheduler).runJob({
    name: milestoneNotificationJobName,
    data: job,
    runAt: new Date(runAt),
  });
  await markContinuationScheduled(
    client,
    key,
    now,
    state.phase === "deferred" ? state.owner : undefined,
  );
  if (state.phase === "deferred")
    logDiagnostic("info", "milestone_notification_deferred_page_recovered", {
      workflow: "milestone_notification",
      phase: "continuation_recovery",
      postId: job.postId,
    });
  return "scheduled";
}

async function removeStaleRecovery(
  client: StateRedis,
  key: string,
  raw: string | undefined,
): Promise<"stale" | "left" | "settled_elsewhere"> {
  // Publishers update the page and its due entry together. Watching the page
  // protects this entry without contending on changes to other pages' entries.
  const tx = await client.watch(key);
  if ((await client.get(key)) !== raw) {
    await tx.discard();
    return "left";
  }
  await tx.multi();
  await tx.zRem(milestoneNotificationRecoveryKey, [key]);
  const [removed] = await execWatchedTransaction<unknown>(tx);
  if (removed === 1) return "stale";
  return removed === 0 ? "settled_elsewhere" : "left";
}

// The existing retry series doubles from two seconds to 2^10 seconds.
export const milestoneRecoveryBackoff = { baseMs: 2_000, maxMs: 1_024_000 };

async function retryMilestoneContinuation(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  now: number,
): Promise<void> {
  const attempts = (state.recoveryAttempts ?? 0) + 1;
  if (
    state.phase === "deferred" &&
    attempts >= milestoneNotificationPageDeferMaxAttempts
  ) {
    await endCampaign(client, key, state, now, "recovery_attempt_cap", {
      reason: "recovery_attempt_cap",
      attempts,
    });
    return;
  }
  const deadline = milestoneNotificationDeadline(state.job.completedTime);
  const next = Math.min(
    deadline,
    now + getJobBackoffDelay(milestoneRecoveryBackoff, attempts),
  );
  logDiagnostic("warn", "milestone_notification_recovery_deferred", {
    workflow: "milestone_notification",
    phase: "recovery_backoff",
    postId: state.job.postId,
    attempts,
    nextRunAt: next,
    exhausted: next >= deadline,
  });
  await rescheduleRecovery(client, key, state, attempts, next, now);
}

export async function rescheduleRecovery(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  attempts: number,
  next: number,
  now: number,
  deferralCounted?: true,
): Promise<void> {
  const tx = await client.watch(key);
  if ((await client.get(key)) !== JSON.stringify(state)) {
    await tx.discard();
    logRecoveryRaceLost(state, "recovery_backoff", "state_changed");
    return;
  }
  await tx.multi();
  await tx.set(
    key,
    JSON.stringify({
      ...state,
      recoveryAttempts: attempts,
      ...(deferralCounted ? { deferralCounted } : {}),
      nextRecoveryAt: next,
      updatedAt: now,
    }),
    { expiration: stateExpiration(state.job) },
  );
  await tx.zAdd(milestoneNotificationRecoveryKey, { member: key, score: next });
  if (!(await execWatchedTransaction(tx)).length)
    logRecoveryRaceLost(state, "recovery_backoff", "watch_conflict");
}

/**
 * Ends the campaign and logs why, once: a run that lost the write leaves the
 * line to the run that won it. `exhausted` is logged for a deferred page.
 */
async function endCampaign(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  now: number,
  outcome: string,
  exhausted?: { reason: string; attempts?: number },
): Promise<"expired" | "settled_elsewhere"> {
  if (!(await terminalRecovery(client, key, state, now, outcome)))
    return "settled_elsewhere";
  if (state.phase === "deferred" && exhausted) {
    logDeferredRecoveryExhausted(state, exhausted.reason, exhausted.attempts);
    return "expired";
  }
  logDiagnostic(
    // Running out of time loses the remaining pages. A goal that no longer
    // matches is a deliberate stop.
    exhausted ? "warn" : "info",
    "milestone_notification_campaign_ended",
    {
      workflow: "milestone_notification",
      phase: "recovery_terminal",
      postId: state.job.postId,
      reason: outcome,
      attempts: state.recoveryAttempts ?? 0,
    },
  );
  return "expired";
}

/** Without a readable page the campaign can't go on. */
function logLostCampaign(key: string, raw: string | undefined): void {
  logDiagnostic("warn", "milestone_notification_campaign_ended", {
    workflow: "milestone_notification",
    phase: "recovery_terminal",
    postId: postIdFromPageKey(key),
    reason: raw ? "state_invalid" : "state_missing",
  });
}

/** Returns false when another run changed the page first. */
export async function terminalRecovery(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  now: number,
  outcome: string,
): Promise<boolean> {
  const tx = await client.watch(key);
  if ((await client.get(key)) !== JSON.stringify(state)) {
    await tx.discard();
    logRecoveryRaceLost(state, "recovery_terminal", "state_changed");
    return false;
  }
  await tx.multi();
  await tx.set(
    key,
    JSON.stringify({
      ...state,
      phase: "terminal",
      continuation: "terminal",
      outcome,
      updatedAt: now,
    }),
    { expiration: stateExpiration(state.job) },
  );
  await tx.zRem(milestoneNotificationRecoveryKey, [key]);
  if ((await execWatchedTransaction(tx)).length) return true;
  logRecoveryRaceLost(state, "recovery_terminal", "watch_conflict");
  return false;
}

function logDeferredRecoveryExhausted(
  state: MilestoneNotificationPageState,
  reason: string,
  attempts = milestoneNotificationPageDeferMaxAttempts,
): void {
  logDiagnostic("error", "milestone_notification_page_defer_exhausted", {
    workflow: "milestone_notification",
    phase: "continuation_recovery",
    postId: state.job.postId,
    attempts,
    reason,
  });
}

// Another run changed the page first; it now owns the outcome (#344).
function logRecoveryRaceLost(
  state: MilestoneNotificationPageState,
  phase: string,
  reason: "state_changed" | "watch_conflict",
): void {
  logDiagnostic("info", "milestone_notification_recovery_skipped", {
    workflow: "milestone_notification",
    phase,
    postId: state.job.postId,
    reason,
  });
}
