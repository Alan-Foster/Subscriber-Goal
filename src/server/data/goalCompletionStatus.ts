import { getUnretiredGoalSuccessor } from "./postRetirementState";
import { type RedditClient, type RedisClient, isLinkId } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import { saveMilestoneCampaignStart } from "../core/milestoneCampaignStart";
import { maybeScheduleMilestoneNotification } from "../core/milestoneNotifications";
import {
  logCompletionLeaseWait,
  logGoalCompleted,
} from "./completionDiagnostics";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
  type CommunityGoalMutationLease,
} from "../core/communityGoalMutation";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { boundedLockTtlMs, perPostLockTtlMs } from "../utils/lockTtl";
import {
  type AutomaticSuccessorSuppressionReason,
  getSubGoalData,
  setSubGoalData,
} from "./subGoalStorage";
import { scheduleAutoCreateNextGoal } from "./autoCreateNextGoalSchedule";

export const completionTransitionLockKeyPrefix =
  "subscriber_goal_completion_transition_lock_v1";

export const completionTransitionLockTtlMs = boundedLockTtlMs(
  "completion_transition",
  perPostLockTtlMs,
);

type CheckCompletionStatusBaseOptions = {
  now?: () => number;
  wait?: (delayMs: number) => Promise<void>;
  scheduleMilestoneNotification?: typeof maybeScheduleMilestoneNotification;
  mutationLease?: CommunityGoalMutationLease;
};

type CheckCompletionStatusOptions = CheckCompletionStatusBaseOptions &
  (
    | {
        scheduleAutomaticSuccessor?: true;
        automaticSuccessorSuppression?: never;
      }
    | {
        scheduleAutomaticSuccessor: false;
        automaticSuccessorSuppression: AutomaticSuccessorSuppressionReason;
      }
  );

export async function checkCompletionStatus(
  reddit: RedditClient,
  redis: RedisClient,
  postId: string,
  options: CheckCompletionStatusOptions = {},
): Promise<number> {
  try {
    return await withCommunityGoalMutationLease(
      redis,
      (mutationLease) =>
        checkCompletionStatusUnderLease(reddit, redis, postId, {
          ...options,
          mutationLease,
        }),
      options.mutationLease,
      undefined,
      "completion_check",
    );
  } catch (error) {
    if (!(error instanceof CommunityGoalMutationInProgressError)) throw error;
    const wait =
      options.wait ??
      ((delayMs: number) =>
        new Promise<void>((resolve) =>
          globalThis.setTimeout(resolve, delayMs),
        ));
    let waitedMs = 0;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const latest = await getSubGoalData(redis, postId);
      if (latest.completedTime) {
        logCompletionLeaseWait(postId, waitedMs, "completed_by_other");
        return latest.completedTime;
      }
      await wait(25 * (attempt + 1));
      waitedMs += 25 * (attempt + 1);
    }
    logCompletionLeaseWait(postId, waitedMs, "gave_up");
    throw error;
  }
}

async function checkCompletionStatusUnderLease(
  reddit: RedditClient,
  redis: RedisClient,
  postId: string,
  options: CheckCompletionStatusOptions & {
    mutationLease: CommunityGoalMutationLease;
  },
): Promise<number> {
  const subGoalData = await getSubGoalData(redis, postId);
  if (subGoalData.completedTime) {
    return subGoalData.completedTime;
  }

  const currentSubscribers = (await reddit.getCurrentSubreddit())
    .numberOfSubscribers;
  if (currentSubscribers < subGoalData.goal) {
    return 0;
  }

  const now = options.now ?? Date.now;
  const wait =
    options.wait ??
    ((delayMs: number) =>
      new Promise<void>((resolve) => globalThis.setTimeout(resolve, delayMs)));
  const lockKey = `${completionTransitionLockKeyPrefix}:${postId}`;
  let lockToken: string | undefined;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    lockToken = await acquireRedisLock(
      redis,
      lockKey,
      completionTransitionLockTtlMs,
      { nowMs: now() },
    );
    if (lockToken) break;

    const completedByAnotherRequest = await getSubGoalData(redis, postId);
    if (completedByAnotherRequest.completedTime) {
      return completedByAnotherRequest.completedTime;
    }
    await wait(25 * (attempt + 1));
  }

  if (!lockToken) {
    const latest = await getSubGoalData(redis, postId);
    logDiagnostic("warn", "completion_transition_lock_unavailable", {
      workflow: "sub_goal_completion",
      phase: "lock",
      postId,
    });
    return latest.completedTime;
  }

  try {
    const lockedSubGoalData = await getSubGoalData(redis, postId);
    if (lockedSubGoalData.completedTime) {
      return lockedSubGoalData.completedTime;
    }
    // Callers check the goal before asking, but it is re-read here. An
    // unusable goal reads as 0, which every count would reach: never complete
    // on it (no fake completion, R-S9-12).
    if (!(lockedSubGoalData.goal > 0)) {
      logDiagnostic("warn", "goal_completion_skipped", {
        workflow: "sub_goal_completion",
        phase: "goal_check",
        postId,
        reason: "goal_unusable",
      });
      return 0;
    }

    lockedSubGoalData.completedTime = now();
    lockedSubGoalData.automaticSuccessorSuppression =
      options.scheduleAutomaticSuccessor === false
        ? options.automaticSuccessorSuppression
        : null;
    const clearCampaignStart = isLinkId(postId)
      ? await saveMilestoneCampaignStart(
          redis,
          postId,
          lockedSubGoalData.completedTime,
        )
      : undefined;
    await setSubGoalData(redis, postId, lockedSubGoalData);
    logGoalCompleted(
      postId,
      lockedSubGoalData.goal,
      lockedSubGoalData.completedTime,
    );
    if (isLinkId(postId)) {
      try {
        await (
          options.scheduleMilestoneNotification ??
          maybeScheduleMilestoneNotification
        )({
          postId,
          completedTime: lockedSubGoalData.completedTime,
        });
        await clearCampaignStart?.();
      } catch (error) {
        logDiagnostic(
          "warn",
          "milestone_notification_schedule_failed",
          {
            workflow: "milestone_notification",
            phase: "schedule",
            postId,
          },
          error,
        );
      }
    } else {
      logDiagnostic("info", "milestone_notification_suppressed", {
        workflow: "milestone_notification",
        phase: "schedule",
        postId,
        reason: "invalid_post_id",
      });
    }
    if (
      lockedSubGoalData.goal > 0 &&
      options.scheduleAutomaticSuccessor !== false
    ) {
      try {
        const supersedingSuccessor = await getUnretiredGoalSuccessor(
          redis,
          postId,
        );
        if (!supersedingSuccessor) {
          await scheduleAutoCreateNextGoal(
            redis,
            postId,
            lockedSubGoalData.completedTime,
          );
        }
      } catch (error) {
        logDiagnostic(
          "warn",
          "auto_create_next_goal_schedule_failed",
          {
            workflow: "auto_create_next_goal",
            phase: "schedule",
            postId,
          },
          error,
        );
      }
    }
    return lockedSubGoalData.completedTime;
  } finally {
    await releaseRedisLock(redis, lockKey, lockToken);
  }
}
