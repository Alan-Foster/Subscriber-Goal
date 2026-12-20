import {
  parseOnboardingState,
  saveOnboardingState,
  type OnboardingSubscriberGoalState,
  type OnboardingSubscriberGoalSummary,
  readOnboardingGoalState,
} from "./onboardingGoalState";
import {
  findPendingLegacyOnboardingWork,
  parseStateNumber,
  type LegacyMigration,
} from "./onboardingLegacyState";
import {
  hasOnboardingGoalFields,
  migrateOnboardingWarning,
  onboardingSubscriberGoalStateKey,
  onboardingSubscriberGoalVersion,
  onboardingSubscriberGoalLockKey,
  onboardingSubscriberGoalLockTtlMs,
  readOnboardingWarningFields,
} from "./onboardingState";
import { logDiagnostic } from "../../shared/diagnostics";
import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import {
  onboardingGoalBaseDelayMs,
  onboardingGoalStaggerMaxMinutes,
  onboardingGoalStaggerMinMinutes,
} from "./onboardingConfig";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
  type CommunityGoalMutationLease,
} from "./communityGoalMutation";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { type OnboardingLifecycleSource, emptySummary } from "./goalDiscovery";
import { nextRunAfterWarning } from "./onboardingUnknownWarning";
import {
  logOnboardingLockBusy,
  logOnboardingPaused,
} from "./onboardingDecisionLogs";
import {
  mutateGoalTerminalOrSchedule,
  handleOnboardingCreationFailure,
} from "./onboardingGoalFailure";
import {
  type OnboardingCreationProgress,
  runOnboardingCreation,
} from "./onboardingGoalCreation";

export {
  getOnboardingEligibility,
  type OnboardingIneligibilityReason,
} from "./onboardingEligibility";

export {
  onboardingSubscriberGoalVersion,
  onboardingSubscriberGoalStateKey,
  onboardingSubscriberGoalLockKey,
  onboardingSubscriberGoalLockTtlMs,
} from "./onboardingState";

export {
  onboardingGoalBaseDelayMs,
  onboardingGoalStaggerMaxMinutes,
  onboardingGoalStaggerMinMinutes,
  onboardingMinimumSubscriberCount,
} from "./onboardingConfig";

export {
  type OnboardingSubscriberGoalState,
  type OnboardingSubscriberGoalSummary,
  isExpectedCompletedReplacement,
  getOnboardingSubscriberGoalState,
  saveOnboardingState,
} from "./onboardingGoalState";

export {
  markOnboardingSubscriberGoalExisting,
  markOnboardingSubscriberGoalExistingNotHighlighted,
  markOnboardingSubscriberGoalCompleted,
  markOnboardingSubscriberGoalIneligible,
  markOnboardingSubscriberGoalCancelled,
} from "./onboardingGoalMarks";

export { onboardingTinySubscriberThreshold } from "./onboardingGoalCreation";

export {
  onboardingMaxAttempts,
  selectOnboardingRetryDelayMs,
} from "./onboardingGoalFailure";

/** Checked at every onboarding side-effect boundary so a hotfix can pause armed work. */
export const AUTOMATIC_ONBOARDING_ENABLED = true;

export async function initializeOnboardingSubscriberGoal(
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
  if (!automationEnabled) {
    logGoalInitializationSkipped("automation_disabled", lifecycleSource);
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
    logGoalInitializationSkipped("initialization_lock_busy", lifecycleSource);
    return;
  }
  try {
    if (!(await migrateOnboardingWarning(redis, nowMs))) return;
    const rawState = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    const existing = parseOnboardingState(rawState);
    if (existing) {
      logGoalInitializationSkipped(
        "existing_state_preserved",
        lifecycleSource,
        existing,
      );
      return;
    }
    // A non-empty state that cannot be parsed may represent partially written
    // legacy work. Fail closed instead of arming a second workflow over it.
    if (hasOnboardingGoalFields(rawState)) {
      logDiagnostic("warn", "onboarding_goal_initialization_skipped", {
        workflow: "onboarding_subscriber_goal",
        phase: "initialize",
        lifecycleSource,
        reason: "unparseable_nonempty_state",
        rawFieldCount: Object.keys(rawState).length,
      });
      return;
    }
    const warning = await readOnboardingWarningFields(redis, rawState);
    const migration = await findPendingLegacyOnboardingWork(redis);
    const warningArmedAt = parseStateNumber(warning.armedAt);
    if (migrationOnly && !migration && warningArmedAt === undefined) {
      logGoalInitializationSkipped(
        "migration_only_without_pending_work",
        lifecycleSource,
      );
      return;
    }
    const state = buildInitialOnboardingGoal(
      lifecycleSource,
      nowMs,
      migration,
      warning,
    );
    await saveOnboardingState(redis, state);
    logDiagnostic("info", "onboarding_goal_initialized", {
      workflow: "onboarding_subscriber_goal",
      phase: "initialize",
      lifecycleSource: state.lifecycleSource,
      stateStatus: state.status,
      creationStaggerMinutes: state.creationStaggerMinutes,
      operationId: state.operationId,
      migratedFromVersion: state.migratedFromVersion ?? "none",
      version: state.version,
    });
  } finally {
    if (lockToken)
      await releaseRedisLock(redis, onboardingSubscriberGoalLockKey, lockToken);
  }
}

