import type { scheduler } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { getJobRetry } from "../jobs/backoff";
import type { RedisClient } from "../types";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  milestoneNotificationDeadline,
  milestoneNotificationJobName,
  milestoneNotificationPageKey,
  milestoneNotificationStateRetentionMs,
  milestoneRecoveryBackoff,
} from "./milestoneNotifications";

// Per-page deferral counter. Expires with the page state it belongs to.
export const milestoneNotificationPageDeferKeyPrefix =
  "milestone_notification_page_defer_v1";
export const milestoneNotificationPageDeferMaxAttempts = 12;

export type MilestonePageDeferral =
  | { status: "deferred"; attempts: number; nextRunAt: number }
  | { status: "exhausted"; attempts: number }
  | { status: "failed" };

/**
 * Runs the same page again later when its goal or campaign couldn't be read.
 * A scheduled page has left the recovery index, so rejecting it would end the
 * campaign on an unknown answer (03B, R-W7-11). Capped by attempts and by the
 * campaign deadline; the exhausted state is logged.
 */
export async function deferMilestoneNotificationPage(
  job: MilestoneNotificationJob,
  reason: string,
  {
    redis,
    schedulerClient,
    now,
  }: {
    redis: Pick<RedisClient, "watch">;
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
  try {
    const key = `${milestoneNotificationPageDeferKeyPrefix}:${milestoneNotificationPageKey(job)}`;
    const attempts = await countDeferral(redis, key, job, now);
    const deadline = milestoneNotificationDeadline(job.completedTime);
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
      return { status: "exhausted", attempts };
    }
    const nextRunAt = now + retry.delayMs;
    await schedulerClient.runJob({
      name: milestoneNotificationJobName,
      data: job,
      runAt: new Date(nextRunAt),
    });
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

// The count and its expiry are written together, so the key never outlives
// the page state it belongs to (#344).
async function countDeferral(
  redis: Pick<RedisClient, "watch">,
  key: string,
  job: MilestoneNotificationJob,
  now: number,
): Promise<number> {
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
