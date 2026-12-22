import {
  hasOnboardingGoalFields,
  migrateOnboardingWarning,
  readOnboardingWarningFields,
} from "./onboardingState";
import {
  rearmAutomaticGoalReconciliation,
  beginAutomaticGoalRetryGeneration,
  resetAutomaticGoalPrerequisiteRetry,
} from "./automaticGoalRetry";
import { logDiagnostic } from "../../shared/diagnostics";
import { getAppSettings, type ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import { cancelAutoCreateNextGoal } from "../data/subGoalData";
import {
  reconcileCompletedGoal,
  type CompletedGoalReconciliationOutcome,
} from "./completedGoalReconciliation";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import {
  initializeOnboardingSubscriberGoal,
  onboardingSubscriberGoalLockKey,
  onboardingSubscriberGoalLockTtlMs,
  onboardingSubscriberGoalStateKey,
  onboardingSubscriberGoalVersion,
  saveOnboardingState,
  selectOnboardingGoalStaggerMinutes,
  type OnboardingSubscriberGoalState,
} from "./onboardingSubscriberGoal";
import type {
  OnboardingExistingSource,
  OnboardingLifecycleSource,
} from "./goalDiscovery";
import {
  parseOnboardingReminderState,
  onboardingReminderVersion,
  serializeOnboardingReminderState,
  selectOnboardingReminderStaggerMinutes,
  type OnboardingReminderState,
} from "./onboardingWarning";
import { parseOnboardingState } from "./onboardingGoalState";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
  type CommunityGoalMutationLease,
} from "./communityGoalMutation";
import { checkAppAccountHealth } from "./appAccountHealth";
import {
  goalStateAfterUnknownWarning,
  logGoalScheduledAfterUnknownWarning,
} from "./onboardingUnknownWarning";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";

/** Reasons a lifecycle reconciliation was deferred by another run's lock. */
export const deferredLifecycleReconciliationReasons = [
  "community_mutation_in_progress",
  "onboarding_lock_busy",
  "legacy_workflow_in_progress",
] as const;

/** The lock-contention reason, or undefined when the reconciliation ran. */
export function getDeferredLifecycleReason(
  result: OnboardingLifecycleReconciliation,
): string | undefined {
  return result.status === "unchanged" &&
    (deferredLifecycleReconciliationReasons as readonly string[]).includes(
      result.reason,
    )
    ? result.reason
    : undefined;
}

export type OnboardingLifecycleReconciliation =
  | { status: "unchanged"; reason: string }
  | {
      status: "rearmed";
      operationId: string;
    }
  | {
      status: "existing";
      operationId: string;
      postId: string;
      existingSource: OnboardingExistingSource;
      highlightStatus: "highlighted" | "not_highlighted";
    }
  | {
      status: CompletedGoalReconciliationOutcome;
      operationId: string;
      sourcePostId: string;
      postId?: string;
    };

/**
 * Reconciles install/upgrade onboarding against Reddit's current highlighted goal.
 * The workflow lock serializes lifecycle changes with warning and creation.
 */
export async function reconcileOnboardingForLifecycle(
  reddit: RedditClient,
  redis: RedisClient,
  {
    lifecycleSource,
    nowMs = Date.now(),
    appSettings = getAppSettings(),
    allowOnboardingRearm = true,
    repair,
  }: {
    lifecycleSource: Extract<OnboardingLifecycleSource, "install" | "upgrade">;
    nowMs?: number;
    appSettings?: ServerAppSettings;
    allowOnboardingRearm?: boolean;
    /** Set when app repair resumes a deferred run, for the decision log. */
    repair?: LifecycleRepairContext;
  },
): Promise<OnboardingLifecycleReconciliation> {
  try {
    return await withCommunityGoalMutationLease(
      redis,
      (mutationLease) =>
        reconcileOnboardingForLifecycleUnderLease(reddit, redis, {
          lifecycleSource,
          nowMs,
          appSettings,
          allowOnboardingRearm,
          mutationLease,
          repair,
        }),
      undefined,
      undefined,
      "onboarding_lifecycle",
    );
  } catch (error) {
    if (error instanceof CommunityGoalMutationInProgressError) {
      return { status: "unchanged", reason: "community_mutation_in_progress" };
    }
    throw error;
  }
}

/** The stored app-repair reason and the deferral reason it resumed. */
export type LifecycleRepairContext = { reason: string; deferredReason: string };

