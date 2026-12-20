import {
  migrateOnboardingWarning,
  onboardingWarningDeliveryUnknownMessage,
  onboardingSubscriberGoalLockKey,
  onboardingSubscriberGoalLockTtlMs,
  readOnboardingWarningFields,
} from "./onboardingState";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "./communityGoalMutation";
import {
  logOnboardingLockBusy,
  logOnboardingPaused,
} from "./onboardingDecisionLogs";
import type { RedditClient, RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  AUTOMATIC_ONBOARDING_ENABLED,
  getOnboardingSubscriberGoalState,
  initializeOnboardingSubscriberGoal,
  type OnboardingIneligibilityReason,
} from "./onboardingSubscriberGoal";
import type { OnboardingLifecycleSource } from "./goalDiscovery";
import { onboardingReminderStaggerMinMinutes } from "./onboardingConfig";
import {
  acquireRedisLock,
  releaseRedisLock,
  withRedisLock,
} from "../utils/redisOwnedLock";
import {
  onboardingReminderVersion,
  parseOnboardingReminderState,
  saveOnboardingReminderState,
  type OnboardingReminderState,
  type OnboardingReminderSummary,
} from "./onboardingReminderState";
import {
  type WarningGoalState,
  selectOnboardingReminderStaggerMinutes,
  type WarningWork,
  type WarningProgress,
  runOnboardingWarning,
} from "./onboardingWarningRun";
import {
  reconcileCompletedReminder,
  settleUnknownOnboardingWarning,
  handleOnboardingWarningFailure,
} from "./onboardingWarningFailure";

export { onboardingReminderStateKey } from "./onboardingState";

export {
  onboardingReminderVersion,
  parseOnboardingReminderState,
  saveOnboardingReminderState,
  serializeOnboardingReminderState,
  type OnboardingReminderMessage,
  type OnboardingReminderState,
  type OnboardingReminderSummary,
} from "./onboardingReminderState";

export {
  onboardingReminderStaggerMaxMinutes,
  onboardingReminderStaggerMinMinutes,
} from "./onboardingConfig";

export { selectOnboardingReminderStaggerMinutes } from "./onboardingWarningRun";

export { buildOnboardingReminderMessage } from "./onboardingWarningFailure";

export const onboardingReminderDelayMs =
  onboardingReminderStaggerMinMinutes * 60 * 1000;

const emptySummary = (): Omit<OnboardingReminderSummary, "status"> => ({
  registeredInspected: 0,
  trackedInspected: 0,
  queuedInspected: 0,
  persistedInspected: 0,
  highlightedInspected: 0,
  searchInspected: 0,
  recentInspected: 0,
  validated: 0,
  stalePruned: 0,
  failed: 0,
});

/** Arms a single reminder for the current installation. */
export async function scheduleOnboardingReminder(
  redis: RedisClient,
  {
    lifecycleSource = "unknown",
    nowMs = Date.now(),
    migrationOnly = false,
    automationEnabled = AUTOMATIC_ONBOARDING_ENABLED,
    workflowLockHeld = false,
  }: {
    lifecycleSource?: OnboardingLifecycleSource;
    nowMs?: number;
    migrationOnly?: boolean;
    automationEnabled?: boolean;
    workflowLockHeld?: boolean;
  },
): Promise<void> {
  void migrationOnly;
  if (!automationEnabled) {
    logReminderSchedulingSkipped("automation_disabled", lifecycleSource);
    return;
  }
  const lockToken = workflowLockHeld
    ? undefined
    : await acquireRedisLock(
        redis,
        onboardingSubscriberGoalLockKey,
        onboardingSubscriberGoalLockTtlMs,
        { nowMs },
      );
  if (!workflowLockHeld && !lockToken) {
    logReminderSchedulingSkipped("initialization_lock_busy", lifecycleSource);
    return;
  }
  try {
    if (!(await migrateOnboardingWarning(redis, nowMs))) return;
    const rawState = await readOnboardingWarningFields(redis);
    const existing = parseOnboardingReminderState(rawState);
    if (existing) {
      logReminderSchedulingSkipped(
        "existing_state_preserved",
        lifecycleSource,
        existing,
      );
      return;
    }
    if (Object.keys(rawState).length > 0) {
      logDiagnostic("warn", "onboarding_reminder_scheduling_skipped", {
        workflow: "onboarding_reminder",
        phase: "schedule",
        lifecycleSource,
        reason: "unparseable_nonempty_state",
        rawFieldCount: Object.keys(rawState).length,
      });
      return;
    }
    const goalState = await getOnboardingSubscriberGoalState(redis);
    if (goalState?.status !== "awaiting_warning") {
      logDiagnostic("info", "onboarding_reminder_scheduling_skipped", {
        workflow: "onboarding_reminder",
        phase: "schedule",
        lifecycleSource,
        reason: "goal_not_awaiting_warning",
        goalState: goalState?.status ?? "missing_or_unparseable",
        goalResult: goalState?.resultStatus ?? "none",
        operationId: goalState?.operationId ?? "none",
      });
      return;
    }
    await armOnboardingWarning(redis, goalState, nowMs);
  } finally {
    if (lockToken)
      await releaseRedisLock(redis, onboardingSubscriberGoalLockKey, lockToken);
  }
}