function buildInitialOnboardingGoal(
  lifecycleSource: OnboardingLifecycleSource,
  nowMs: number,
  migration: LegacyMigration | undefined,
  warning: Record<string, string>,
): OnboardingSubscriberGoalState {
  const warningArmedAt = parseStateNumber(warning.armedAt);
  const warningSentAt =
    warning.result === "sent" ? parseStateNumber(warning.sentAt) : undefined;
  const creationStaggerMinutes = selectOnboardingGoalStaggerMinutes();
  const armedAt = migration?.armedAt ?? warningArmedAt ?? nowMs;
  const reminderSentAt = migration?.reminderSentAt ?? warningSentAt;
  return {
    version: onboardingSubscriberGoalVersion,
    status: reminderSentAt ? "pending" : "awaiting_warning",
    armedAt,
    lifecycleSource: migration?.lifecycleSource ?? lifecycleSource,
    creationStaggerMinutes,
    operationId:
      migration?.operationId ??
      `onboarding:${onboardingSubscriberGoalVersion}:${armedAt}`,
    ...(migration
      ? {
          migratedFromVersion: migration.version,
          legacyAttempts: migration.attempts,
        }
      : {}),
    ...(reminderSentAt
      ? {
          reminderSentAt: reminderSentAt,
          nextRunAt:
            Math.max(nowMs, reminderSentAt + onboardingGoalBaseDelayMs) +
            creationStaggerMinutes * 60 * 1000,
        }
      : {}),
    // R-W5-21: an unknown warning delivery never resends the warning, but
    // the goal is still created after the usual delay.
    ...(migration?.deliveryUnknown ||
    warning.status === "dispatching" ||
    warning.result === "delivery_unknown"
      ? unknownWarningSchedule(warning, creationStaggerMinutes, nowMs)
      : {}),
  };
}

function unknownWarningSchedule(
  warning: Record<string, string>,
  creationStaggerMinutes: number,
  nowMs: number,
) {
  const anchorMs = parseStateNumber(warning.completedAt) ?? nowMs;
  return {
    status: "pending" as const,
    reminderSentAt: anchorMs,
    nextRunAt: nextRunAfterWarning(anchorMs, creationStaggerMinutes, nowMs),
  };
}

function logGoalInitializationSkipped(
  reason: string,
  lifecycleSource: OnboardingLifecycleSource,
  state?: OnboardingSubscriberGoalState,
): void {
  logDiagnostic("info", "onboarding_goal_initialization_skipped", {
    workflow: "onboarding_subscriber_goal",
    phase: "initialize",
    lifecycleSource,
    reason,
    goalState: state?.status ?? "none",
    goalResult: state?.resultStatus ?? "none",
    operationId: state?.operationId ?? "none",
    nextRunAt: state?.nextRunAt ?? "none",
    nextRunAtIso:
      state?.nextRunAt === undefined
        ? "none"
        : new Date(state.nextRunAt).toISOString(),
  });
}

export function selectOnboardingGoalStaggerMinutes(
  randomValue = Math.random(),
): number {
  const normalized = Math.min(Math.max(randomValue, 0), 1 - Number.EPSILON);
  return (
    Math.floor(
      normalized *
        (onboardingGoalStaggerMaxMinutes - onboardingGoalStaggerMinMinutes + 1),
    ) + onboardingGoalStaggerMinMinutes
  );
}

export async function scheduleOnboardingSubscriberGoalAfterWarning(
  redis: RedisClient,
  sentAt: number,
  workflowLockHeld = false,
  warning?: Record<string, string>,
  floorNowMs?: number,
): Promise<OnboardingSubscriberGoalState | undefined> {
  let scheduledState: OnboardingSubscriberGoalState | undefined;
  await mutateGoalTerminalOrSchedule(
    redis,
    sentAt,
    (state) => {
      if (state.status !== "awaiting_warning") return state;
      const {
        startedAt: _startedAt,
        errorMessage: _errorMessage,
        ...rest
      } = state;
      scheduledState = {
        ...rest,
        status: "pending",
        reminderSentAt: sentAt,
        nextRunAt:
          floorNowMs === undefined
            ? sentAt +
              onboardingGoalBaseDelayMs +
              state.creationStaggerMinutes * 60 * 1000
            : nextRunAfterWarning(
                sentAt,
                state.creationStaggerMinutes,
                floorNowMs,
              ),
      };
      return scheduledState;
    },
    workflowLockHeld,
    warning,
  );
  if (scheduledState && !warning)
    logOnboardingGoalScheduled(scheduledState, sentAt);
  return scheduledState;
}

