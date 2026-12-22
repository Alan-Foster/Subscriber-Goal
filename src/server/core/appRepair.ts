import { getUnretiredGoalSuccessor } from "../data/postRetirementState";
import {
  clearUnknownGoalIdentityStreak,
  recordUnknownGoalIdentitySkip,
} from "./unknownGoalIdentityStreak";
import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import type { RedditClient, RedisClient } from "../types";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";
import { checkAppAccountHealth } from "./appAccountHealth";
import {
  backfillSubscriberGoalPostFlair,
  ensureSubscriberGoalPostFlair,
} from "./subscriberGoalPostFlair";
import { ensureCommunityPostActivityBackfill } from "../data/ctaActivity";
import { initializeLegacyAfterSubscribeActionMigration } from "../data/legacyAfterSubscribeActionMigration";
import { initializePostKindMigration } from "../data/postKindMigration";
import { getSubscriberGoalCandidatePostIds } from "../data/subscriberGoalCandidates";
import { getTrackedPosts, queueUpdates } from "../data/updaterData";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import {
  isLaterAppVersion,
  appRepairLockKey,
  appRepairStateKey,
  scheduleHighlightRepair,
  recurringHighlightRepairIntervalMs,
  appRepairJob,
  getDeferredLifecycleOnboarding,
  type AppRepairRecord,
  type DeferredLifecycleOnboarding,
} from "../data/highlightRepair";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "./communityGoalMutation";
import { isSubscriberGoalPostRetired } from "./postRetirement";
import {
  defineDueJob,
  dispatchDueJobs,
  jobRunnerBudgetMs,
  jobRunnerLockTtlMs,
} from "../jobs/runner";
import { indexStoredJob, updateJobRecord } from "../jobs/queue";
import { cleanupScheduledJobs } from "./schedulerJobCleanup";
import { resumeDeferredLifecycleOnboarding } from "./appRepairLifecycleOnboarding";
import {
  removeRetiredSubscriberStatsLog,
  retiredLogFinishReserveMs,
} from "../data/subscriberStatsRemoval";

export { appRepairLockKey, appRepairStateKey };
const repairBackoff = { baseMs: 5 * 60 * 1000, maxMs: 60 * 60 * 1000 };
const highlightBudgetReserveMs = 10_000;
const flairCheckpointReserveMs = 1_000;
export const missingLifecycleRepairDelayMs = 60_000;
export { recurringHighlightRepairIntervalMs };

export async function scheduleAppRepair(
  redis: RedisClient,
  nowMs = Date.now(),
  jitterMs = Math.floor(Math.random() * 60_000),
  options: {
    force?: boolean;
    reason?: string;
    lifecycleOnboarding?: DeferredLifecycleOnboarding;
    lifecycleAppVersion?: string | undefined;
    onlyIfLaterVersion?: boolean;
  } = {},
): Promise<boolean> {
  return scheduleHighlightRepair(redis, {
    nowMs,
    delayMs: jitterMs,
    force: options.force ?? false,
    reason: options.reason ?? "lifecycle",
    ...(options.lifecycleOnboarding
      ? { lifecycleOnboarding: options.lifecycleOnboarding }
      : {}),
    lifecycleAppVersion: options.lifecycleAppVersion,
    onlyIfLaterVersion: options.onlyIfLaterVersion ?? false,
  });
}

export async function processDueAppRepair({
  reddit,
  redis,
  nowMs,
  now = nowMs === undefined ? Date.now : () => nowMs,
  deadlineMs,
  appVersion,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  nowMs?: number;
  now?: () => number;
  deadlineMs?: number;
  appVersion?: string | undefined;
}): Promise<"not_due" | "complete" | "retry"> {
  const window = { now, deadlineMs: deadlineMs ?? now() + jobRunnerBudgetMs };
  const worker = createAppRepairJob(reddit, redis, { ...window, appVersion });
  const outcomes = await dispatchDueJobs(redis, [worker], window);
  const outcome = outcomes.get(worker.id);
  if (outcome === "complete" || outcome === "retry") return outcome;
  // A saved deferral reschedules the repair, as "retry" did before 06A.
  if (outcome === "deferred" || outcome === "rescheduled") return "retry";
  return "not_due";
}

