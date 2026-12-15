import { redis, scheduler } from "@devvit/web/server";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { logDiagnostic } from "../../shared/diagnostics";
import { getJobBackoffDelay } from "../jobs/backoff";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  isMilestoneNotificationJob,
  isDeferredMilestonePageKey,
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

export async function recoverMilestoneNotificationContinuations(
  options: MilestoneRecoveryOptions,
): Promise<{
  due: number;
  scheduled: number;
  failed: number;
  expired: number;
}> {
  const summary = { due: 0, scheduled: 0, failed: 0, expired: 0 };
  if (!(options.deliveryEnabled ?? MILESTONE_NOTIFICATION_DELIVERY_ENABLED))
    return summary;
  const client = options.redisClient ?? redis;
  const now = (options.now ?? Date.now)();
  const due = await client.zRange(milestoneNotificationRecoveryKey, 0, now, {
    by: "score",
    limit: { offset: 0, count: milestoneNotificationRecoveryBatchSize },
  });
  summary.due = due.length;
  for (const { member: key } of due) {
    if (options.canStart && !options.canStart()) break;
    let state: MilestoneNotificationPageState | undefined;
    try {
      const raw = await client.get(key);
      state = parseState(raw);
      if (!state?.child || state.continuation !== "pending") {
        await removeStaleRecovery(client, key, raw);
        continue;
      }
      if ((state.nextRecoveryAt ?? 0) > now) continue;
      const outcome = await recoverMilestoneContinuation(
        client,
        key,
        state,
        state.child,
        now,
        options,
      );
      if (outcome) summary[outcome] += 1;
    } catch (error) {
      summary.failed += 1;
      logDiagnostic(
        "warn",
        "milestone_notification_recovery_failed",
        { workflow: "milestone_notification", phase: "continuation_recovery" },
        error,
      );
      try {
        if (state?.child && state.continuation === "pending")
          await retryMilestoneContinuation(client, key, state, now);
      } catch (persistenceError) {
        logDiagnostic(
          "error",
          "milestone_notification_recovery_persistence_failed",
          { workflow: "milestone_notification", phase: "recovery_backoff" },
          persistenceError,
        );
      }
    }
  }
  return summary;
}

async function recoverMilestoneContinuation(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  job: MilestoneNotificationJob,
  now: number,
  options: MilestoneRecoveryOptions,
): Promise<"scheduled" | "expired" | undefined> {
  // The route rejects a job that runs at or after the deadline.
  const runAt = now + milestoneNotificationBatchDelayMs;
  if (
    !isMilestoneNotificationJob(job) ||
    runAt >= milestoneNotificationDeadline(job.completedTime)
  ) {
    if (state.phase === "deferred")
      logDeferredRecoveryExhausted(state, "campaign_deadline");
    await terminalRecovery(client, key, state, now, "expired_or_invalid");
    return "expired";
  }
  if (
    state.phase === "deferred" &&
    Number(await client.get(milestonePageDeferralCounterKey(state.job))) >=
      milestoneNotificationPageDeferMaxAttempts
  ) {
    logDeferredRecoveryExhausted(state, "page_attempt_cap");
    await terminalRecovery(client, key, state, now, "page_attempt_cap");
    return "expired";
  }
  const campaign = await options.getCampaign(job);
  if (!campaign || !isMilestoneCampaignEligible(job, campaign, now)) {
    await terminalRecovery(client, key, state, now, "expired_or_ineligible");
    return "expired";
  }
  if (options.canStart && !options.canStart()) return;
  // A provisional intent can survive a failed counter write or an interrupted
  // request. Charge it before sending it back through the scheduler.
  if (state.phase === "deferred" && !state.deferralCounted) {
    const attempts = await countMilestonePageDeferral(client, job, now);
    if (attempts >= milestoneNotificationPageDeferMaxAttempts) {
      logDeferredRecoveryExhausted(state, "page_attempt_cap", attempts);
      await terminalRecovery(client, key, state, now, "page_attempt_cap");
      return "expired";
    }
    if (options.canStart && !options.canStart()) return;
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
): Promise<void> {
  if (!isDeferredMilestonePageKey(key)) {
    await client.zRem(milestoneNotificationRecoveryKey, [key]);
    return;
  }
  // A new route invocation may have replaced this deferral since the due read.
  const tx = await client.watch(key);
  if ((await client.get(key)) !== raw) {
    await tx.discard();
    return;
  }
  await tx.multi();
  await tx.zRem(milestoneNotificationRecoveryKey, [key]);
  await execWatchedTransaction(tx);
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
    logDeferredRecoveryExhausted(state, "recovery_attempt_cap", attempts);
    await terminalRecovery(client, key, state, now, "recovery_attempt_cap");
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

export async function terminalRecovery(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  now: number,
  outcome: string,
): Promise<void> {
  const tx = await client.watch(key);
  if ((await client.get(key)) !== JSON.stringify(state)) {
    await tx.discard();
    logRecoveryRaceLost(state, "recovery_terminal", "state_changed");
    return;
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
  if (!(await execWatchedTransaction(tx)).length)
    logRecoveryRaceLost(state, "recovery_terminal", "watch_conflict");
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
