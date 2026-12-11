import { reddit, redis } from "@devvit/web/server";
import {
  autoCreateNextGoalSuccessorsKey,
  cancelAutoCreateNextGoal,
  checkCompletionStatus,
  clearAutomaticSuccessorSuppression,
  getSubGoalData,
  repairAutoCreateNextGoal,
} from "../data/subGoalData";
import {
  cancelUpdates,
  getQueuedUpdatesPage,
  queueUpdate,
  untrackPost,
} from "../data/updaterData";
import { isLinkId, type LinkId } from "../types";
import { applyTextFallback } from "../utils/textFallback";
import { type ServerAppSettings } from "../settings";
import { onboardingSubscriberGoalStateKey } from "../core/onboardingSubscriberGoal";
import { applyGoalPostFrameStyle } from "../core/post";
import {
  describePostRemovalEvidence,
  getPostAvailability,
  getPostUpdateRecheckKey,
  temporarilyRemovedPostRecheckDelayMs,
} from "../utils/postStatus";
import { removeSubscriberGoalPost } from "../data/subscriberGoalPostRegistry";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  classifyPostLookupError,
  retireSubscriberGoalPost,
} from "../core/postRetirement";
import {
  confirmPostDeleted,
  isPostAbsenceCandidate,
} from "../core/postDeletionConfirmation";
import {
  clearPostOperationalState,
  getPostOperationalState,
  savePostOperationalState,
} from "../data/postOperationalState";
import { scheduleHighlightRepair } from "../data/highlightRepair";
import {
  isUsableSubscriberGoal,
  recoverEmergencySubscriberGoal,
} from "../utils/emergencyGoalRecovery";
import { ctaOnlyPostKind, subscribeOnlyPostKind } from "../../shared/postKind";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "../core/communityGoalMutation";
import { queueConfirmedSourceDeletionCleanup } from "../core/sourcePostDeletion";
import {
  clearPostEditFailure,
  recordPostEditFailure,
} from "./postUpdateFailures";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";

export type CurrentSubreddit = Awaited<
  ReturnType<typeof reddit.getCurrentSubreddit>
>;

type CompletedUpdateCleanupPreparation =
  | "auto_disabled"
  | "intentionally_suppressed"
  | "onboarding_takeover"
  | "successor_mapped"
  | "scheduled"
  | "queued"
  | "retrying"
  | "exhausted";

async function prepareCompletedUpdateCleanup(
  postId: string,
): Promise<CompletedUpdateCleanupPreparation> {
  return withCommunityGoalMutationLease(
    redis,
    async () => {
      // Re-read under the same lease used by completion, onboarding, manual goal
      // creation, and the AutoGoal worker. This makes the decision current and
      // prevents a repair from overwriting a newer retry or supersession decision.
      const latest = await getSubGoalData(redis, postId);
      if (!latest.completedTime) {
        throw new Error("Completed goal lost its persisted completion time.");
      }
      if (latest.automaticSuccessorSuppression) {
        await clearAutomaticSuccessorSuppression(redis, postId);
      }

      const [successor, onboardingIntent, replacementSourcePostId, status] =
        await Promise.all([
          redis.hGet(autoCreateNextGoalSuccessorsKey, postId),
          redis.hGet(onboardingSubscriberGoalStateKey, "intent"),
          redis.hGet(
            onboardingSubscriberGoalStateKey,
            "replacementSourcePostId",
          ),
          redis.hGet(onboardingSubscriberGoalStateKey, "status"),
        ]);
      if (successor) return "successor_mapped";
      if (
        onboardingIntent === "orphaned_completed_goal" &&
        replacementSourcePostId === postId &&
        status !== "complete"
      ) {
        return "onboarding_takeover";
      }

      const repaired = await repairAutoCreateNextGoal(
        redis,
        postId,
        latest.completedTime,
      );
      return repaired.status;
    },
    undefined,
    undefined,
    "completed_update_cleanup",
  );
}

