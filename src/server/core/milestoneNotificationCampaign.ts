import type { scheduler } from "@devvit/web/server";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import type { LinkId } from "../types";
import { isMilestoneNotificationJob } from "./milestoneNotificationState";

export const MILESTONE_NOTIFICATION_DELIVERY_ENABLED = false;

export const milestoneNotificationBatchDelayMs = 1_500;

export const milestoneNotificationJobName = "milestone-notification-job";

// A campaign may deliver for seven days after completion. State is retained for
// another seven days so every accepted send/debit boundary remains inspectable.
export const milestoneNotificationCampaignLifetimeMs = 7 * 86_400_000;

export type SchedulerClient = Pick<typeof scheduler, "runJob">;

export type MilestoneNotificationCampaignData = {
  postId: LinkId;
  completedTime: number;
  subredditName: string;
  goal: number;
  language?: string;
};

export const milestoneNotificationDeadline = (completedTime: number): number =>
  completedTime + milestoneNotificationCampaignLifetimeMs;

export function isMilestoneCampaignEligible(
  job: MilestoneNotificationJob,
  campaign: MilestoneNotificationCampaignData,
  now: number,
): boolean {
  return (
    isMilestoneNotificationJob(job) &&
    now < milestoneNotificationDeadline(job.completedTime) &&
    campaign.postId === job.postId &&
    campaign.completedTime === job.completedTime &&
    campaign.goal > 0 &&
    campaign.subredditName.trim().length > 0
  );
}
