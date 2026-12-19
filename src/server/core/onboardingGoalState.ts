import {
  type OnboardingIneligibilityReason,
  isOnboardingIneligibilityReason,
} from "./onboardingEligibility";
import {
  hasOnboardingGoalFields,
  onboardingWarningFields,
  onboardingSubscriberGoalStateKey,
  onboardingSubscriberGoalVersion,
} from "./onboardingState";
import { resetAutomaticGoalPrerequisiteRetry } from "./automaticGoalRetry";
import { logDiagnosticOnce } from "../../shared/diagnostics";
import { logOnboardingEnded } from "./onboardingDecisionLogs";
import {
  parseOnboardingReminderState,
  type OnboardingReminderState,
} from "./onboardingReminderState";
import type { RedisClient } from "../types";
import type {
  OnboardingLifecycleSource,
  OnboardingExistingSource,
} from "./goalDiscovery";
import {
  parseLifecycleSource,
  parseStateNumber,
} from "./onboardingLegacyState";

type OnboardingStatus =
  "awaiting_warning" | "pending" | "processing" | "complete";

type OnboardingResultStatus = "created" | "existing" | "ineligible" | "failed";

type ExtendedOnboardingResultStatus =
  | OnboardingResultStatus
  | "cancelled_permission"
  | "delivery_unknown"
  | "retry_exhausted"
  | "created_not_highlighted"
  | "existing_not_highlighted"
  | "replacement_scheduled"
  | "replacement_created"
  | "replacement_retrying"
  | "replacement_exhausted"
  | "completed_auto_disabled"
  | "completed_no_recovery"
  | "submission_reconciliation_pending"
  | "submission_reconciliation_exhausted"
  | "inconsistent_state";

export type OnboardingSubscriberGoalState = {
  version: typeof onboardingSubscriberGoalVersion;
  status: OnboardingStatus;
  nextRunAt?: number;
  armedAt: number;
  lifecycleSource: OnboardingLifecycleSource;
  creationStaggerMinutes: number;
  reminderSentAt?: number;
  operationId: string;
  migratedFromVersion?: string;
  legacyAttempts?: number;
  eligibilitySubscriberCount?: number;
  ineligibilityReason?: OnboardingIneligibilityReason;
  startedAt?: number;
  completedAt?: number;
  postId?: string;
  existingSource?: OnboardingExistingSource;
  resultStatus?: ExtendedOnboardingResultStatus;
  errorMessage?: string;
  attempts?: number;
  pausedAt?: number;
  intent?: "missing_goal" | "orphaned_completed_goal";
  replacementSourcePostId?: string;
  pausedForAccountRecovery?: boolean;
};

export type OnboardingSubscriberGoalSummary = {
  status:
    | "not_due"
    | "created"
    | "existing"
    | "ineligible"
    | "cancelled"
    | "paused"
    | "failed"
    | "complete";
  registeredInspected: number;
  trackedInspected: number;
  queuedInspected: number;
  persistedInspected: number;
  highlightedInspected: number;
  searchInspected: number;
  recentInspected: number;
  validated: number;
  stalePruned: number;
  failed: number;
  postId?: string;
  existingSource?: OnboardingExistingSource;
  lifecycleSource?: OnboardingLifecycleSource;
  creationStaggerMinutes?: number;
  eligibilitySubscriberCount?: number;
  errorMessage?: string;
  stateFailureReason?:
    "state_unparseable" | "state_missing_on_reload" | "state_read_failed";
};

export function isExpectedCompletedReplacement(
  state: OnboardingSubscriberGoalState | undefined,
  postId: string | undefined,
): boolean {
  return Boolean(
    state &&
    state.intent === "orphaned_completed_goal" &&
    state.replacementSourcePostId &&
    state.replacementSourcePostId === postId,
  );
}

export function parseOnboardingState(
  raw: Record<string, string>,
): OnboardingSubscriberGoalState | undefined {
  const status = raw.status;
  const nextRunAt = raw.nextRunAt ? parseStateNumber(raw.nextRunAt) : undefined;
  const armedAt = parseStateNumber(raw.armedAt);
  const creationStaggerMinutes = parseStateNumber(raw.creationStaggerMinutes);
  if (
    raw.version !== onboardingSubscriberGoalVersion ||
    (status !== "awaiting_warning" &&
      status !== "pending" &&
      status !== "processing" &&
      status !== "complete") ||
    armedAt === undefined ||
    creationStaggerMinutes === undefined ||
    !Number.isInteger(creationStaggerMinutes) ||
    creationStaggerMinutes < 0 ||
    !raw.operationId ||
    ((status === "pending" || status === "processing") &&
      nextRunAt === undefined)
  ) {
    return undefined;
  }
  const state: OnboardingSubscriberGoalState = {
    version: onboardingSubscriberGoalVersion,
    status,
    armedAt,
    creationStaggerMinutes,
    operationId: raw.operationId,
    lifecycleSource: parseLifecycleSource(raw.lifecycleSource),
  };
  if (nextRunAt !== undefined) state.nextRunAt = nextRunAt;
  parseOnboardingGoalMetadata(state, raw);
  parseOnboardingGoalResult(state, raw);
  return state;
}