type LifecycleOptions = {
  lifecycleSource: Extract<OnboardingLifecycleSource, "install" | "upgrade">;
  nowMs: number;
  appSettings: ServerAppSettings;
  allowOnboardingRearm: boolean;
  mutationLease: CommunityGoalMutationLease;
  repair?: LifecycleRepairContext | undefined;
};

type LifecycleWork = LifecycleOptions & {
  reddit: RedditClient;
  redis: RedisClient;
  previousGoal: OnboardingSubscriberGoalState | undefined;
  previousReminder: OnboardingReminderState | undefined;
};

type LifecycleHighlights = Awaited<
  ReturnType<typeof ensureExistingSubscriberGoalHighlighted>
>;

async function reconcileOnboardingForLifecycleUnderLease(
  reddit: RedditClient,
  redis: RedisClient,
  {
    lifecycleSource,
    nowMs,
    appSettings,
    allowOnboardingRearm,
    mutationLease,
    repair,
  }: LifecycleOptions,
): Promise<OnboardingLifecycleReconciliation> {
  const goalLockToken = await acquireRedisLock(
    redis,
    onboardingSubscriberGoalLockKey,
    onboardingSubscriberGoalLockTtlMs,
    { nowMs },
  );
  if (!goalLockToken) {
    // Contention, not a failure (#209): the caller keeps the work due.
    return { status: "unchanged", reason: "onboarding_lock_busy" };
  }
  try {
    if (!(await migrateOnboardingWarning(redis, nowMs, true)))
      return unchangedLifecycleDecision(
        lifecycleSource,
        "legacy_workflow_in_progress",
      );
    let rawGoal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    if (!hasOnboardingGoalFields(rawGoal)) {
      await initializeOnboardingSubscriberGoal(redis, {
        lifecycleSource,
        nowMs,
        migrationOnly: true,
        workflowLockHeld: true,
      });
      rawGoal = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    }
    const rawReminder = await readOnboardingWarningFields(redis, rawGoal);
    const previousGoal = parseOnboardingState(rawGoal);
    const previousReminder = parseOnboardingReminderState(rawReminder);
    if (
      (!previousGoal && hasOnboardingGoalFields(rawGoal)) ||
      (!previousReminder && Object.keys(rawReminder).length > 0)
    ) {
      return unchangedLifecycleDecision(
        lifecycleSource,
        "unparseable_nonempty_state_preserved",
        { goal: previousGoal, reminder: previousReminder },
      );
    }

    const work = {
      reddit,
      redis,
      lifecycleSource,
      nowMs,
      appSettings,
      allowOnboardingRearm,
      mutationLease,
      previousGoal,
      previousReminder,
      repair,
    };
    const submission = await reconcileLifecycleSubmission(work);

    if (submission) return submission;

    const highlighted = await ensureExistingSubscriberGoalHighlighted({
      reddit,
      redis,
      nowMs,
      notifyOnFailure: true,
      reconciliationContext:
        lifecycleSource === "upgrade" ? "legacy_upgrade" : "onboarding",
      mutationLease,
    });
    logDiagnostic("info", "onboarding_lifecycle_highlighted_goal_checked", {
      workflow: "onboarding_lifecycle",
      phase: "highlighted_goal_check",
      lifecycleSource,
      found: highlighted.status !== "missing",
      highlightStatus: highlighted.status,
      reconciliationOutcome:
        highlighted.reconciliationOutcome ?? "not_attempted",
      capacityOutcome: highlighted.capacityOutcome ?? "not_attempted",
      cleanupOutcome: highlighted.cleanupOutcome ?? "not_attempted",
      rollbackOutcome: highlighted.rollbackOutcome ?? "not_attempted",
      postId: highlighted.postId ?? "none",
      existingSource: highlighted.source ?? "none",
      validated: highlighted.validated,
      highlightedInspected: highlighted.highlightedInspected,
      searchInspected: highlighted.searchInspected,
      failed: highlighted.failed,
    });

    // A highlighted or listed post whose goal identity couldn't be read, or a
    // truncated author search that ended without finding a goal, may hide the
    // live goal. Keep prior state rather than rearming creation (03A, #225, #512).
    const uncertainDiscoveryReason =
      uncertainLifecycleDiscoveryReason(highlighted);
    if (uncertainDiscoveryReason) {
      return unchangedLifecycleDecision(
        lifecycleSource,
        uncertainDiscoveryReason,
        { goal: previousGoal, reminder: previousReminder },
      );
    }

    const completed = await reconcileLifecycleCompletedGoal(work, highlighted);
    if (completed) return completed;
    const existing = await reconcileLifecycleExistingGoal(work, highlighted);
    if (existing) return existing;

    if (previousReminder?.result === "delivery_unknown") {
      return await restoreGoalAfterUnknownWarning(work);
    }
    if (isWorkflowActive(previousGoal, previousReminder)) {
      return unchangedLifecycleDecision(
        lifecycleSource,
        "active_workflow_preserved",
        { goal: previousGoal, reminder: previousReminder },
      );
    }

    if (!allowOnboardingRearm) {
      return unchangedLifecycleDecision(
        lifecycleSource,
        "onboarding_ineligible",
        { goal: previousGoal, reminder: previousReminder },
      );
    }

    return await rearmLifecycleOnboarding(work);
  } finally {
    await releaseRedisLock(
      redis,
      onboardingSubscriberGoalLockKey,
      goalLockToken,
    );
  }
}

