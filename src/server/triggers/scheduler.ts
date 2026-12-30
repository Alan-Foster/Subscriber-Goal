import { refreshSubredditBlacklist } from "../utils/subredditBlacklist";
import { refreshSubredditIcon } from "../utils/subredditIcon";
import { runGoalRefresh } from "../core/goalRefresh";
import {
  context,
  reddit,
  redis,
  scheduler,
  settings,
} from "@devvit/web/server";
import { getAppSettings, type ServerAppSettings } from "../settings";
import { isCrosspostAuthorityInstall } from "../crosspost/bookkeeping";
import { processCrosspostDispatchQueue } from "../crosspost/dispatch";
import { countPendingCrossposts } from "../data/crosspostData";
import { processPostKindMigrationBatch } from "../data/postKindMigration";
import { processLegacyAfterSubscribeActionMigrationBatch } from "../data/legacyAfterSubscribeActionMigration";
import { dispatchAutomaticGoalRetryJob } from "../jobs/automaticGoalRetry";
import { dispatchOnboardingJob } from "../jobs/onboarding";
import { observeDailySubscriberCount } from "../data/subscriberDailyStats";
import {
  isKnownSubscriberCount,
  logUnknownSubscriberCount,
} from "../utils/subscriberCount";
import { ensureCommunityPostActivityBackfill } from "../data/ctaActivity";
import { logDiagnostic } from "../../shared/diagnostics";
import { resolveAppAccountHealthGate } from "../jobs/appAccountHealth";
import { dispatchScheduledJobs } from "../jobs/scheduled";
import { jobRunnerBudgetMs } from "../jobs/runner";
import { runGoalHealthCheck } from "../core/goalHealth";
import { resolveAppAccountRecoveryGate } from "../jobs/appAccountRecovery";
import { processSubscriberTrackingRepairs } from "../data/subscriberTrackingRepair";
import { processPendingLegacyErasures } from "../data/subscriberLegacyErasureRetry";
import { pruneFinishedSourcePostDeletionIntents } from "../data/sourcePostDeletionPrune";
import { processRecentSubscriberOrderBackfill } from "../data/recentSubscriberOrderBackfill";
import { processSubscriberGoalRegistryBackfill } from "../data/subscriberGoalRegistryBackfill";
import { processPostRetirements } from "../jobs/postRetirement";
import { dispatchMilestoneNotificationRecovery } from "../jobs/milestoneNotificationRecovery";
import {
  ignoreCronFailure,
  startCronRun,
  type CronActionOutcome,
  type CronFailureReporter,
  type CronRun,
  cronSlowStepMs,
} from "../utils/cronRun";
import {
  observeCronRunStart,
  recordCronRunFinish,
} from "../utils/cronRunMarks";
import { dueJobsOutcome } from "../jobs/dueJobsOutcome";
import {
  updateQueuedPosts,
  type CurrentSubreddit,
} from "./postsUpdaterQueuedPosts";

// A sub-step prints its own line only when it took 1 second or more, like a
// cron action. Everything else is in the run summary, so a quiet run prints
// one line (docs/logging-spec.md).
function logSlowSubStep(label: string, startedAt: number): void {
  const ms = Date.now() - startedAt;
  if (ms >= cronSlowStepMs)
    console.info(`[posts-updater] step=${label} slow ${ms}ms`);
}

// Sweep 06A (R-W8-02): a gate reports why it is open or closed, so the run
// summary shows the recovery or health status instead of a bare "gate_closed".
type GateResult = { allowed: boolean; reason: string };
const failedGate: GateResult = { allowed: false, reason: "gate_failed" };

async function appAccountRecoveryAllowsPermissionWork(
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<GateResult> {
  try {
    const recovery = await resolveAppAccountRecoveryGate({
      reddit,
      redis,
      scheduler,
      deadlineMs,
    });
    return {
      allowed: recovery.status === "healthy" || recovery.status === "stale",
      reason:
        recovery.status === "stale"
          ? "no_incident"
          : `recovery_${recovery.status}`,
    };
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "app_account_recovery" },
      error,
    );
    fail("app_account_recovery");
    return failedGate;
  }
}

async function appAccountHealthAllowsPermissionWork(
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<GateResult> {
  try {
    const health = await resolveAppAccountHealthGate({
      reddit,
      redis,
      deadlineMs,
    });
    // R-W8-03: no result means the retry state was read and no incident is
    // open. An open incident whose check is busy or out of budget returns an
    // unhealthy result, so it keeps the gate closed.
    if (!health) return { allowed: true, reason: "no_incident" };
    return health.healthy
      ? { allowed: true, reason: "healthy" }
      : { allowed: false, reason: `health_${health.status}` };
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "app_account_health" },
      error,
    );
    fail("app_account_health");
    return failedGate;
  }
}

