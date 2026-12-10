import { context, reddit, redis, scheduler } from "@devvit/web/server";
import { getAppSettings, type ServerAppSettings } from "../settings";
import { isCrosspostAuthorityInstall } from "../crosspost/bookkeeping";
import { processCrosspostDispatchQueue } from "../crosspost/dispatch";
import { countPendingCrossposts } from "../data/crosspostData";
import { processPostKindMigrationBatch } from "../data/postKindMigration";
import { processLegacyAfterSubscribeActionMigrationBatch } from "../data/legacyAfterSubscribeActionMigration";
import { dispatchAutomaticGoalRetryJob } from "../jobs/automaticGoalRetry";
import { dispatchOnboardingJob } from "../jobs/onboarding";
import { observeDailySubscriberCount } from "../data/subscriberDailyStats";
import { ensureCommunityPostActivityBackfill } from "../data/ctaActivity";
import { logDiagnostic } from "../../shared/diagnostics";
import { resolveAppAccountHealthGate } from "../jobs/appAccountHealth";
import { dispatchScheduledJobs } from "../jobs/scheduled";
import { jobRunnerBudgetMs } from "../jobs/runner";
import { runGoalHealthCheck } from "../core/goalHealth";
import { resolveAppAccountRecoveryGate } from "../jobs/appAccountRecovery";
import { processSubscriberTrackingRepairs } from "../data/subscriberTrackingRepair";
import { dispatchMilestoneNotificationRecovery } from "../jobs/milestoneNotificationRecovery";
import {
  ignoreCronFailure,
  startCronRun,
  type CronActionOutcome,
  type CronFailureReporter,
  type CronRun,
} from "../utils/cronRun";
import {
  updateQueuedPosts,
  type CurrentSubreddit,
} from "./postsUpdaterQueuedPosts";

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