function uncertainLifecycleDiscoveryReason(
  highlighted: LifecycleHighlights,
):
  | "post_data_only"
  | "goal_identity_unknown"
  | "goal_discovery_incomplete"
  | undefined {
  if (highlighted.status !== "missing") return undefined;
  if (highlighted.postDataOnly) return "post_data_only";
  if (highlighted.unknownPostIds?.length) return "goal_identity_unknown";
  if (highlighted.discoveryIncomplete) return "goal_discovery_incomplete";
  return undefined;
}

async function reconcileLifecycleSubmission({
  redis,
  nowMs,
  lifecycleSource,
  previousGoal,
  previousReminder,
}: LifecycleWork): Promise<OnboardingLifecycleReconciliation | undefined> {
  if (previousGoal?.resultStatus === "submission_reconciliation_exhausted") {
    const rearmed = await rearmAutomaticGoalReconciliation(
      redis,
      previousGoal.operationId,
      nowMs,
      true,
    );
    if (!rearmed)
      return unchangedLifecycleDecision(
        lifecycleSource,
        "legacy_ambiguous_submission_preserved",
        { goal: previousGoal, reminder: previousReminder },
      );
    await saveOnboardingState(redis, {
      ...previousGoal,
      status: "pending",
      nextRunAt: nowMs,
      resultStatus: "submission_reconciliation_pending",
    });
    return { status: "rearmed", operationId: previousGoal.operationId };
  }
  if (previousGoal?.resultStatus === "submission_reconciliation_pending") {
    return unchangedLifecycleDecision(
      lifecycleSource,
      "submission_reconciliation_pending",
      { goal: previousGoal, reminder: previousReminder },
    );
  }
}

async function reconcileLifecycleCompletedGoal(
  {
    reddit,
    redis,
    nowMs,
    lifecycleSource,
    appSettings,
    mutationLease,
    previousGoal,
    previousReminder,
  }: LifecycleWork,
  highlighted: LifecycleHighlights,
): Promise<OnboardingLifecycleReconciliation | undefined> {
  if (
    highlighted.status === "completed" &&
    highlighted.postId &&
    highlighted.source &&
    highlighted.completedTime
  ) {
    const operationId = previousGoal?.operationId ?? createOperationId(nowMs);
    for (const supersededPostId of highlighted.supersededCompletedPostIds ??
      []) {
      await cancelAutoCreateNextGoal(redis, supersededPostId);
      logDiagnostic("info", "superseded_completed_goal_cancelled", {
        workflow: "onboarding_lifecycle",
        phase: "completed_goal_classification",
        lifecycleSource,
        sourcePostId: supersededPostId,
        authoritativePostId: highlighted.postId,
      });
    }
    const completed = await reconcileCompletedGoal({
      reddit,
      redis,
      appSettings,
      lifecycleSource,
      sourcePostId: highlighted.postId,
      completedTime: highlighted.completedTime,
      autoCreateNextGoal: highlighted.autoCreateNextGoal ?? false,
      nowMs,
      mutationLease,
    });
    const { outcome, successorPostId } = completed;

    const terminalPostId = successorPostId ?? highlighted.postId;
    const nextGoal: OnboardingSubscriberGoalState = {
      version: onboardingSubscriberGoalVersion,
      status: "complete",
      armedAt: previousGoal?.armedAt ?? nowMs,
      lifecycleSource,
      creationStaggerMinutes:
        previousGoal?.creationStaggerMinutes ??
        selectOnboardingGoalStaggerMinutes(),
      operationId,
      completedAt: nowMs,
      postId: terminalPostId,
      existingSource: highlighted.source,
      resultStatus: outcome,
    };
    const nextReminder: OnboardingReminderState = {
      version: onboardingReminderVersion,
      status: "complete",
      armedAt: previousReminder?.armedAt ?? nextGoal.armedAt,
      nextRunAt: previousReminder?.nextRunAt ?? nowMs,
      lifecycleSource,
      reminderStaggerMinutes:
        previousReminder?.reminderStaggerMinutes ??
        selectOnboardingReminderStaggerMinutes(),
      completedAt: nowMs,
      postId: terminalPostId,
      existingSource: highlighted.source,
      result: outcome,
    };
    await saveOnboardingState(
      redis,
      nextGoal,
      serializeLifecycleWarning(previousReminder, nextReminder),
      { previous: { goal: previousGoal, reminder: previousReminder } },
    );
    logDiagnostic("info", "onboarding_completed_goal_reconciled", {
      workflow: "onboarding_lifecycle",
      phase: "completed_goal_replacement",
      lifecycleSource,
      outcome,
      sourcePostId: highlighted.postId,
      successorPostId: successorPostId ?? "none",
      completedTime: highlighted.completedTime,
      autoCreateNextGoal: highlighted.autoCreateNextGoal ?? false,
    });
    return {
      status: outcome,
      operationId,
      sourcePostId: highlighted.postId,
      ...(successorPostId ? { postId: successorPostId } : {}),
    };
  }
}

