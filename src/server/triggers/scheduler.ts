import { context, reddit, redis, scheduler } from "@devvit/web/server";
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
  getQueuedUpdates,
  queueUpdate,
  untrackPost,
} from "../data/updaterData";
import { isLinkId, type LinkId } from "../types";
import { applyTextFallback } from "../utils/textFallback";
import { getAppSettings, type ServerAppSettings } from "../settings";
import { isCrosspostAuthorityInstall } from "../crosspost/bookkeeping";
import { processCrosspostDispatchQueue } from "../crosspost/dispatch";
import { countPendingCrossposts } from "../data/crosspostData";
import { processPostKindMigrationBatch } from "../data/postKindMigration";
import { processLegacyAfterSubscribeActionMigrationBatch } from "../data/legacyAfterSubscribeActionMigration";
import { dispatchAutomaticGoalRetryJob } from "../jobs/automaticGoalRetry";
import { onboardingSubscriberGoalStateKey } from "../core/onboardingSubscriberGoal";
import { dispatchOnboardingJob } from "../jobs/onboarding";
import { applyGoalPostFrameStyle } from "../core/post";
import {
  describePostRemovalEvidence,
  getPostAvailability,
  getPostUpdateRecheckKey,
  temporarilyRemovedPostRecheckDelayMs,
} from "../utils/postStatus";
import { removeSubscriberGoalPost } from "../data/subscriberGoalPostRegistry";
import { observeDailySubscriberCount } from "../data/subscriberDailyStats";
import { ensureCommunityPostActivityBackfill } from "../data/ctaActivity";
import { logDiagnostic } from "../../shared/diagnostics";
import { resolveAppAccountHealthGate } from "../jobs/appAccountHealth";
import { dispatchScheduledJobs } from "../jobs/scheduled";
import { jobRunnerBudgetMs } from "../jobs/runner";
import { runGoalHealthCheck } from "../core/goalHealth";
import { resolveAppAccountRecoveryGate } from "../jobs/appAccountRecovery";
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
import { processSubscriberTrackingRepairs } from "../data/subscriberTrackingRepair";
import { queueConfirmedSourceDeletionCleanup } from "../core/sourcePostDeletion";
import { dispatchMilestoneNotificationRecovery } from "../jobs/milestoneNotificationRecovery";
import {
  clearPostEditFailure,
  recordPostEditFailure,
} from "./postUpdateFailures";
import {
  ignoreCronFailure,
  startCronRun,
  type CronActionOutcome,
  type CronFailureReporter,
  type CronRun,
} from "../utils/cronRun";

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

async function appAccountRecoveryAllowsPermissionWork(
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<boolean> {
  try {
    const recovery = await resolveAppAccountRecoveryGate({
      reddit,
      redis,
      scheduler,
      deadlineMs,
    });
    return recovery.status === "healthy" || recovery.status === "stale";
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "app_account_recovery" },
      error,
    );
    fail("app_account_recovery");
    return false;
  }
}

async function appAccountHealthAllowsPermissionWork(
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<boolean> {
  try {
    const health = await resolveAppAccountHealthGate({
      reddit,
      redis,
      deadlineMs,
    });
    return health?.healthy ?? true;
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "app_account_health" },
      error,
    );
    fail("app_account_health");
    return false;
  }
}

type CurrentSubreddit = Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>;

async function observeCommunityActivity(
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<CurrentSubreddit | null> {
  let subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>> | null =
    null;
  let stepStartedAt = Date.now();
  try {
    subreddit = await reddit.getCurrentSubreddit();
    await observeDailySubscriberCount(redis, subreddit.numberOfSubscribers);
    console.info(
      `[posts-updater] step=daily_subscriber_stats ms=${Date.now() - stepStartedAt} subscribers=${subreddit.numberOfSubscribers}`,
    );
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "subscriber_daily_stats" },
      error,
    );
    fail("subscriber_daily_stats");
  }
  if (subreddit) {
    stepStartedAt = Date.now();
    try {
      await ensureCommunityPostActivityBackfill(reddit, redis, subreddit.name);
      console.info(
        `[posts-updater] step=post_activity_backfill ms=${Date.now() - stepStartedAt}`,
      );
    } catch (error) {
      logDiagnostic(
        "error",
        "scheduler_task_failed",
        { workflow: "community_post_activity_backfill" },
        error,
      );
      fail("community_post_activity_backfill");
    }
  }
  return subreddit;
}