async function cleanupCompletedUpdate(postId: string): Promise<boolean> {
  try {
    await prepareCompletedUpdateCleanup(postId);
  } catch (error) {
    // #348: a busy community lease is normal contention. The completed post
    // stays queued and the next run retries the cleanup.
    if (error instanceof CommunityGoalMutationInProgressError) {
      logDiagnostic("info", "scheduler_post_update_deferred", {
        workflow: "post_update",
        phase: "auto_successor_repair",
        postId,
        reason: "lock_busy",
      });
      return false;
    }
    logDiagnostic(
      "error",
      "scheduler_post_update_failed",
      {
        workflow: "post_update",
        phase: "auto_successor_repair",
        postId,
      },
      error,
    );
    return false;
  }

  try {
    await cancelUpdates(redis, postId);
    return true;
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_post_update_failed",
      {
        workflow: "post_update",
        phase: "completed_update_cleanup",
        postId,
      },
      error,
    );
    return false;
  }
}

async function cleanupInactivePost(
  postId: string,
  reason: string,
): Promise<void> {
  await cancelUpdates(redis, postId);
  await untrackPost(redis, postId);
  await cancelAutoCreateNextGoal(redis, postId);
  await removeSubscriberGoalPost(redis, postId);
  console.info(
    `[updater] cleaned up inactive post: postId=${postId} reason=${reason}`,
  );
}

// Posts read per page. Each read is one bounded zRange (#398).
export const queuedUpdatePageSize = 50;