async function observeCommunityActivity(
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<CurrentSubreddit | null> {
  let subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>;
  let stepStartedAt = Date.now();
  // Sweep 06A: a failed subreddit lookup is reported apart from a failed
  // statistics write, and the backfill it prevents is logged as skipped.
  try {
    subreddit = await reddit.getCurrentSubreddit();
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "current_subreddit" },
      error,
    );
    fail("current_subreddit");
    logDiagnostic("info", "scheduler_task_skipped", {
      workflow: "community_post_activity_backfill",
      reason: "subreddit_unavailable",
    });
    return null;
  }
  try {
    if (isKnownSubscriberCount(subreddit.numberOfSubscribers)) {
      await observeDailySubscriberCount(redis, subreddit.numberOfSubscribers);
      logSlowSubStep("daily_subscriber_stats", stepStartedAt);
    } else {
      // The run summary carries the repeat count (cron rule).
      logUnknownSubscriberCount("subscriber_daily_stats", "skipped");
      fail("subscriber_count_unknown");
    }
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "subscriber_daily_stats" },
      error,
    );
    fail("subscriber_daily_stats");
  }
  stepStartedAt = Date.now();
  try {
    await ensureCommunityPostActivityBackfill(reddit, redis, subreddit.name);
    logSlowSubStep("post_activity_backfill", stepStartedAt);
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "community_post_activity_backfill" },
      error,
    );
    fail("community_post_activity_backfill");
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
): Promise<CronActionOutcome> {
  if (!permissionWorkAllowed)
    return { status: "skipped", reason: "permission_work_paused" };
  try {
    if (Date.now() >= jobDeadlineMs) {
      logDiagnostic("info", "job_runner_budget_deferred", {
        workflow: "job_runner",
        phase: "scheduler",
      });
      return { status: "skipped", reason: "budget_exhausted" };
    }
    const displacementSubreddit =
      subreddit &&
      currentSubredditName &&
      !isCrosspostAuthorityInstall(appSettings, currentSubredditName)
        ? subreddit
        : undefined;
    // R-S9-08 (sweep 06A): each worker's result reaches the run summary.
    return dueJobsOutcome(
      await dispatchScheduledJobs(
        reddit,
        redis,
        appSettings,
        jobDeadlineMs,
        displacementSubreddit,
        fail,
      ),
      fail,
    );
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "job_runner" },
      error,
    );
    fail("job_runner");
    return { status: "idle" };
  }
}

async function runCrosspostDispatch(
  appSettings: ServerAppSettings,
  currentSubredditName: string | undefined,
  permissionWorkAllowed: boolean,
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<CronActionOutcome> {
  try {
    if (
      !currentSubredditName ||
      !isCrosspostAuthorityInstall(appSettings, currentSubredditName)
    )
      return { status: "skipped", reason: "not_hub" };
    if (!permissionWorkAllowed)
      return { status: "skipped", reason: "permission_work_paused" };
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
    return crosspostOutcome(ingestionSummary, pendingDepth, fail);
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "crosspost_dispatch" },
      error,
    );
    fail("crosspost_dispatch");
    return { status: "idle" };
  }
}