async function reconcileLifecycleExistingGoal(
  work: LifecycleWork,
  highlighted: LifecycleHighlights,
): Promise<OnboardingLifecycleReconciliation | undefined> {
  const { redis, nowMs, lifecycleSource, previousGoal, previousReminder } =
    work;
  if (
    highlighted.status !== "missing" &&
    highlighted.status !== "completed" &&
    highlighted.postId &&
    highlighted.source
  ) {
    await reconcileProtectedUpgrade(work, highlighted, highlighted.postId);
    const operationId = previousGoal?.operationId ?? createOperationId(nowMs);
    const nextGoal: OnboardingSubscriberGoalState = {
      version: onboardingSubscriberGoalVersion,
      status: "complete",
      armedAt: previousGoal?.armedAt ?? nowMs,
      lifecycleSource,
      creationStaggerMinutes:
        previousGoal?.creationStaggerMinutes ??
        selectOnboardingGoalStaggerMinutes(),
      operationId,
      completedAt: nowMs,
      postId: highlighted.postId,
      existingSource: highlighted.source,
      resultStatus:
        highlighted.status === "existing"
          ? "existing"
          : "existing_not_highlighted",
      ...(highlighted.errorMessage
        ? { errorMessage: highlighted.errorMessage }
        : {}),
    };
    const nextReminder: OnboardingReminderState = {
      version: onboardingReminderVersion,
      status: "complete",
      armedAt: previousReminder?.armedAt ?? nextGoal.armedAt,
      nextRunAt: previousReminder?.nextRunAt ?? nowMs,
      lifecycleSource,
      reminderStaggerMinutes:
        previousReminder?.reminderStaggerMinutes ??
        selectOnboardingReminderStaggerMinutes(),
      completedAt: nowMs,
      postId: highlighted.postId,
      existingSource: highlighted.source,
      result:
        highlighted.status === "existing"
          ? "existing"
          : "existing_not_highlighted",
      ...(highlighted.errorMessage
        ? { errorMessage: highlighted.errorMessage }
        : {}),
    };
    await saveOnboardingState(
      redis,
      nextGoal,
      serializeLifecycleWarning(previousReminder, nextReminder),
      { previous: { goal: previousGoal, reminder: previousReminder } },
    );
    logDiagnostic("info", "onboarding_lifecycle_highlighted_goal_preserved", {
      workflow: "onboarding_lifecycle",
      phase: "reconcile",
      lifecycleSource,
      decision:
        highlighted.status === "existing"
          ? "existing_highlighted_goal"
          : "existing_goal_pin_failed",
      operationId,
      postId: highlighted.postId,
      existingSource: highlighted.source,
      ...lifecycleDecisionContext(work, highlighted),
    });
    return {
      status: "existing",
      operationId,
      postId: highlighted.postId,
      existingSource: highlighted.source,
      highlightStatus:
        highlighted.status === "existing" ? "highlighted" : "not_highlighted",
    };
  }
}

