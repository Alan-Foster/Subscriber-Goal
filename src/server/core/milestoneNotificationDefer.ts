import type { scheduler } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { getJobRetry } from "../jobs/backoff";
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
  countMilestonePageDeferral,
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
    const saved =
      fallbackAt < deadline &&
      (await persistDeferral(
        () => saveDeferredMilestonePage(redis, key, state),
        job,
        "save",
      ));

    const attempts = await countMilestonePageDeferral(redis, job, now);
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
      if (saved) await settleDeferredPage(redis, key, state, now, "exhausted");
      return { status: "exhausted", attempts };
    }
    const nextRunAt = now + retry.delayMs;
    if (saved)
      await persistDeferral(
        () => rescheduleRecovery(redis, key, state, 0, nextRunAt, now, true),
        job,
        "record_attempt",
      );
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

// Keep the counted direct retry available if its recovery record cannot be written.
async function persistDeferral(
  write: () => Promise<void>,
  job: MilestoneNotificationJob,
  operation: "save" | "record_attempt",
): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    logDiagnostic(
      "error",
      "milestone_notification_page_defer_persistence_failed",
      {
        workflow: "milestone_notification",
        phase: "page_deferral",
        postId: job.postId,
        operation,
      },
      error,
    );
    return false;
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