// Sweep 06A (R-W8-04): the run summary carries the ingestion outcome. A
// failed ingestion counts toward the action's repeat count; its pending
// items stay queued for the next run.
function crosspostOutcome(
  summary: Awaited<ReturnType<typeof processCrosspostDispatchQueue>>,
  pendingDepth: number,
  fail: CronFailureReporter,
): CronActionOutcome {
  if (summary.status === "failed") fail("crosspost_dispatch:ingestion_failed");
  const counts = {
    created: summary.crosspostsCreated,
    failed: summary.crosspostsFailed + summary.actionsFailed,
    mirrored: summary.actionsMirrored,
    pending: pendingDepth,
  };
  const detail = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name}=${count}`)
    .join(",");
  if (!detail && summary.status === "success") return { status: "idle" };
  return {
    status: "acted",
    detail: [summary.status, detail].filter(Boolean).join(","),
  };
}

// #398: a maintenance step starts only while a batch reserve remains before
// the run's deadline. The post-kind batch also checks the deadline before each
// record, since each record can make a Reddit lookup.
export const maintenanceBatchReserveMs = 5_000;

function maintenanceStepAllowed(workflow: string, deadlineMs: number): boolean {
  if (Date.now() < deadlineMs - maintenanceBatchReserveMs) return true;
  logDiagnostic("info", "scheduler_maintenance_step_skipped", {
    workflow,
    reason: "budget_exhausted",
  });
  return false;
}

type MaintenanceStepResult = { summary: unknown } | { skipped: string };
// How one maintenance step ended, for the action's typed outcome (06A).
// `acted` means its summary had a non-zero count.
type MaintenanceStepOutcome =
  { ran: { acted: boolean } } | "failed" | { skipped: string };

/** Fields of a step summary that count items that failed (#545 F3). */
const failedCountFields = ["failed", "creationFailed"] as const;

/**
 * The counts and flags that say something happened, as diagnostic fields.
 * Strings such as a backfill's `status` are kept only beside a count.
 */
export function stepSummaryFields(
  summary: unknown,
): Record<string, number | boolean | string> {
  if (!summary || typeof summary !== "object") return {};
  const entries = Object.entries(summary as Record<string, unknown>);
  const fields = Object.fromEntries(
    entries.filter(
      ([, value]) =>
        (typeof value === "number" && value !== 0) || value === true,
    ),
  ) as Record<string, number | boolean | string>;
  if (Object.keys(fields).length === 0) return {};
  for (const [name, value] of entries)
    if (typeof value === "string") fields[name] = value;
  return fields;
}

// A step that did something prints its counts on its own line, so the run
// summary keeps only its name (#545 F1: a 300-character field cut off the
// counts). Failed items are reported to the run as a failure (F3), so they
// get a repeat count; each step has already logged the item itself.
function reportStepResult(
  step: { workflow: string; label: string },
  summary: unknown,
  fail: CronFailureReporter,
): boolean {
  const fields = stepSummaryFields(summary);
  if (Object.keys(fields).length === 0) return false;
  const failed = failedCountFields.some(
    (name) => typeof fields[name] === "number",
  );
  logDiagnostic(failed ? "warn" : "info", "scheduler_maintenance_step_result", {
    workflow: step.workflow,
    ...fields,
  });
  if (failed) fail(`${step.workflow}:items_failed`);
  return true;
}

async function runMaintenanceStep(
  step: { workflow: string; label: string },
  deadlineMs: number,
  fail: CronFailureReporter,
  run: () => Promise<MaintenanceStepResult>,
): Promise<[string, MaintenanceStepOutcome]> {
  if (!maintenanceStepAllowed(step.workflow, deadlineMs))
    return [step.label, { skipped: "budget_exhausted" }];
  const stepStartedAt = Date.now();
  try {
    const result = await run();
    logSlowSubStep(step.label, stepStartedAt);
    if ("skipped" in result) return [step.label, { skipped: result.skipped }];
    return [
      step.label,
      { ran: { acted: reportStepResult(step, result.summary, fail) } },
    ];
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: step.workflow },
      error,
    );
    fail(step.workflow);
    return [step.label, "failed"];
  }
}

// ran=N, then each step that did something (its counts are on its own
// line), and each skipped step with its reason. Every step skipped for the budget is
// skipped(budget_exhausted) (06A).
function maintenanceOutcome(
  steps: ReadonlyArray<[string, MaintenanceStepOutcome]>,
): CronActionOutcome {
  const ran = steps.filter(
    ([, outcome]) => typeof outcome === "object" && "ran" in outcome,
  ).length;
  const details = steps.flatMap(([label, outcome]) => {
    if (typeof outcome !== "object") return [];
    if ("skipped" in outcome) return [`${label}:${outcome.skipped}`];
    return outcome.ran.acted ? [label] : [];
  });
  if (
    steps.every(
      ([, outcome]) =>
        typeof outcome === "object" &&
        "skipped" in outcome &&
        outcome.skipped === "budget_exhausted",
    )
  )
    return { status: "skipped", reason: "budget_exhausted" };
  return {
    status: "acted",
    detail: [`ran=${ran}`, ...details].join(","),
  };
}

async function runMaintenanceMigrations(
  subreddit: CurrentSubreddit | null,
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<CronActionOutcome> {
  const steps: Array<[string, MaintenanceStepOutcome]> = [];
  steps.push(
    await runMaintenanceStep(
      { workflow: "post_kind_migration", label: "post_kind_migration" },
      deadlineMs,
      fail,
      async () => ({
        summary: await processPostKindMigrationBatch(
          reddit,
          redis,
          undefined,
          () => Date.now() < deadlineMs,
        ),
      }),
    ),
  );
  steps.push(
    await runMaintenanceStep(
      {
        workflow: "after_subscribe_action_migration",
        label: "after_subscribe_migration",
      },
      deadlineMs,
      fail,
      async () =>
        subreddit
          ? {
              summary: await processLegacyAfterSubscribeActionMigrationBatch(
                redis,
                { name: subreddit.name, type: subreddit.type },
              ),
            }
          : { skipped: "subreddit_unavailable" },
    ),
  );
  steps.push(
    await runMaintenanceStep(
      {
        workflow: "subscriber_tracking_repair",
        label: "subscriber_tracking_repair",
      },
      deadlineMs,
      fail,
      async () => ({ summary: await processSubscriberTrackingRepairs(redis) }),
    ),
  );
  // #514: resumes ID-only erasures whose username lookup failed transiently.
  steps.push(
    await runMaintenanceStep(
      {
        workflow: "legacy_erasure_retry",
        label: "legacy_erasure_retry",
      },
      deadlineMs,
      fail,
      () => processPendingLegacyErasures(reddit, redis, { deadlineMs }),
    ),
  );
  // #515: prunes finished source-deletion intents older than 30 days.
  steps.push(
    await runMaintenanceStep(
      {
        workflow: "source_deletion_prune",
        label: "source_deletion_prune",
      },
      deadlineMs,
      fail,
      () => pruneFinishedSourcePostDeletionIntents(redis, { deadlineMs }),
    ),
  );
  // #382: indexes order entries written before the per-user index existed.
  steps.push(
    await runMaintenanceStep(
      {
        workflow: "recent_subscriber_order_backfill",
        label: "recent_order_backfill",
      },
      deadlineMs,
      fail,
      async () => {
        const result = await processRecentSubscriberOrderBackfill(
          redis,
          () => Date.now() < deadlineMs - maintenanceBatchReserveMs,
        );
        return "skipped" in result ? result : { summary: result };
      },
    ),
  );
  // #357: registers goal posts stored before the post registry existed.
  steps.push(
    await runMaintenanceStep(
      {
        workflow: "subscriber_goal_registry_backfill",
        label: "goal_registry_backfill",
      },
      deadlineMs,
      fail,
      async () => {
        const result = await processSubscriberGoalRegistryBackfill(
          redis,
          () => Date.now() < deadlineMs - maintenanceBatchReserveMs,
        );
        return "skipped" in result ? result : { summary: result };
      },
    ),
  );
  return maintenanceOutcome(steps);
}

export async function onPostsUpdaterJob(): Promise<void> {
  const runStartedAt = Date.now();
  const jobDeadlineMs = runStartedAt + jobRunnerBudgetMs;
  // No start line: the summary shows the run, and the next run's summary says
  // whether this one finished (previousRun).
  const appSettings = getAppSettings();
  // Cron rule: every action is wrapped so a failure is counted (whether it is
  // thrown or caught and reported through `fail`), later actions still run,
  // and the run ends with a summary line.
  const run = await startCronRun(redis, "posts_updater");
  // R-S8-04, R-W8-01: how the previous run ended, in this run's summary.
  run.annotate(await observeCronRunStart(redis, "posts_updater", runStartedAt));
  // Run permission gates and goal_refresh before startup refreshes and queues
  // so Refresh deletion and post-delete recovery get the full tick budget.
  const { subreddit, permissionWorkAllowed } = await runPermissionGates(
    run,
    jobDeadlineMs,
  );
  const currentSubredditName = context.subredditName ?? subreddit?.name;
  if (permissionWorkAllowed)
    await run.action(
      "goal_refresh",
      () =>
        runGoalRefresh({
          reddit,
          redis,
          deadlineMs: jobDeadlineMs,
          enabled: async () => (await settings.get("refresh")) === true,
        }),
      typedOutcome,
    );
  else run.skip("goal_refresh", "permission_work_paused");
  // A steady queue can consume the whole tick. Refresh shared data next.
  await runStartupRefresh(run, "blacklist_refresh", () =>
    refreshSubredditBlacklist(reddit, redis, jobDeadlineMs),
  );
  await runStartupRefresh(run, "icon_refresh", () =>
    refreshSubredditIcon(reddit, redis, context.subredditId, jobDeadlineMs),
  );
  await run.action(
    "milestone_recovery",
    (fail) =>
      dispatchMilestoneNotificationRecovery(
        reddit,
        redis,
        scheduler,
        jobDeadlineMs,
        fail,
      ),
    typedOutcome,
  );
  await run.action(
    "post_retirement",
    (fail) => processPostRetirements(redis, jobDeadlineMs, fail),
    typedOutcome,
  );
  await run.action(
    "permission_gated_jobs",
    (fail) =>
      runPermissionGatedJobs(
        appSettings,
        jobDeadlineMs,
        subreddit,
        currentSubredditName,
        permissionWorkAllowed,
        fail,
      ),
    typedOutcome,
  );
  await run.action(
    "crosspost_dispatch",
    (fail) =>
      runCrosspostDispatch(
        appSettings,
        currentSubredditName,
        permissionWorkAllowed,
        jobDeadlineMs,
        fail,
      ),
    typedOutcome,
  );
  await run.action(
    "maintenance_migrations",
    (fail) => runMaintenanceMigrations(subreddit, jobDeadlineMs, fail),
    typedOutcome,
  );
  await runLaterActions(run, {
    appSettings,
    subreddit,
    permissionWorkAllowed,
    jobDeadlineMs,
  });
  await recordCronRunFinish(redis, "posts_updater", runStartedAt);
  await run.finish();
}

const typedOutcome = (outcome: CronActionOutcome): CronActionOutcome => outcome;

async function runStartupRefresh(
  run: CronRun,
  name: "blacklist_refresh" | "icon_refresh",
  refresh: () => Promise<CronActionOutcome>,
) {
  await run.action(
    name,
    async (fail) => {
      const outcome = await refresh();
      // Record a missed refresh in the existing repeat history, keeping its skip reason.
      if (outcome.status === "skipped" && outcome.reason === "budget_exhausted")
        fail(outcome.reason);
      return outcome;
    },
    typedOutcome,
  );
}

async function runLaterActions(
  run: CronRun,
  {
    appSettings,
    subreddit,
    permissionWorkAllowed,
    jobDeadlineMs,
  }: {
    appSettings: ServerAppSettings;
    subreddit: CurrentSubreddit | null;
    permissionWorkAllowed: boolean;
    jobDeadlineMs: number;
  },
): Promise<void> {
  await run.action(
    "onboarding",
    (fail) =>
      dispatchOnboardingJob({
        reddit,
        redis,
        appSettings,
        permissionWorkAllowed,
        deadlineMs: jobDeadlineMs,
        fail,
      }),
    typedOutcome,
  );
  if (permissionWorkAllowed) {
    await run.action(
      "automatic_goal_retry",
      (fail) =>
        dispatchAutomaticGoalRetryJob(
          reddit,
          redis,
          appSettings,
          jobDeadlineMs,
          fail,
        ),
      typedOutcome,
    );
  } else {
    run.skip("automatic_goal_retry", "permission_work_paused");
  }
  await run.action(
    "queued_post_updates",
    (fail) => updateQueuedPosts(appSettings, subreddit, jobDeadlineMs, fail),
    typedOutcome,
  );
  await run.action(
    "goal_health",
    (fail) =>
      runGoalHealthCheck({
        reddit,
        redis,
        deadlineMs: jobDeadlineMs,
        subreddit,
        fail,
      }),
    typedOutcome,
  );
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
    (
      await run.action(
        "recovery_gate",
        (fail) => appAccountRecoveryAllowsPermissionWork(jobDeadlineMs, fail),
        gateOutcome,
      )
    )?.allowed ?? false;
  const subreddit =
    (await run.action(
      "community_activity",
      observeCommunityActivity,
      communityActivityOutcome,
    )) ?? null;
  const healthAllows = recoveryAllows
    ? ((
        await run.action(
          "health_gate",
          (fail) => appAccountHealthAllowsPermissionWork(jobDeadlineMs, fail),
          gateOutcome,
        )
      )?.allowed ?? false)
    : false;
  if (!recoveryAllows) run.skip("health_gate", "recovery_gate_closed");
  return { subreddit, permissionWorkAllowed: recoveryAllows && healthAllows };
}

function communityActivityOutcome(
  subreddit: CurrentSubreddit | null,
): CronActionOutcome {
  if (!subreddit) return { status: "skipped", reason: "subreddit_unavailable" };
  return {
    status: "acted",
    detail: isKnownSubscriberCount(subreddit.numberOfSubscribers)
      ? `subscribers=${subreddit.numberOfSubscribers}`
      : "observed",
  };
}

function gateOutcome({ allowed, reason }: GateResult): CronActionOutcome {
  return allowed
    ? { status: "acted", detail: `open:${reason}` }
    : { status: "skipped", reason: `gate_closed:${reason}` };
}