// Sweep 08B (#430, R-W6-02): the decision log names the stored repair reason
// and what this run did to the pin: re-pinned and read back, re-pinned but
// unconfirmed, no write needed, or no write attempted (paused or blocked).
// It comes from the run's own write and read-back, not the discovery
// snapshot, and cleanup is reported apart. Log only.
function lifecycleDecisionContext(
  { repair }: LifecycleWork,
  highlighted: LifecycleHighlights,
) {
  const repin = highlighted.highlightWriteAttempted
    ? highlighted.selectedVerifiedHighlighted
      ? "verified"
      : "unverified"
    : highlighted.status === "existing"
      ? "not_needed"
      : "not_attempted";
  return {
    repairReason: repair?.reason || "none",
    deferredReason: repair?.deferredReason || "none",
    repin,
    verificationResult: highlighted.verificationResult ?? "not_attempted",
    reconciliationOutcome: highlighted.reconciliationOutcome ?? "not_attempted",
    cleanupOutcome: highlighted.cleanupOutcome ?? "not_attempted",
  };
}

function serializeLifecycleWarning(
  previous: OnboardingReminderState | undefined,
  next: OnboardingReminderState,
): Record<string, string> {
  return serializeOnboardingReminderState(
    previous?.result === "delivery_unknown" ? previous : next,
  );
}

async function rearmLifecycleOnboarding({
  reddit,
  redis,
  nowMs,
  lifecycleSource,
  previousGoal,
  previousReminder,
}: LifecycleWork): Promise<OnboardingLifecycleReconciliation> {
  let accountHealthy = true;
  if (lifecycleSource === "upgrade") {
    const subreddit = await reddit.getCurrentSubreddit();
    const accountHealth = await checkAppAccountHealth({
      reddit,
      redis,
      subredditName: subreddit.name,
      subredditId: subreddit.id,
      language: subreddit.language,
      notify: false,
      scheduleUnknownRetry: true,
      nowMs,
    });
    accountHealthy =
      accountHealth.healthy && accountHealth.status === "healthy";
  }
  const creationStaggerMinutes = selectOnboardingGoalStaggerMinutes();
  const reminderStaggerMinutes = selectOnboardingReminderStaggerMinutes();
  const operationId =
    previousGoal?.resultStatus === "retry_exhausted"
      ? previousGoal.operationId
      : createOperationId(nowMs);
  if (previousGoal) {
    if (previousGoal.operationId !== operationId)
      await resetAutomaticGoalPrerequisiteRetry(
        redis,
        previousGoal.operationId,
      );
    await beginAutomaticGoalRetryGeneration(redis, operationId);
  }
  const nextGoal: OnboardingSubscriberGoalState = {
    version: onboardingSubscriberGoalVersion,
    status: "awaiting_warning",
    armedAt: nowMs,
    lifecycleSource,
    creationStaggerMinutes,
    operationId,
    intent: "missing_goal",
    ...(!accountHealthy ? { pausedForAccountRecovery: true } : {}),
  };
  const nextReminder: OnboardingReminderState = {
    version: onboardingReminderVersion,
    status: "pending",
    armedAt: nowMs,
    nextRunAt: accountHealthy
      ? nowMs + reminderStaggerMinutes * 60 * 1000
      : nowMs + 5 * 60 * 1000,
    lifecycleSource,
    reminderStaggerMinutes,
  };
  await saveOnboardingState(
    redis,
    nextGoal,
    serializeOnboardingReminderState(nextReminder),
  );
  logDiagnostic("info", "onboarding_rearmed_after_missing_highlighted_goal", {
    workflow: "onboarding_lifecycle",
    phase: "rearm",
    lifecycleSource,
    previousGoalResult: previousGoal?.resultStatus ?? "none",
    previousReminderResult: previousReminder?.result ?? "none",
    operationId,
    armedAt: nowMs,
    creationStaggerMinutes,
    reminderStaggerMinutes,
    accountRecoveryPaused: !accountHealthy,
    reminderNextRunAt: nextReminder.nextRunAt,
    reminderNextRunAtIso: new Date(nextReminder.nextRunAt).toISOString(),
  });
  return { status: "rearmed", operationId };
}