function parseOnboardingGoalMetadata(
  state: OnboardingSubscriberGoalState,
  raw: Record<string, string>,
): void {
  const reminderSentAt = parseStateNumber(raw.reminderSentAt);
  if (reminderSentAt !== undefined) state.reminderSentAt = reminderSentAt;
  if (raw.migratedFromVersion) {
    state.migratedFromVersion = raw.migratedFromVersion;
  }
  const legacyAttempts = parseStateNumber(raw.legacyAttempts);
  if (legacyAttempts !== undefined) state.legacyAttempts = legacyAttempts;
  const eligibilitySubscriberCount = raw.eligibilitySubscriberCount
    ? parseStateNumber(raw.eligibilitySubscriberCount)
    : undefined;
  if (eligibilitySubscriberCount !== undefined) {
    state.eligibilitySubscriberCount = eligibilitySubscriberCount;
  }
  if (isOnboardingIneligibilityReason(raw.ineligibilityReason)) {
    state.ineligibilityReason = raw.ineligibilityReason;
  }
  const startedAt = parseStateNumber(raw.startedAt);
  const completedAt = parseStateNumber(raw.completedAt);
  if (startedAt !== undefined) state.startedAt = startedAt;
  if (completedAt !== undefined) state.completedAt = completedAt;
  if (raw.postId) state.postId = raw.postId;
  if (raw.errorMessage) state.errorMessage = raw.errorMessage;
  const attempts = parseStateNumber(raw.attempts);
  if (attempts !== undefined) state.attempts = attempts;
  const pausedAt = parseStateNumber(raw.pausedAt);
  if (pausedAt !== undefined) state.pausedAt = pausedAt;
  if (
    raw.intent === "missing_goal" ||
    raw.intent === "orphaned_completed_goal"
  ) {
    state.intent = raw.intent;
  }
  if (raw.replacementSourcePostId) {
    state.replacementSourcePostId = raw.replacementSourcePostId;
  }
  if (raw.pausedForAccountRecovery === "true") {
    state.pausedForAccountRecovery = true;
  }
}

function parseOnboardingGoalResult(
  state: OnboardingSubscriberGoalState,
  raw: Record<string, string>,
): void {
  if (
    raw.resultStatus === "created" ||
    raw.resultStatus === "existing" ||
    raw.resultStatus === "ineligible" ||
    raw.resultStatus === "failed" ||
    raw.resultStatus === "cancelled_permission" ||
    raw.resultStatus === "delivery_unknown" ||
    raw.resultStatus === "retry_exhausted" ||
    raw.resultStatus === "created_not_highlighted" ||
    raw.resultStatus === "existing_not_highlighted" ||
    raw.resultStatus === "replacement_scheduled" ||
    raw.resultStatus === "replacement_created" ||
    raw.resultStatus === "replacement_retrying" ||
    raw.resultStatus === "replacement_exhausted" ||
    raw.resultStatus === "completed_auto_disabled" ||
    raw.resultStatus === "completed_no_recovery" ||
    raw.resultStatus === "submission_reconciliation_pending" ||
    raw.resultStatus === "submission_reconciliation_exhausted" ||
    raw.resultStatus === "inconsistent_state"
  ) {
    state.resultStatus = raw.resultStatus;
  } else if (raw.resultStatus === "created_not_pinned") {
    state.resultStatus = "created_not_highlighted";
  } else if (raw.resultStatus === "existing_not_pinned") {
    state.resultStatus = "existing_not_highlighted";
  }
  parseOnboardingExistingSource(state, raw.existingSource);
}

function parseOnboardingExistingSource(
  state: OnboardingSubscriberGoalState,
  source: string | undefined,
): void {
  if (
    source === "registered" ||
    source === "tracked" ||
    source === "queued" ||
    source === "persisted" ||
    source === "highlighted" ||
    source === "search" ||
    source === "recent"
  ) {
    state.existingSource = source;
  } else if (source === "pinned") {
    state.existingSource = "highlighted";
  }
}