async function armOnboardingWarning(
  redis: RedisClient,
  goalState: NonNullable<WarningGoalState>,
  nowMs: number,
): Promise<void> {
  const reminderStaggerMinutes = selectOnboardingReminderStaggerMinutes();
  const state: OnboardingReminderState = {
    version: onboardingReminderVersion,
    status: "pending",
    armedAt: goalState.armedAt,
    nextRunAt: nowMs + reminderStaggerMinutes * 60 * 1000,
    lifecycleSource: goalState.lifecycleSource,
    reminderStaggerMinutes,
    ...(goalState.migratedFromVersion
      ? {
          migratedFromVersion: goalState.migratedFromVersion,
          legacyAttempts: goalState.legacyAttempts,
        }
      : {}),
  };
  await saveOnboardingReminderState(redis, state);
  logDiagnostic("info", "onboarding_reminder_scheduled", {
    workflow: "onboarding_reminder",
    phase: "schedule",
    lifecycleSource: state.lifecycleSource,
    reminderStaggerMinutes: state.reminderStaggerMinutes,
    nextRunAt: state.nextRunAt,
    nextRunAtIso: new Date(state.nextRunAt).toISOString(),
    version: state.version,
    migratedFromVersion: state.migratedFromVersion ?? "none",
  });
}

function logReminderSchedulingSkipped(
  reason: string,
  lifecycleSource: OnboardingLifecycleSource,
  state?: OnboardingReminderState,
): void {
  logDiagnostic("info", "onboarding_reminder_scheduling_skipped", {
    workflow: "onboarding_reminder",
    phase: "schedule",
    lifecycleSource,
    reason,
    reminderState: state?.status ?? "none",
    reminderResult: state?.result ?? "none",
    nextRunAt: state?.nextRunAt ?? "none",
    nextRunAtIso:
      state?.nextRunAt === undefined
        ? "none"
        : new Date(state.nextRunAt).toISOString(),
  });
}

export async function markOnboardingReminderIneligible(
  redis: RedisClient,
  subscriberCount: number,
  nowMs = Date.now(),
  reason?: OnboardingIneligibilityReason,
  workflowLockHeld = false,
): Promise<boolean> {
  if (!workflowLockHeld) {
    const locked = await withRedisLock(
      redis,
      onboardingSubscriberGoalLockKey,
      onboardingSubscriberGoalLockTtlMs,
      async () => {
        if (!(await migrateOnboardingWarning(redis, nowMs, true))) return;
        await markOnboardingReminderIneligible(
          redis,
          subscriberCount,
          nowMs,
          reason,
          true,
        );
      },
      { nowMs },
    );
    // false: another run holds the workflow lock; the caller logs the skip.
    return locked.acquired;
  }
  const state = parseOnboardingReminderState(
    await readOnboardingWarningFields(redis),
  );
  if (!state || state.status === "complete") return true;
  await reconcileCompletedReminder(
    redis,
    {
      ...state,
      status: "complete",
      completedAt: nowMs,
      result: "ineligible",
      eligibilitySubscriberCount: subscriberCount,
      ...(reason ? { ineligibilityReason: reason } : {}),
    },
    nowMs,
    true,
  );
  return true;
}

export async function getOnboardingReminderState(
  redis: RedisClient,
): Promise<OnboardingReminderState | undefined> {
  return parseOnboardingReminderState(await readOnboardingWarningFields(redis));
}