async function reconcileProtectedUpgrade(
  {
    reddit,
    redis,
    nowMs,
    lifecycleSource,
    appSettings,
    mutationLease,
  }: LifecycleWork,
  highlighted: LifecycleHighlights,
  postId: string,
): Promise<void> {
  const compactSelected =
    highlighted.classification === "tiny" ||
    highlighted.classification === "cta";
  if (
    lifecycleSource === "upgrade" &&
    (compactSelected || highlighted.deferredCompletedGoal)
  ) {
    for (const supersededPostId of highlighted.supersededCompletedPostIds ??
      []) {
      await cancelAutoCreateNextGoal(redis, supersededPostId);
    }
    if (highlighted.deferredCompletedGoal) {
      const deferred = highlighted.deferredCompletedGoal;
      const recovery = await reconcileCompletedGoal({
        reddit,
        redis,
        appSettings,
        lifecycleSource,
        sourcePostId: deferred.postId,
        completedTime: deferred.completedTime,
        autoCreateNextGoal: deferred.autoCreateNextGoal,
        nowMs,
        mutationLease,
      });
      logDiagnostic("info", "upgrade_protected_successor_reconciled", {
        workflow: "onboarding_lifecycle",
        phase: "upgrade_classification",
        lifecycleSource,
        protectedPostId: highlighted.eligiblePostIds[0] ?? postId,
        sourcePostId: deferred.postId,
        outcome: recovery.outcome,
      });
    }
    if (compactSelected) {
      logDiagnostic("info", "upgrade_protected_experience_preserved", {
        workflow: "onboarding_lifecycle",
        phase: "upgrade_classification",
        lifecycleSource,
        postId: postId,
        classification: highlighted.classification,
      });
    }
  }
}

// R-W5-21: before the 2026-12-05 decision, an unknown warning delivery ended
// goal creation for good. Restore creation once, without a second warning.
// Replay-safe: the restored goal is pending, so a later upgrade sees an
// active workflow and leaves it alone.
async function restoreGoalAfterUnknownWarning({
  redis,
  nowMs,
  lifecycleSource,
  allowOnboardingRearm,
  previousGoal,
  previousReminder,
}: LifecycleWork): Promise<OnboardingLifecycleReconciliation> {
  // The warning is never resent, so every other case keeps the state as is.
  if (
    previousGoal?.status !== "complete" ||
    previousGoal.resultStatus !== "delivery_unknown" ||
    !allowOnboardingRearm
  ) {
    return unchangedLifecycleDecision(
      lifecycleSource,
      "warning_delivery_unknown_preserved",
      { goal: previousGoal, reminder: previousReminder },
    );
  }
  const anchorMs =
    previousReminder?.completedAt ?? previousGoal.completedAt ?? nowMs;
  const restored = goalStateAfterUnknownWarning(previousGoal, anchorMs, nowMs);
  await saveOnboardingState(redis, restored);
  logGoalScheduledAfterUnknownWarning("lifecycle_rearm", restored);
  return { status: "rearmed", operationId: restored.operationId };
}

function isWorkflowActive(
  goal: OnboardingSubscriberGoalState | undefined,
  reminder: OnboardingReminderState | undefined,
): boolean {
  return (
    (goal !== undefined && goal.status !== "complete") ||
    (reminder !== undefined && reminder.status !== "complete")
  );
}

function createOperationId(nowMs: number): string {
  return `onboarding:${onboardingSubscriberGoalVersion}:${nowMs}`;
}

function unchangedLifecycleDecision(
  lifecycleSource: Extract<OnboardingLifecycleSource, "install" | "upgrade">,
  reason: string,
  inspected?: {
    goal: OnboardingSubscriberGoalState | undefined;
    reminder: OnboardingReminderState | undefined;
  },
): OnboardingLifecycleReconciliation {
  logDiagnostic("info", "onboarding_lifecycle_reconciliation_checked", {
    workflow: "onboarding_lifecycle",
    phase: "reconcile",
    lifecycleSource,
    decision: "unchanged",
    reason,
    ...(inspected && {
      goalState: inspected.goal?.status ?? "missing_or_unparseable",
      goalResult: inspected.goal?.resultStatus ?? "none",
      goalOperationId: inspected.goal?.operationId ?? "none",
      goalNextRunAt: inspected.goal?.nextRunAt ?? "none",
      reminderState: inspected.reminder?.status ?? "missing_or_unparseable",
      reminderResult: inspected.reminder?.result ?? "none",
      reminderNextRunAt: inspected.reminder?.nextRunAt ?? "none",
    }),
  });
  return { status: "unchanged", reason };
}