async function runPermissionGatedJobs(
  appSettings: ServerAppSettings,
  jobDeadlineMs: number,
  subreddit: CurrentSubreddit | null,
  currentSubredditName: string | undefined,
  permissionWorkAllowed: boolean,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<void> {
  try {
    if (permissionWorkAllowed) {
      if (Date.now() < jobDeadlineMs) {
        const displacementSubreddit =
          subreddit &&
          currentSubredditName &&
          !isCrosspostAuthorityInstall(appSettings, currentSubredditName)
            ? subreddit
            : undefined;
        await dispatchScheduledJobs(
          reddit,
          redis,
          appSettings,
          jobDeadlineMs,
          displacementSubreddit,
        );
      } else {
        logDiagnostic("info", "job_runner_budget_deferred", {
          workflow: "job_runner",
          phase: "scheduler",
        });
      }
    }
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "job_runner" },
      error,
    );
    fail("job_runner");
  }
}

async function runCrosspostDispatch(
  appSettings: ServerAppSettings,
  currentSubredditName: string | undefined,
  permissionWorkAllowed: boolean,
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<void> {
  try {
    if (
      permissionWorkAllowed &&
      currentSubredditName &&
      isCrosspostAuthorityInstall(appSettings, currentSubredditName)
    ) {
      const ingestionSummary = await processCrosspostDispatchQueue(
        appSettings,
        "scheduler_posts_updater",
        deadlineMs,
      );
      const pendingDepth = await countPendingCrossposts(
        redis,
        appSettings.promoSubreddit,
      );
      const crosspostWorkOccurred =
        ingestionSummary.revisionsFetched > 0 ||
        ingestionSummary.newPostsSeen > 0 ||
        ingestionSummary.crosspostsCreated > 0 ||
        ingestionSummary.crosspostsSkipped > 0 ||
        ingestionSummary.crosspostsFailed > 0 ||
        ingestionSummary.actionsMirrored > 0 ||
        ingestionSummary.actionsFailed > 0 ||
        ingestionSummary.crosspostPersistenceFailedAfterCreate > 0 ||
        ingestionSummary.crosspostsSkippedBySourceCooldown > 0 ||
        ingestionSummary.crosspostsSkippedByInFlight > 0 ||
        ingestionSummary.crosspostsSkippedByExistingDetection > 0;
      if (
        crosspostWorkOccurred ||
        pendingDepth > 0 ||
        ingestionSummary.status !== "success"
      ) {
        console.info(
          `[crosspost] scheduler ingestion summary: status=${ingestionSummary.status} revisionsFetched=${ingestionSummary.revisionsFetched} newPostsSeen=${ingestionSummary.newPostsSeen} crosspostsCreated=${ingestionSummary.crosspostsCreated} crosspostsSkipped=${ingestionSummary.crosspostsSkipped} crosspostsFailed=${ingestionSummary.crosspostsFailed} actionsMirrored=${ingestionSummary.actionsMirrored} actionsFailed=${ingestionSummary.actionsFailed} crosspostPersistenceFailedAfterCreate=${ingestionSummary.crosspostPersistenceFailedAfterCreate} crosspostsSkippedBySourceCooldown=${ingestionSummary.crosspostsSkippedBySourceCooldown} crosspostsSkippedByInFlight=${ingestionSummary.crosspostsSkippedByInFlight} crosspostsSkippedByExistingDetection=${ingestionSummary.crosspostsSkippedByExistingDetection} pendingDepth=${pendingDepth} error=${ingestionSummary.errorMessage ?? "none"}`,
        );
      }
    }
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "crosspost_dispatch" },
      error,
    );
    fail("crosspost_dispatch");
  }
}

async function runMaintenanceMigrations(
  subreddit: CurrentSubreddit | null,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<void> {
  let stepStartedAt = Date.now();
  try {
    const summary = await processPostKindMigrationBatch(reddit, redis);
    console.info(
      `[posts-updater] step=post_kind_migration ms=${Date.now() - stepStartedAt} ${JSON.stringify(summary)}`,
    );
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "post_kind_migration" },
      error,
    );
    fail("post_kind_migration");
  }
  stepStartedAt = Date.now();
  try {
    if (subreddit) {
      const summary = await processLegacyAfterSubscribeActionMigrationBatch(
        redis,
        {
          name: subreddit.name,
          type: subreddit.type,
        },
      );
      console.info(
        `[posts-updater] step=after_subscribe_migration ms=${Date.now() - stepStartedAt} ${JSON.stringify(summary)}`,
      );
    } else {
      console.info(
        `[posts-updater] step=after_subscribe_migration skipped=subreddit_unavailable`,
      );
    }
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "after_subscribe_action_migration" },
      error,
    );
    fail("after_subscribe_action_migration");
  }
  stepStartedAt = Date.now();
  try {
    const summary = await processSubscriberTrackingRepairs(redis);
    console.info(
      `[posts-updater] step=subscriber_tracking_repair ms=${Date.now() - stepStartedAt} ${JSON.stringify(summary)}`,
    );
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "subscriber_tracking_repair" },
      error,
    );
    fail("subscriber_tracking_repair");
  }
}

