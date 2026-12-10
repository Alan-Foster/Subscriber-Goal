import { redis, scheduler } from "@devvit/web/server";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { logDiagnostic } from "../../shared/diagnostics";
import { getJobBackoffDelay } from "../jobs/backoff";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  isMilestoneNotificationJob,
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
    try {
      const outcome = await recoverMilestoneContinuation(
        client,
        key,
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
      await retryMilestoneContinuation(client, key, now);
    }
  }
  return summary;
}

async function recoverMilestoneContinuation(
  client: StateRedis,
  key: string,
  now: number,
  options: MilestoneRecoveryOptions,
): Promise<"scheduled" | "expired" | undefined> {
  const state = parseState(await client.get(key));
  if (!state?.child || state.continuation !== "pending") {
    await client.zRem(milestoneNotificationRecoveryKey, [key]);
    return;
  }
  if (
    !isMilestoneNotificationJob(state.child) ||
    now >= milestoneNotificationDeadline(state.child.completedTime)
  ) {
    await terminalRecovery(client, key, state, now, "expired_or_invalid");
    return "expired";
  }
  const campaign = await options.getCampaign(state.child);
  if (!campaign || !isMilestoneCampaignEligible(state.child, campaign, now)) {
    await terminalRecovery(client, key, state, now, "expired_or_ineligible");
    return "expired";
  }
  if (options.canStart && !options.canStart()) return;
  await (options.schedulerClient ?? scheduler).runJob({
    name: milestoneNotificationJobName,
    data: state.child,
    runAt: new Date(now + milestoneNotificationBatchDelayMs),
  });
  await markContinuationScheduled(client, key, now);
  return "scheduled";
}

// The existing retry series doubles from two seconds to 2^10 seconds.
export const milestoneRecoveryBackoff = { baseMs: 2_000, maxMs: 1_024_000 };

async function retryMilestoneContinuation(
  client: StateRedis,
  key: string,
  now: number,
): Promise<void> {
  const state = parseState(await client.get(key));
  if (state?.child && state.continuation === "pending") {
    const attempts = (state.recoveryAttempts ?? 0) + 1;
    const next = Math.min(
      milestoneNotificationDeadline(state.job.completedTime),
      now + getJobBackoffDelay(milestoneRecoveryBackoff, attempts),
    );
    logDiagnostic("warn", "milestone_notification_recovery_deferred", {
      workflow: "milestone_notification",
      phase: "recovery_backoff",
      postId: state.child.postId,
      attempts,
      nextRunAt: next,
      exhausted: next >= milestoneNotificationDeadline(state.job.completedTime),
    });
    try {
      await rescheduleRecovery(client, key, state, attempts, next, now);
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

async function rescheduleRecovery(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  attempts: number,
  next: number,
  now: number,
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
      nextRecoveryAt: next,
      updatedAt: now,
    }),
    { expiration: stateExpiration(state.job) },
  );
  await tx.zAdd(milestoneNotificationRecoveryKey, { member: key, score: next });
  if (!(await execWatchedTransaction(tx)).length)
    logRecoveryRaceLost(state, "recovery_backoff", "watch_conflict");
}

async function terminalRecovery(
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
