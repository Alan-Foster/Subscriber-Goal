import { logDiagnostic } from "../../shared/diagnostics";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import type { LinkId } from "../types";
import { MILESTONE_NOTIFICATION_DELIVERY_ENABLED } from "./milestoneNotificationCampaign";
import {
  deferredMilestonePageKey,
  markContinuationScheduled,
  saveDeferredMilestonePage,
  type StateRedis,
} from "./milestoneNotificationState";

// A request ends within 30 seconds, so recovery can't look for the completion
// before it is saved.
export const milestoneCampaignStartDelayMs = 60_000;

export const milestoneFirstPageJob = (
  postId: LinkId,
  completedTime: number,
): MilestoneNotificationJob => ({
  campaign: "milestone-completed",
  postId,
  completedTime,
  cursor: "",
  attemptedRecipients: 0,
});

/**
 * R-W7-08: stores the first page before the completion is saved, so recovery
 * can schedule it when the direct call fails or the request stops. A start
 * whose completion was never saved is ended by recovery without sending.
 *
 * Returns the function that clears the start once its job is accepted, or
 * undefined while delivery is off. Never throws: a campaign must not hold up
 * the completion.
 */
export async function saveMilestoneCampaignStart(
  redis: StateRedis,
  postId: LinkId,
  completedTime: number,
): Promise<(() => Promise<void>) | undefined> {
  if (!MILESTONE_NOTIFICATION_DELIVERY_ENABLED) return undefined;
  const job = milestoneFirstPageJob(postId, completedTime);
  const key = deferredMilestonePageKey(job);
  const owner = crypto.randomUUID();
  const logFailure = (event: string, error: unknown) =>
    logDiagnostic(
      "warn",
      event,
      { workflow: "milestone_notification", phase: "campaign_start", postId },
      error,
    );
  try {
    await saveDeferredMilestonePage(redis, key, {
      version: 2,
      phase: "deferred",
      job,
      child: job,
      owner,
      continuation: "pending",
      // Nothing to charge to the page: a start that can't be scheduled counts
      // its own recovery attempts, so the page keeps its deferral allowance.
      deferralCounted: true,
      updatedAt: completedTime,
      nextRecoveryAt: completedTime + milestoneCampaignStartDelayMs,
    });
  } catch (error) {
    // diagnostic-allow-silent: logFailure logs it. The write may still have
    // gone through, so the caller clears the start either way.
    logFailure("milestone_notification_start_not_saved", error);
  }
  return async () => {
    try {
      await markContinuationScheduled(redis, key, Date.now(), owner);
    } catch (error) {
      // diagnostic-allow-silent: logFailure logs it. Recovery may schedule the
      // page again; its claim still allows one send.
      logFailure("milestone_notification_start_not_cleared", error);
    }
  };
}