async function updateQueuedPosts(
  appSettings: ServerAppSettings,
  initialSubreddit: CurrentSubreddit | null,
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<void> {
  let subreddit = initialSubreddit;
  const postIds = await getQueuedUpdates(redis);
  if (!postIds.length) {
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
  console.log(`Updating ${postIds.length} posts`);

  // #348 (R-S7-07): stop at the run's deadline. The queue is ordered by last
  // update, and each updated post is re-queued with the current time, so the
  // posts left over run first next minute.
  let attempted = 0;
  for (const postId of postIds) {
    if (Date.now() >= deadlineMs) {
      logDiagnostic("info", "scheduler_post_updates_deferred", {
        workflow: "post_update",
        reason: "budget_exhausted",
        attempted,
        deferred: postIds.length - attempted,
      });
      return;
    }
    attempted += 1;
    await updateQueuedPost(postId, subreddit, appSettings, fail);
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

export async function onPostsUpdaterJob(): Promise<void> {
  const runStartedAt = Date.now();
  const jobDeadlineMs = runStartedAt + jobRunnerBudgetMs;
  console.log(`postsUpdaterJob ran at ${new Date().toISOString()}`);
  const appSettings = getAppSettings();
  // Cron rule: every action is wrapped so a failure is counted (whether it is
  // thrown or caught and reported through `fail`), later actions still run,
  // and the run ends with a summary line.
  const run = await startCronRun(redis, "posts_updater");
  await run.action("milestone_recovery", (fail) =>
    dispatchMilestoneNotificationRecovery(
      reddit,
      redis,
      scheduler,
      jobDeadlineMs,
      fail,
    ),
  );
  const { subreddit, permissionWorkAllowed } = await runPermissionGates(
    run,
    jobDeadlineMs,
  );
  const currentSubredditName = context.subredditName ?? subreddit?.name;
  await run.action("permission_gated_jobs", (fail) =>
    runPermissionGatedJobs(
      appSettings,
      jobDeadlineMs,
      subreddit,
      currentSubredditName,
      permissionWorkAllowed,
      fail,
    ),
  );
  await run.action("crosspost_dispatch", (fail) =>
    runCrosspostDispatch(
      appSettings,
      currentSubredditName,
      permissionWorkAllowed,
      jobDeadlineMs,
      fail,
    ),
  );
  await run.action("maintenance_migrations", (fail) =>
    runMaintenanceMigrations(subreddit, fail),
  );
  await run.action("onboarding", (fail) =>
    dispatchOnboardingJob({
      reddit,
      redis,
      appSettings,
      permissionWorkAllowed,
      deadlineMs: jobDeadlineMs,
      fail,
    }),
  );
  if (permissionWorkAllowed) {
    await run.action("automatic_goal_retry", (fail) =>
      dispatchAutomaticGoalRetryJob(
        reddit,
        redis,
        appSettings,
        jobDeadlineMs,
        fail,
      ),
    );
  } else {
    run.skip("automatic_goal_retry", "permission_work_paused");
  }

  await run.action("queued_post_updates", (fail) =>
    updateQueuedPosts(appSettings, subreddit, jobDeadlineMs, fail),
  );
  await run.action("goal_health", (fail) =>
    runGoalHealthCheck({
      reddit,
      redis,
      deadlineMs: jobDeadlineMs,
      subreddit,
      fail,
    }),
  );
  await run.finish();
}

// Own-post rendering, completion detection, statistics, and data migrations
// remain independent. Posting and moderation workers retain their queues
// until the current recovery incident permits them to run. A gate that fails
// counts as closed (confirmation rule).
async function runPermissionGates(
  run: CronRun,
  jobDeadlineMs: number,
): Promise<{
  subreddit: CurrentSubreddit | null;
  permissionWorkAllowed: boolean;
}> {
  const recoveryAllows =
    (await run.action(
      "recovery_gate",
      (fail) => appAccountRecoveryAllowsPermissionWork(jobDeadlineMs, fail),
      gateOutcome,
    )) ?? false;
  const subreddit =
    (await run.action("community_activity", observeCommunityActivity)) ?? null;
  const healthAllows = recoveryAllows
    ? ((await run.action(
        "health_gate",
        (fail) => appAccountHealthAllowsPermissionWork(jobDeadlineMs, fail),
        gateOutcome,
      )) ?? false)
    : false;
  if (!recoveryAllows) run.skip("health_gate", "recovery_gate_closed");
  return { subreddit, permissionWorkAllowed: recoveryAllows && healthAllows };
}

function gateOutcome(allowed: boolean): CronActionOutcome {
  return allowed
    ? { status: "acted", detail: "open" }
    : { status: "skipped", reason: "gate_closed" };
}