export function logOnboardingGoalScheduled(
  scheduledState: OnboardingSubscriberGoalState,
  sentAt: number,
): void {
  logDiagnostic("info", "onboarding_goal_scheduled", {
    workflow: "onboarding_subscriber_goal",
    phase: "schedule_after_modmail",
    lifecycleSource: scheduledState.lifecycleSource,
    operationId: scheduledState.operationId,
    reminderSentAt: sentAt,
    baseDelayMs: onboardingGoalBaseDelayMs,
    creationStaggerMinutes: scheduledState.creationStaggerMinutes,
    nextRunAt: scheduledState.nextRunAt,
    nextRunAtIso: new Date(scheduledState.nextRunAt!).toISOString(),
  });
}

export async function processDueOnboardingSubscriberGoal({
  reddit,
  redis,
  appSettings,
  nowMs = Date.now(),
  automationEnabled = AUTOMATIC_ONBOARDING_ENABLED,
  canStart,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  nowMs?: number;
  automationEnabled?: boolean;
  canStart?: (() => boolean) | undefined;
}): Promise<OnboardingSubscriberGoalSummary> {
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
          logOnboardingLockBusy(
            "onboarding_subscriber_goal",
            "onboarding_lock",
          );
          return { status: "not_due", ...emptySummary() };
        }
        try {
          return await processDueOnboardingSubscriberGoalUnderLease({
            reddit,
            redis,
            appSettings,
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
          );
        }
      },
      undefined,
      undefined,
      "onboarding_subscriber_goal",
    );
  } catch (error) {
    if (error instanceof CommunityGoalMutationInProgressError) {
      logOnboardingLockBusy("onboarding_subscriber_goal", "community_lease");
      return { status: "not_due", ...emptySummary() };
    }
    throw error;
  }
}

async function processDueOnboardingSubscriberGoalUnderLease({
  reddit,
  redis,
  appSettings,
  nowMs = Date.now(),
  automationEnabled = AUTOMATIC_ONBOARDING_ENABLED,
  canStart,
  mutationLease,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  nowMs?: number;
  automationEnabled?: boolean;
  canStart?: (() => boolean) | undefined;
  mutationLease: CommunityGoalMutationLease;
}): Promise<OnboardingSubscriberGoalSummary> {
  const base = emptySummary();
  if (!(await migrateOnboardingWarning(redis, nowMs)))
    return { status: "not_due", ...base };
  await initializeOnboardingSubscriberGoal(redis, {
    nowMs,
    lifecycleSource: "recovery",
    automationEnabled,
    workflowLockHeld: true,
  });
  const loaded = await readOnboardingGoalState(redis);
  let state = loaded.state;
  if (loaded.malformed) {
    return {
      status: "failed",
      stateFailureReason: "state_unparseable",
      ...base,
    };
  }
  if (!state) return { status: "not_due", ...base };
  if (state.status === "complete") {
    return {
      status: "complete",
      ...base,
      ...(state.postId ? { postId: state.postId } : {}),
      lifecycleSource: state.lifecycleSource,
      ...(state.existingSource ? { existingSource: state.existingSource } : {}),
      ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
      creationStaggerMinutes: state.creationStaggerMinutes,
      ...(state.eligibilitySubscriberCount !== undefined
        ? { eligibilitySubscriberCount: state.eligibilitySubscriberCount }
        : {}),
    };
  }
  if (!automationEnabled) {
    if (state.pausedAt === undefined)
      logOnboardingPaused("onboarding_subscriber_goal", "due_check");
    await saveOnboardingState(redis, {
      ...state,
      pausedAt: state.pausedAt ?? nowMs,
    });
    return { status: "paused", ...base };
  }
  if (state.pausedAt !== undefined) {
    const resumeAt = nowMs + selectOnboardingGoalStaggerMinutes() * 60 * 1000;
    const { pausedAt: _pausedAt, ...unpausedState } = state;
    state = {
      ...unpausedState,
      ...(state.status === "pending" || state.status === "processing"
        ? {
            status: "pending" as const,
            nextRunAt: Math.max(state.nextRunAt ?? 0, resumeAt),
          }
        : {}),
    };
    await saveOnboardingState(redis, state);
    return { status: "not_due", ...base };
  }
  if (
    state.status === "awaiting_warning" ||
    state.nextRunAt === undefined ||
    nowMs < state.nextRunAt
  ) {
    return { status: "not_due", ...base };
  }

  const work = {
    reddit,
    redis,
    appSettings,
    nowMs,
    automationEnabled,
    canStart,
    mutationLease,
  };
  const progress: OnboardingCreationProgress = {
    inspected: base,
    activeState: state,
    creationAttempted: false,
    creationFinished: false,
    notificationLanguage: undefined,
  };
  try {
    return await runOnboardingCreation(work, progress);
  } catch (error) {
    // diagnostic-allow-silent: the failure handler logs the replay or retry outcome.
    return handleOnboardingCreationFailure(work, progress, error);
  }
}