export async function processDueOnboardingReminder({
  reddit,
  redis,
  nowMs = Date.now(),
  automationEnabled = AUTOMATIC_ONBOARDING_ENABLED,
  canStart,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  nowMs?: number;
  automationEnabled?: boolean;
  canStart?: () => boolean;
}): Promise<OnboardingReminderSummary> {
  const notDue = () => ({ status: "not_due" as const, ...emptySummary() });
  try {
    return await withCommunityGoalMutationLease(
      redis,
      async (mutationLease) => {
        const lockToken = await acquireRedisLock(
          redis,
          onboardingSubscriberGoalLockKey,
          onboardingSubscriberGoalLockTtlMs,
          { nowMs },
        );
        if (!lockToken) {
          logOnboardingLockBusy("onboarding_reminder", "onboarding_lock");
          return notDue();
        }
        try {
          if (!(await migrateOnboardingWarning(redis, nowMs))) return notDue();
          return await processOnboardingWarning({
            reddit,
            redis,
            nowMs,
            automationEnabled,
            canStart,
            mutationLease,
          });
        } finally {
          await releaseRedisLock(
            redis,
            onboardingSubscriberGoalLockKey,
            lockToken,
            {
              event: "onboarding_reminder_cleanup_failed",
              context: {
                workflow: "onboarding_reminder",
                phase: "lock_release",
              },
            },
          );
        }
      },
      undefined,
      undefined,
      "onboarding_reminder",
    );
  } catch (error) {
    if (error instanceof CommunityGoalMutationInProgressError) {
      logOnboardingLockBusy("onboarding_reminder", "community_lease");
      return notDue();
    }
    throw error;
  }
}

async function processOnboardingWarning(
  work: WarningWork,
): Promise<OnboardingReminderSummary> {
  const { redis, nowMs, automationEnabled } = work;
  const base = emptySummary();
  await initializeOnboardingSubscriberGoal(redis, {
    nowMs,
    lifecycleSource: "recovery",
    automationEnabled,
    workflowLockHeld: true,
  });
  await scheduleOnboardingReminder(redis, {
    nowMs,
    lifecycleSource: "recovery",
    automationEnabled,
    workflowLockHeld: true,
  });
  let state = await getOnboardingReminderState(redis);
  const goal = await getOnboardingSubscriberGoalState(redis);
  if (state?.status === "complete") {
    if (goal?.status === "awaiting_warning")
      await reconcileCompletedReminder(redis, state, nowMs);
    return { status: "complete", ...base };
  }
  if (state?.status === "dispatching") {
    await settleUnknownOnboardingWarning(
      redis,
      state,
      nowMs,
      onboardingWarningDeliveryUnknownMessage,
      goal,
    );
    logDiagnostic("warn", "onboarding_modmail_delivery_unknown", {
      workflow: "onboarding_reminder",
      phase: "dispatch_recovery",
      lifecycleSource: state.lifecycleSource,
      reason: "stale_dispatch_state",
    });
    return { status: "cancelled", ...base };
  }
  if (goal?.status !== "awaiting_warning")
    return { status: "not_due", ...base };
  if (state && !automationEnabled) {
    if (state.pausedAt === undefined)
      logOnboardingPaused("onboarding_reminder", "due_check");
    await saveOnboardingReminderState(redis, {
      ...state,
      pausedAt: state.pausedAt ?? nowMs,
    });
    return { status: "paused", ...base };
  }
  if (state?.pausedAt !== undefined) {
    const reminderStaggerMinutes = selectOnboardingReminderStaggerMinutes();
    const { pausedAt: _pausedAt, ...unpausedState } = state;
    state = {
      ...unpausedState,
      status: "pending",
      reminderStaggerMinutes,
      nextRunAt: Math.max(
        state.nextRunAt,
        nowMs + reminderStaggerMinutes * 60 * 1000,
      ),
    };
    await saveOnboardingReminderState(redis, state);
    return { status: "not_due", ...base };
  }
  if (!state || nowMs < state.nextRunAt) {
    return {
      status: "not_due",
      ...base,
    };
  }

  const progress: WarningProgress = { inspected: base, dispatchStarted: false };
  try {
    return await runOnboardingWarning(
      work,
      progress,
      markOnboardingReminderIneligible,
    );
  } catch (error) {
    // diagnostic-allow-silent: the failure handler logs the dispatch or retry outcome.
    return handleOnboardingWarningFailure(work, progress, state, error);
  }
}