async function indexAppRepairJob(
  redis: RedisClient,
  nowMs: number,
  appVersion: string | undefined,
  fail: CronFailureReporter,
): Promise<void> {
  await indexStoredJob(redis, appRepairJob);
  const savedVersion = appVersion
    ? await redis.hGet(appRepairStateKey, "lifecycleAppVersion")
    : undefined;
  // The usual case: this version's repair was already scheduled.
  if (appVersion && savedVersion === appVersion) return;
  // #513 (R-W5-13): if an install/upgrade trigger failed before writing the
  // repair marker, schedule app repair once from the cron index pass so setup
  // recovers without waiting for another lifecycle trigger.
  if ((await redis.hGet(appRepairStateKey, "status")) !== undefined) {
    if (!appVersion) return reportUnavailableAppVersion(fail);
    await recoverMissedUpgradeRepair(redis, nowMs, appVersion, savedVersion);
    return;
  }
  await scheduleAppRepair(redis, nowMs, missingLifecycleRepairDelayMs, {
    force: false,
    reason: "missing_lifecycle_repair_recovery",
    lifecycleAppVersion: appVersion,
  });
  logDiagnostic("info", "app_repair_missing_state_recovered", {
    workflow: "app_repair",
    phase: "index",
    reason: "missing_lifecycle_repair_recovery",
    record: "R-W5-13",
  });
}

/** Counted on every run, because missed upgrades can't be detected (#522). */
function reportUnavailableAppVersion(fail: CronFailureReporter): void {
  logDiagnosticOnce(
    "app_repair:app_version",
    "warn",
    "app_repair_missed_upgrade_check_skipped",
    {
      workflow: "app_repair",
      phase: "index",
      reason: "app_version_unavailable",
      record: "R-W5-13",
    },
  );
  fail("app_repair:app_version_unavailable");
}

/**
 * #522: an upgrade trigger that failed before saving its repair marker leaves
 * the previous version's record behind. Schedule this version's repair once.
 * Settled onboarding is never reopened here (#513); active onboarding has its
 * own due job. An older version than the saved one is not a missed upgrade:
 * recovering it would repeat the repair if two versions ever ran side by side.
 */
async function recoverMissedUpgradeRepair(
  redis: RedisClient,
  nowMs: number,
  appVersion: string,
  savedVersion: string | undefined,
): Promise<void> {
  if (!isLaterAppVersion(appVersion, savedVersion)) {
    logDiagnosticOnce(
      `app_repair:older_version:${appVersion}`,
      "info",
      "app_repair_missed_upgrade_check_skipped",
      {
        workflow: "app_repair",
        phase: "index",
        reason: "older_app_version",
        appVersion,
        savedVersion,
        record: "R-W5-13",
      },
    );
    return;
  }
  // The delay lets a trigger that is still running save its own marker first.
  const scheduled = await scheduleAppRepair(
    redis,
    nowMs,
    missingLifecycleRepairDelayMs,
    {
      force: true,
      reason: "missed_upgrade_repair_recovery",
      lifecycleAppVersion: appVersion,
      onlyIfLaterVersion: true,
    },
  );
  if (!scheduled) return;
  logDiagnostic("info", "app_repair_missed_upgrade_recovered", {
    workflow: "app_repair",
    phase: "index",
    reason: "missed_upgrade_repair_recovery",
    appVersion,
    record: "R-W5-13",
  });
}

export function createAppRepairJob(
  reddit: RedditClient,
  redis: RedisClient,
  {
    now,
    deadlineMs,
    appVersion,
    fail = ignoreCronFailure,
  }: {
    now: () => number;
    deadlineMs: number;
    /** The running app version, to detect an upgrade whose trigger failed. */
    appVersion: string | undefined;
    fail?: CronFailureReporter;
  },
) {
  return defineDueJob({
    storage: appRepairJob,
    lockKey: appRepairLockKey,
    // A request can run for 30 seconds. Allow another 30 for expiry margin.
    lockTtlMs: jobRunnerLockTtlMs,
    backoff: repairBackoff,
    index: (targetRedis, nowMs) =>
      indexAppRepairJob(targetRedis, nowMs, appVersion, fail),
    handle: (record, startedAt, canStart) =>
      runAppRepair({ reddit, redis }, record, startedAt, {
        deadlineMs,
        remainingMs: () => deadlineMs - now(),
        canStart,
        canStartHighlight: () => deadlineMs - now() >= highlightBudgetReserveMs,
        canStartFlair: () => deadlineMs - now() > flairCheckpointReserveMs,
      }),
  });
}

