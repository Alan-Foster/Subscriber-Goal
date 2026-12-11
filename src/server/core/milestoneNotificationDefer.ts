import type { scheduler } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { getJobRetry } from "../jobs/backoff";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  milestoneNotificationDeadline,
  milestoneNotificationJobName,
} from "./milestoneNotificationCampaign";
import {
  milestoneRecoveryBackoff,
  rescheduleRecovery,
  terminalRecovery,
} from "./milestoneNotificationRecovery";
import {
  deferredMilestonePageKey,
  markContinuationScheduled,
  milestoneNotificationPageDeferMaxAttempts,
  milestoneNotificationStateRetentionMs,
  milestonePageDeferralCounterKey,
  saveDeferredMilestonePage,
  type MilestoneNotificationPageState,
  type StateRedis,
} from "./milestoneNotificationState";

export {
  milestoneNotificationPageDeferKeyPrefix,
  milestoneNotificationPageDeferMaxAttempts,
} from "./milestoneNotificationState";

export type MilestonePageDeferral =
  | { status: "deferred"; attempts: number; nextRunAt: number }
  | { status: "exhausted"; attempts: number }
  | { status: "failed" };

/**
 * Saves the page before counting or scheduling the deferral so the updater
 * can recover it if either step fails or the request stops in between.
 */
export async function deferMilestoneNotificationPage(
  job: MilestoneNotificationJob,
  reason: string,
  {
    redis,
    schedulerClient,
    now,
  }: {
    redis: StateRedis;
    schedulerClient: Pick<typeof scheduler, "runJob">;
    now: number;
  },
): Promise<MilestonePageDeferral> {
  const context = {
    workflow: "milestone_notification",
    phase: "page_deferral",
    postId: job.postId,
    reason,
    record: "R-W7-11",
  };
  const deadline = milestoneNotificationDeadline(job.completedTime);
  const key = deferredMilestonePageKey(job);
  const fallbackAt = now + milestoneRecoveryBackoff.baseMs;
  const state: MilestoneNotificationPageState = {
    version: 2,
    phase: "deferred",
    job,
    child: job,
    owner: crypto.randomUUID(),
    continuation: "pending",
    updatedAt: now,
    nextRecoveryAt: fallbackAt,
  };
  try {
    if (fallbackAt < deadline)
      await saveDeferredMilestonePage(redis, key, state);

    const attempts = await countDeferral(redis, job, now);
    const retry = getJobRetry(
      {
        ...milestoneRecoveryBackoff,
        maxAttempts: milestoneNotificationPageDeferMaxAttempts,
      },
      attempts,
    );
    if (retry.exhausted || now + retry.delayMs >= deadline) {
      logDiagnostic("error", "milestone_notification_page_defer_exhausted", {
        ...context,
        attempts,
      });
      if (fallbackAt < deadline)
        await settleDeferredPage(redis, key, state, now, "exhausted");
      return { status: "exhausted", attempts };
    }
    const nextRunAt = now + retry.delayMs;
    if (nextRunAt !== fallbackAt)
      await rescheduleRecovery(redis, key, state, 0, nextRunAt, now);
    await schedulerClient.runJob({
      name: milestoneNotificationJobName,
      data: job,
      runAt: new Date(nextRunAt),
    });
    await settleDeferredPage(redis, key, state, now, "deferred");
    logDiagnostic("warn", "milestone_notification_page_deferred", {
      ...context,
      attempts,
      nextRunAt,
    });
    return { status: "deferred", attempts, nextRunAt };
  } catch (error) {
    logDiagnostic(
      "error",
      "milestone_notification_page_defer_failed",
      context,
      error,
    );
    return { status: "failed" };
  }
}

async function settleDeferredPage(
  redis: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
  now: number,
  status: "deferred" | "exhausted",
): Promise<void> {
  try {
    if (status === "exhausted") {
      await terminalRecovery(redis, key, state, now, "page_deferral_exhausted");
    } else {
      await markContinuationScheduled(redis, key, now, state.owner);
    }
  } catch (error) {
    logDiagnostic(
      "error",
      "milestone_notification_page_defer_cleanup_failed",
      {
        workflow: "milestone_notification",
        phase: "page_deferral",
        postId: state.job.postId,
        outcome: status,
      },
      error,
    );
  }
}

// The count and its expiry are written together, so the key never outlives
// the page state it belongs to (#344).
async function countDeferral(
  redis: Pick<StateRedis, "watch">,
  job: MilestoneNotificationJob,
  now: number,
): Promise<number> {
  const key = milestonePageDeferralCounterKey(job);
  const ttlSeconds = Math.max(
    1,
    Math.ceil(
      (job.completedTime + milestoneNotificationStateRetentionMs - now) / 1000,
    ),
  );
  const tx = await redis.watch();
  await tx.multi();
  await tx.incrBy(key, 1);
  await tx.expire(key, ttlSeconds);
  const results: unknown[] = await execWatchedTransaction(tx);
  const attempts = Number(results[0]);
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    throw new Error("Milestone deferral count was not written.");
  return attempts;
}