export async function updateQueuedPosts(
  appSettings: ServerAppSettings,
  initialSubreddit: CurrentSubreddit | null,
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<void> {
  let subreddit = initialSubreddit;
  // #398: read the queue a page at a time instead of all of it. Only posts
  // queued before this run are read; an updated post is re-queued with a
  // later score, so it leaves the range and isn't read again.
  const queuedBeforeMs = Date.now();
  let page = await getQueuedUpdatesPage(
    redis,
    queuedBeforeMs,
    0,
    queuedUpdatePageSize,
  );
  if (!page.length) {
    return;
  }
  if (!subreddit) {
    try {
      subreddit = await reddit.getCurrentSubreddit();
    } catch (error) {
      logDiagnostic(
        "error",
        "scheduler_task_failed",
        { workflow: "subreddit_lookup" },
        error,
      );
      fail("subreddit_lookup");
      return;
    }
  }
  console.log(`Updating queued posts (first page: ${page.length})`);

  // #348 (R-S7-07): stop at the run's deadline. The queue is ordered by last
  // update, and each updated post is re-queued with the current time, so the
  // posts left over run first next minute.
  // A post that isn't updated (paused, skipped, failed) keeps its place, so
  // the next read returns it again; `seen` skips it. Seen posts at the start
  // of a page move the offset past them, so paused posts at the front of the
  // queue aren't read again for every post behind them.
  const seen = new Set<string>();
  let offset = 0;
  let attempted = 0;
  while (page.length > 0) {
    let leadingSeen = 0;
    while (leadingSeen < page.length && seen.has(page[leadingSeen]!))
      leadingSeen += 1;
    offset += leadingSeen;
    const fresh = page.slice(leadingSeen).filter((postId) => !seen.has(postId));
    for (const [index, postId] of fresh.entries()) {
      if (Date.now() >= deadlineMs) {
        logDiagnostic("info", "scheduler_post_updates_deferred", {
          workflow: "post_update",
          reason: "budget_exhausted",
          attempted,
          // Posts already read but not reached; the rest of the queue is unread.
          deferred: fresh.length - index,
        });
        return;
      }
      seen.add(postId);
      attempted += 1;
      await updateQueuedPost(postId, subreddit, appSettings, fail);
    }
    if (Date.now() >= deadlineMs) {
      logDiagnostic("info", "scheduler_post_updates_deferred", {
        workflow: "post_update",
        reason: "budget_exhausted",
        attempted,
      });
      return;
    }
    page = await getQueuedUpdatesPage(
      redis,
      queuedBeforeMs,
      offset,
      queuedUpdatePageSize,
    );
  }
}

async function loadQueuedPost(
  postId: string,
  subreddit: CurrentSubreddit,
  appSettings: ServerAppSettings,
) {
  const recheckKey = getPostUpdateRecheckKey(postId);
  const recheckAt = Number(await redis.get(recheckKey));
  if (recheckAt > Date.now()) {
    logDiagnostic("info", "scheduler_post_update_skipped", {
      workflow: "post_update",
      postId,
      reason: "recheck_not_due",
      recheckAt,
    });
    return;
  }
  const subGoalData = await getSubGoalData(redis, postId);
  if (
    !isUsableSubscriberGoal(subGoalData.goal) &&
    (subGoalData.postKind === subscribeOnlyPostKind ||
      subGoalData.postKind === ctaOnlyPostKind)
  ) {
    return;
  }

  if (!isLinkId(postId)) {
    logDiagnostic("error", "scheduler_post_update_failed", {
      workflow: "post_update",
      phase: "invalid_post_id",
      postId,
    });
    await cleanupInactivePost(postId, "invalid_post_id");
    return;
  }
  const post = await reddit.getPostById(postId);
  const availability = getPostAvailability(post);
  if (availability.status === "temporarily_removed") {
    const nextCheckAt = Date.now() + temporarilyRemovedPostRecheckDelayMs;
    await redis.set(recheckKey, String(nextCheckAt), {
      expiration: new Date(nextCheckAt),
    });
    logDiagnostic("info", "subscriber_goal_update_paused", {
      workflow: "post_update",
      phase: "post_availability",
      postId,
      category: availability.category ?? "unknown",
    });
    return;
  }
  if (recheckAt) await redis.del(recheckKey);
  if (availability.status === "terminal") {
    const removedByCategory = availability.category;
    if (removedByCategory === "deleted") {
      await queueConfirmedSourceDeletionCleanup(reddit, redis, appSettings, {
        postId,
        subredditId: subreddit.id,
        subredditName: subreddit.name,
      });
    }
    await retireSubscriberGoalPost(
      redis,
      postId,
      `removedByCategory:${removedByCategory}`,
    );
    console.info(
      `[updater] cleaned up inactive post: postId=${postId} reason=removedByCategory:${removedByCategory}`,
    );
    return;
  }

  return { post, subGoalData };
}

async function updateQueuedPost(
  postId: string,
  subreddit: CurrentSubreddit,
  appSettings: ServerAppSettings,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<void> {
  // Detection only (R-W6-01): remembers the post as read, so a later failure
  // can report what Reddit said about its removal state.
  let observedPost: QueuedPost | undefined;
  let editingPost = false;
  try {
    const queued = await loadQueuedPost(postId, subreddit, appSettings);
    if (!queued) return;
    const { post, subGoalData } = queued;
    observedPost = post;
    let effectiveGoal = subGoalData.goal;
    let effectiveSubscribers = subreddit.numberOfSubscribers;
    if (!isUsableSubscriberGoal(effectiveGoal)) {
      const recovery = await recoverEmergencySubscriberGoal({
        redis,
        postId,
        workflow: "post_update",
        currentSubscribers: effectiveSubscribers,
        completed: subGoalData.completedTime > 0,
      });
      effectiveGoal = recovery.goal;
      effectiveSubscribers = recovery.subscribers;
    }

    if (effectiveSubscribers >= effectiveGoal && !subGoalData.completedTime) {
      subGoalData.completedTime = await checkCompletionStatus(
        reddit,
        redis,
        postId,
      );
    }

    const completedTime = subGoalData.completedTime
      ? new Date(subGoalData.completedTime)
      : null;
    if (
      !(await recordQueuedPostOperationalState(
        postId,
        post,
        Boolean(completedTime),
      ))
    )
      return;
    editingPost = true;
    await applyTextFallback(post, {
      goal: effectiveGoal,
      subscribers: effectiveSubscribers,
      subredditName: subGoalData.subredditDisplayName ?? subreddit.name,
      completedTime,
      language: subGoalData.language,
    });
    editingPost = false;
    await clearPostEditFailure(redis, postId);
    await applyGoalPostFrameStyle(post, subGoalData.postHeight);

    if (subGoalData.completedTime) {
      await cleanupCompletedUpdate(postId);
      return;
    }

    await queueUpdate(redis, postId, new Date());
  } catch (e) {
    if (isLinkId(postId) && isPostAbsenceCandidate(e, postId)) {
      try {
        await handleQueuedPostAbsence(
          postId,
          subreddit,
          appSettings,
          e,
          observedPost,
        );
      } catch (absenceError) {
        logDiagnostic(
          "error",
          "scheduler_post_update_failed",
          { workflow: "post_update", phase: "post_unavailable", postId },
          absenceError,
        );
        fail(`post:${postId}`);
      }
      return;
    }
    const streak = editingPost
      ? await recordPostEditFailure(redis, postId)
      : undefined;
    logDiagnostic(
      "error",
      "scheduler_post_update_failed",
      {
        workflow: "post_update",
        postId,
        ...streak,
        ...(observedPost
          ? {
              ...describePostRemovalEvidence(observedPost),
              record: "R-W6-01",
            }
          : {}),
      },
      e,
    );
    fail(`post:${postId}`);
  }
}

/**
 * D13 (R-W6-01, R-S9-19): a lookup or edit failure that names this post is a
 * candidate, never proof. Retire only when a fresh read shows author deletion;
 * otherwise pause with the capped recheck and keep every goal record.
 */
async function handleQueuedPostAbsence(
  postId: LinkId,
  subreddit: CurrentSubreddit,
  appSettings: ServerAppSettings,
  error: unknown,
  observedPost: QueuedPost | undefined,
): Promise<void> {
  const lookupOutcome = classifyPostLookupError(error, postId).status;
  const confirmation = await confirmPostDeleted(reddit, postId);
  if (confirmation.confirmed) {
    if (confirmation.category === "deleted") {
      await queueConfirmedSourceDeletionCleanup(reddit, redis, appSettings, {
        postId,
        subredditId: subreddit.id,
        subredditName: subreddit.name,
      });
    }
    await retireSubscriberGoalPost(
      redis,
      postId,
      `removedByCategory:${confirmation.category}`,
    );
    console.info(
      `[updater] cleaned up inactive post: postId=${postId} reason=removedByCategory:${confirmation.category}`,
    );
    return;
  }
  const streak = await recordPostEditFailure(redis, postId);
  logDiagnostic(
    "warn",
    "subscriber_goal_update_paused",
    {
      workflow: "post_update",
      phase: "post_unavailable",
      postId,
      lookupOutcome,
      reason: confirmation.reason,
      ...streak,
      ...(observedPost ? describePostRemovalEvidence(observedPost) : {}),
      record: "R-W6-01",
    },
    error,
  );
}

type QueuedPost = Awaited<ReturnType<typeof reddit.getPostById>>;

async function recordQueuedPostOperationalState(
  postId: string,
  post: Awaited<ReturnType<typeof reddit.getPostById>>,
  completed: boolean,
): Promise<boolean> {
  const archived = post.archived === true;
  const locked = post.locked === true;
  const previousOperationalState = await getPostOperationalState(redis, postId);
  if (archived) {
    await savePostOperationalState(redis, {
      postId,
      archived: true,
      locked,
      highlightBlocked: previousOperationalState?.highlightBlocked ?? false,
      updatedAt: Date.now(),
    });
    logDiagnostic("info", "subscriber_goal_post_archived", {
      workflow: "post_update",
      phase: "render_skipped",
      postId,
      locked,
    });
    if (completed) {
      await cleanupCompletedUpdate(postId);
    }
    return false;
  }
  if (previousOperationalState?.archived) {
    await clearPostOperationalState(redis, postId);
    await scheduleHighlightRepair(redis, {
      delayMs: 0,
      force: true,
      reason: "post_unarchived",
      targetPostId: postId,
    });
  } else if (locked) {
    await savePostOperationalState(redis, {
      postId,
      archived: false,
      locked: true,
      highlightBlocked: false,
      updatedAt: Date.now(),
    });
    logDiagnostic("info", "subscriber_goal_post_locked", {
      workflow: "post_update",
      phase: "render_continues",
      postId,
    });
  } else {
    await clearPostOperationalState(redis, postId);
  }
  return true;
}