type RepairWork = { reddit: RedditClient; redis: RedisClient };
type RepairSubreddit = Awaited<ReturnType<RedditClient["getCurrentSubreddit"]>>;
type RepairProgress = {
  failures: string[];
  highlightDeferred: boolean;
  retiredLogDraining: boolean;
  budgetDeferred: boolean;
};
type RepairBudget = {
  deadlineMs: number;
  remainingMs: () => number;
  canStart: () => boolean;
  canStartHighlight: () => boolean;
  canStartFlair: () => boolean;
};
type RunPhase = (
  phase: string,
  operation: () => Promise<unknown>,
  hasReserve?: () => boolean,
) => Promise<void>;

async function runAppRepair(
  work: RepairWork,
  state: AppRepairRecord,
  nowMs: number,
  budget: RepairBudget,
) {
  try {
    if (!budget.canStart()) return deferRepairForBudget(nowMs);
    return await runRepairPhases(work, state, nowMs, budget);
  } catch (error) {
    logDiagnostic(
      "error",
      "app_repair_failed",
      { workflow: "app_repair", phase: "execution" },
      error,
    );
    return {
      status: "retry" as const,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function runRepairPhases(
  work: RepairWork,
  state: AppRepairRecord,
  nowMs: number,
  budget: RepairBudget,
) {
  const { reddit, redis } = work;
  const progress: RepairProgress = {
    failures: [],
    highlightDeferred: false,
    retiredLogDraining: false,
    budgetDeferred: false,
  };
  const runPhase = createRepairPhaseRunner(progress, budget.canStart);
  let recurringHighlightCheck = false;
  const subreddit = await reddit.getCurrentSubreddit();

  await runPhase("activity_backfill", () =>
    ensureCommunityPostActivityBackfill(reddit, redis, subreddit.name),
  );
  await runPhase("subscriber_stats_removal", async () => {
    const removal = await removeRetiredSubscriberStatsLog(
      redis,
      budget.remainingMs,
      nowMs,
    );
    // A partial drain needs another run, even without the recurring check.
    if (removal.status === "draining") progress.retiredLogDraining = true;
  });
  // The drain stops at its time reserve, which is kept for the runner to save
  // the next run. Later phases must not spend it, whether the drain finished
  // or not: its last command can cross the cutoff and still finish the drain.
  if (drainReachedTimeReserve(budget)) return deferRepairForBudget(nowMs);

  if (getDeferredLifecycleOnboarding(state)) {
    await runPhase(
      "lifecycle_onboarding",
      async () => {
        const resumed = await resumeDeferredLifecycleOnboarding({
          reddit,
          redis,
          record: state,
          nowMs,
        });
        if (resumed === "deferred") progress.highlightDeferred = true;
      },
      budget.canStartHighlight,
    );
  }

  let candidatePostIds: string[] | undefined;
  let trackedPosts: string[] | undefined;
  let flairId: string | undefined;
  await runPhase("candidate_discovery", async () => {
    candidatePostIds = await getSubscriberGoalCandidatePostIds(redis);
  });
  await runPhase("tracked_post_discovery", async () => {
    trackedPosts = await getTrackedPosts(redis);
  });

  if (candidatePostIds && trackedPosts) {
    flairId = await prepareRepairPosts(
      work,
      subreddit,
      candidatePostIds,
      trackedPosts,
      runPhase,
    );
    await runPhase(
      "highlight_reconciliation",
      async () => {
        recurringHighlightCheck = await reconcileRepairHighlights(
          work,
          state,
          nowMs,
          budget.deadlineMs,
        );
      },
      budget.canStartHighlight,
    );
  } else if (!progress.budgetDeferred) {
    progress.failures.push("migration_discovery: incomplete");
  }
  await repairAccountHealth(work, subreddit, runPhase);

  const posts = candidatePostIds;
  const templateId = flairId;
  const backfillComplete =
    state.flairBackfillTemplateId === templateId && state.flairBackfillComplete;
  if (templateId && posts && !backfillComplete && !progress.budgetDeferred) {
    await runPhase(
      "flair_backfill",
      async () => {
        progress.budgetDeferred = await resumeFlairBackfill({
          work,
          subreddit,
          candidatePostIds: posts,
          flairId: templateId,
          state,
          startedAt: nowMs,
          canStart: () => budget.canStart() && budget.canStartFlair(),
        });
      },
      budget.canStartFlair,
    );
  }

  await cleanupScheduledJobs(redis, nowMs, () =>
    progress.budgetDeferred ? 0 : budget.remainingMs(),
  );

  if (progress.budgetDeferred) return deferRepairForBudget(nowMs);
  if (progress.failures.length > 0)
    return { status: "retry" as const, message: progress.failures.join(" | ") };
  if (progress.highlightDeferred || progress.retiredLogDraining)
    return {
      status: "defer" as const,
      nextRunAt: nowMs + repairBackoff.baseMs,
    };
  return {
    status: "complete" as const,
    fields: {
      recurring: recurringHighlightCheck,
      nextRunAt: recurringHighlightCheck
        ? nowMs + recurringHighlightRepairIntervalMs
        : null,
      targetPostId: "",
    },
  };
}

function drainReachedTimeReserve(budget: RepairBudget) {
  return budget.remainingMs() <= retiredLogFinishReserveMs;
}

function deferRepairForBudget(nowMs: number) {
  logDiagnostic("info", "app_repair_phase_deferred", {
    workflow: "app_repair",
    phase: "execution",
    reason: "budget",
  });
  return { status: "defer" as const, nextRunAt: nowMs + 60_000 };
}

function createRepairPhaseRunner(
  progress: RepairProgress,
  canStart: () => boolean,
): RunPhase {
  return async (phase, operation, hasReserve) => {
    if (!canStart() || (hasReserve && !hasReserve())) {
      progress.budgetDeferred = true;
      return;
    }
    try {
      await operation();
    } catch (error) {
      if (
        phase === "highlight_reconciliation" &&
        error instanceof CommunityGoalMutationInProgressError
      ) {
        progress.highlightDeferred = true;
        logDiagnostic("info", "app_repair_phase_deferred", {
          workflow: "app_repair",
          phase,
          reason: "mutation_lease_busy",
        });
        return;
      }
      progress.failures.push(
        `${phase}: ${error instanceof Error ? error.message : String(error)}`,
      );
      logDiagnostic(
        "warn",
        "app_repair_phase_failed",
        { workflow: "app_repair", phase },
        error,
      );
    }
  };
}

async function prepareRepairPosts(
  { reddit, redis }: RepairWork,
  subreddit: RepairSubreddit,
  candidatePostIds: string[],
  trackedPosts: string[],
  runPhase: RunPhase,
): Promise<string | undefined> {
  await runPhase("post_kind_migration", () =>
    initializePostKindMigration(redis, trackedPosts),
  );
  await runPhase("after_subscribe_action_migration", () =>
    initializeLegacyAfterSubscribeActionMigration(redis, candidatePostIds, {
      name: subreddit.name,
      type: subreddit.type,
    }),
  );
  if (trackedPosts.length > 0) {
    await runPhase("update_queue", () => queueUpdates(redis, trackedPosts));
  }

  let flairId: string | undefined;
  await runPhase("flair_ensure", async () => {
    flairId = (
      await ensureSubscriberGoalPostFlair(reddit, redis, subreddit.name)
    ).id;
  });
  return flairId;
}

function repairAccountHealth(
  { reddit, redis }: RepairWork,
  subreddit: RepairSubreddit,
  runPhase: RunPhase,
): Promise<void> {
  return runPhase("app_account_health", () =>
    checkAppAccountHealth({
      reddit,
      redis,
      subredditName: subreddit.name,
      subredditId: subreddit.id,
      language: subreddit.language,
    }),
  );
}

async function resumeFlairBackfill({
  work: { reddit, redis },
  subreddit,
  candidatePostIds,
  flairId,
  state,
  startedAt,
  canStart,
}: {
  work: RepairWork;
  subreddit: RepairSubreddit;
  candidatePostIds: string[];
  flairId: string;
  state: AppRepairRecord;
  startedAt: number;
  canStart: () => boolean;
}): Promise<boolean> {
  const sameTemplate = state.flairBackfillTemplateId === flairId;
  const activeRunId = await redis.get(appRepairLockKey);
  if (!activeRunId || !canStart()) return true;
  const result = await backfillSubscriberGoalPostFlair(
    reddit,
    subreddit,
    candidatePostIds,
    flairId,
    {
      canStart,
      afterPostId: sameTemplate ? (state.flairBackfillAfterPostId ?? "") : "",
    },
  );
  const hasRemaining = result.nextAfterPostId !== undefined;
  const hadFailures =
    result.failed.length > 0 ||
    (sameTemplate && state.flairBackfillHadFailures === true);
  await updateJobRecord(redis, appRepairJob, (current) => {
    if (
      current.version !== appRepairJob.version ||
      current.startedAt !== startedAt ||
      current.activeRunId !== activeRunId
    )
      return;
    return {
      flairBackfillTemplateId: flairId,
      flairBackfillAfterPostId: result.nextAfterPostId ?? "",
      flairBackfillHadFailures: hasRemaining && hadFailures,
      flairBackfillComplete: !hasRemaining && !hadFailures,
    };
  });
  return hasRemaining;
}

async function reconcileRepairHighlights(
  { reddit, redis }: RepairWork,
  { targetPostId, reason }: Pick<AppRepairRecord, "targetPostId" | "reason">,
  nowMs: number,
  deadlineMs: number,
): Promise<boolean> {
  const result = await withCommunityGoalMutationLease(
    redis,
    (mutationLease) =>
      ensureExistingSubscriberGoalHighlighted({
        reddit,
        redis,
        nowMs,
        notifyOnFailure: true,
        scheduleRepairOnDegraded: false,
        reconciliationContext: "repair",
        highlightVerification: { deadlineMs },
        mutationLease,
      }),
    undefined,
    undefined,
    "app_repair",
  );
  logRepairHighlightResult(result, reason, targetPostId);
  const recurringHighlightCheck =
    result.capacityOnly === true || (result.eligiblePostIds?.length ?? 0) > 0;
  const onlyRemovedGoalsUnhighlighted =
    result.pausedByRemovedGoal &&
    (result.unhighlightedEligiblePostIds?.length ?? 0) > 0 &&
    result.unhighlightedEligiblePostIds.every((postId) =>
      result.removedGoalBlockerPostIds?.includes(postId),
    );
  const expectedTargetOutstanding = targetPostId
    ? !(await isSubscriberGoalPostRetired(redis, targetPostId)) &&
      !(await getUnretiredGoalSuccessor(redis, targetPostId))
    : false;
  if (result.status === "missing" && result.unknownPostIds?.length) {
    // Unknown is neither "no goal" nor a failure to retry hourly: wait for the
    // normal recurring check and keep a repeat count (#344).
    await recordUnknownGoalIdentitySkip(redis, result.unknownPostIds, nowMs);
    return true;
  }
  await clearUnknownGoalIdentityStreak(redis);
  if (
    result.status === "missing" &&
    result.discoveryIncomplete &&
    !expectedTargetOutstanding
  ) {
    logRepairHighlightSkipped(
      reason,
      targetPostId,
      "goal_discovery_incomplete",
    );
    return true;
  }
  if (
    (result.status === "missing" && expectedTargetOutstanding) ||
    (!result.capacityOnly &&
      ((result.status === "existing_not_highlighted" &&
        !onlyRemovedGoalsUnhighlighted) ||
        result.reconciliationOutcome === "degraded" ||
        result.reconciliationOutcome === "failed"))
  ) {
    throw new Error(
      result.errorMessage ??
        `Subscriber Goal Community Highlight reconciliation ${result.reconciliationOutcome ?? "failed"}.`,
    );
  }
  return recurringHighlightCheck;
}

function logRepairHighlightSkipped(
  repairReason: string | undefined,
  targetPostId: string | undefined,
  reason: string,
): void {
  logDiagnostic("info", "app_repair_highlight_skipped", {
    workflow: "app_repair",
    phase: "highlight_reconciliation",
    repairReason: repairReason || "unknown",
    targetPostId: targetPostId || "none",
    reason,
  });
}

// Sweep 08A: the repair's stored reason and target, beside what it found.
function logRepairHighlightResult(
  result: Awaited<ReturnType<typeof ensureExistingSubscriberGoalHighlighted>>,
  reason: string | undefined,
  targetPostId: string | undefined,
): void {
  logDiagnostic("info", "app_repair_highlight_checked", {
    workflow: "app_repair",
    phase: "highlight_reconciliation",
    repairReason: reason || "unknown",
    targetPostId: targetPostId || "none",
    outcome: result.status,
    postId: result.postId ?? "none",
    selectedWasAlreadyHighlighted: result.selectedWasAlreadyHighlighted,
    verificationResult: result.verificationResult ?? "not_attempted",
  });
}