export function serializeOnboardingState(
  state: OnboardingSubscriberGoalState,
): Record<string, string> {
  return {
    version: state.version,
    status: state.status,
    nextRunAt: String(state.nextRunAt ?? ""),
    armedAt: String(state.armedAt),
    lifecycleSource: state.lifecycleSource,
    creationStaggerMinutes: String(state.creationStaggerMinutes),
    reminderSentAt: String(state.reminderSentAt ?? ""),
    operationId: state.operationId,
    migratedFromVersion: state.migratedFromVersion ?? "",
    legacyAttempts: String(state.legacyAttempts ?? ""),
    eligibilitySubscriberCount: String(state.eligibilitySubscriberCount ?? ""),
    ineligibilityReason: state.ineligibilityReason ?? "",
    startedAt: String(state.startedAt ?? 0),
    completedAt: String(state.completedAt ?? 0),
    postId: state.postId ?? "",
    existingSource: state.existingSource ?? "",
    resultStatus: state.resultStatus ?? "",
    errorMessage: state.errorMessage ?? "",
    intent: state.intent ?? "",
    replacementSourcePostId: state.replacementSourcePostId ?? "",
    pausedForAccountRecovery: String(state.pausedForAccountRecovery ?? false),
    attempts: String(state.attempts ?? 0),
    pausedAt: String(state.pausedAt ?? ""),
  };
}

export async function getOnboardingSubscriberGoalState(
  redis: RedisClient,
): Promise<OnboardingSubscriberGoalState | undefined> {
  return (await readOnboardingGoalState(redis)).state;
}

export async function readOnboardingGoalState(redis: RedisClient): Promise<{
  state: OnboardingSubscriberGoalState | undefined;
  malformed: boolean;
}> {
  const raw = await redis.hGetAll(onboardingSubscriberGoalStateKey);
  const state = parseOnboardingState(raw);
  const malformed = !state && hasOnboardingGoalFields(raw);
  if (malformed) {
    logDiagnosticOnce("onboarding_state", "warn", "stored_state_conflict", {
      workflow: "onboarding_subscriber_goal",
      phase: "state_parse",
      stateStatus: raw.status ?? "missing",
      stateVersion: raw.version ?? "missing",
      record: "R-W5-02",
    });
  }
  return { state, malformed };
}

/**
 * R-W5-11 log context. `subscriberCount` is a count this run already read
 * (not stored). `previous` is the state this save replaces: an ending that
 * repeats it unchanged prints nothing.
 */
export type OnboardingEndingContext = {
  subscriberCount?: number | undefined;
  previous?: {
    goal: OnboardingSubscriberGoalState | undefined;
    reminder: OnboardingReminderState | undefined;
  };
};

export async function saveOnboardingState(
  redis: RedisClient,
  state: OnboardingSubscriberGoalState,
  warning?: Record<string, string>,
  context: OnboardingEndingContext = {},
): Promise<void> {
  await redis.hSet(onboardingSubscriberGoalStateKey, {
    ...serializeOnboardingState(state),
    ...(warning ? onboardingWarningFields(warning) : {}),
  });
  logSavedOnboardingEnding(state, warning, context);
  if (state.status === "complete")
    await resetAutomaticGoalPrerequisiteRetry(redis, state.operationId);
}

// R-W5-11: one line per save. When the goal and its warning end together,
// the goal's line covers both.
function logSavedOnboardingEnding(
  state: OnboardingSubscriberGoalState,
  warning: Record<string, string> | undefined,
  { subscriberCount, previous }: OnboardingEndingContext,
): void {
  const goalRepeated =
    previous?.goal?.status === "complete" &&
    previous.goal.resultStatus === state.resultStatus &&
    previous.goal.postId === state.postId &&
    previous.goal.operationId === state.operationId;
  if (
    !goalRepeated &&
    logOnboardingEnded("onboarding_subscriber_goal", {
      ...state,
      result: state.resultStatus,
      eligibilitySubscriberCount:
        state.eligibilitySubscriberCount ?? subscriberCount,
    })
  )
    return;
  if (!warning) return;
  const reminder = parseOnboardingReminderState(warning);
  if (
    goalRepeated &&
    previous?.reminder?.status === "complete" &&
    previous.reminder.result === reminder?.result &&
    previous.reminder.postId === reminder?.postId
  )
    return;
  logSavedReminderEnding(warning, state.operationId);
}

/** R-W5-11: a warning saved without the goal state prints its own ending. */
export function logSavedReminderEnding(
  warning: Record<string, string>,
  operationId?: string,
): void {
  const reminder = parseOnboardingReminderState(warning);
  if (reminder)
    logOnboardingEnded("onboarding_reminder", {
      ...reminder,
      ...(operationId ? { operationId } : {}),
    });
}
