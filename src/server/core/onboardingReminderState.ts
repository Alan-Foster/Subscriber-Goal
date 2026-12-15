import type { RedisClient } from "../types";
import { logOnboardingEnded } from "./onboardingDecisionLogs";
import type {
  OnboardingDetectionDiagnostics,
  OnboardingExistingSource,
  OnboardingLifecycleSource,
} from "./goalDiscovery";
import {
  isOnboardingIneligibilityReason,
  type OnboardingIneligibilityReason,
} from "./onboardingEligibility";
import {
  onboardingSubscriberGoalStateKey,
  onboardingWarningFields,
} from "./onboardingState";

export const onboardingReminderVersion = "onboarding_reminder_v3";

type OnboardingReminderStatus =
  "pending" | "processing" | "dispatching" | "complete";
export type OnboardingReminderResult =
  | "sent"
  | "existing"
  | "existing_not_highlighted"
  | "ineligible"
  | "failed"
  | "cancelled_permission"
  | "delivery_unknown"
  | "retry_exhausted"
  | "replacement_scheduled"
  | "replacement_created"
  | "replacement_retrying"
  | "replacement_exhausted"
  | "completed_auto_disabled"
  | "completed_no_recovery";

export type OnboardingReminderState = {
  version: typeof onboardingReminderVersion;
  status: OnboardingReminderStatus;
  nextRunAt: number;
  armedAt: number;
  lifecycleSource: OnboardingLifecycleSource;
  reminderStaggerMinutes: number;
  sentAt?: number;
  migratedFromVersion?: string;
  legacyAttempts?: number;
  eligibilitySubscriberCount?: number;
  ineligibilityReason?: OnboardingIneligibilityReason;
  startedAt?: number;
  completedAt?: number;
  postId?: string;
  existingSource?: OnboardingExistingSource;
  result?: OnboardingReminderResult;
  errorMessage?: string;
  attempts?: number;
  pausedAt?: number;
  dispatchToken?: string;
};

export type OnboardingReminderSummary = OnboardingDetectionDiagnostics & {
  status:
    | "not_due"
    | "sent"
    | "existing"
    | "ineligible"
    | "cancelled"
    | "paused"
    | "failed"
    | "complete";
  postId?: string;
  existingSource?: OnboardingExistingSource;
  errorMessage?: string;
  eligibilitySubscriberCount?: number;
};

export type OnboardingReminderMessage = {
  subject: string;
  bodyMarkdown: string;
};

export function parseOnboardingReminderState(
  raw: Record<string, string>,
): OnboardingReminderState | undefined {
  const nextRunAt = Number(raw.nextRunAt);
  const armedAt = Number(raw.armedAt);
  const reminderStaggerMinutes = Number(raw.reminderStaggerMinutes);
  if (
    raw.version !== onboardingReminderVersion ||
    !["pending", "processing", "dispatching", "complete"].includes(
      raw.status ?? "",
    ) ||
    !Number.isFinite(nextRunAt) ||
    !Number.isFinite(armedAt) ||
    !Number.isInteger(reminderStaggerMinutes) ||
    reminderStaggerMinutes < 0
  ) {
    return undefined;
  }
  return {
    version: onboardingReminderVersion,
    status: raw.status as OnboardingReminderStatus,
    nextRunAt,
    armedAt,
    lifecycleSource:
      raw.lifecycleSource === "install" ||
      raw.lifecycleSource === "upgrade" ||
      raw.lifecycleSource === "recovery"
        ? raw.lifecycleSource
        : "unknown",
    reminderStaggerMinutes,
    ...parseWarningLegacyMetadata(raw),
    ...(raw.postId ? { postId: raw.postId } : {}),
    ...(isExistingSource(raw.existingSource)
      ? { existingSource: raw.existingSource }
      : {}),
    ...(isResult(raw.result) ? { result: raw.result } : {}),
    ...(raw.errorMessage ? { errorMessage: raw.errorMessage } : {}),
    ...(raw.eligibilitySubscriberCount &&
    Number.isFinite(Number(raw.eligibilitySubscriberCount))
      ? { eligibilitySubscriberCount: Number(raw.eligibilitySubscriberCount) }
      : {}),
    ...(isOnboardingIneligibilityReason(raw.ineligibilityReason)
      ? { ineligibilityReason: raw.ineligibilityReason }
      : {}),
    ...(raw.attempts && Number.isFinite(Number(raw.attempts))
      ? { attempts: Number(raw.attempts) }
      : {}),
    ...(raw.pausedAt && Number.isFinite(Number(raw.pausedAt))
      ? { pausedAt: Number(raw.pausedAt) }
      : {}),
    ...(raw.dispatchToken ? { dispatchToken: raw.dispatchToken } : {}),
  };
}

function parseWarningLegacyMetadata(
  raw: Record<string, string>,
): Partial<OnboardingReminderState> {
  return {
    ...(raw.sentAt && Number.isFinite(Number(raw.sentAt))
      ? { sentAt: Number(raw.sentAt) }
      : {}),
    ...(raw.migratedFromVersion
      ? { migratedFromVersion: raw.migratedFromVersion }
      : {}),
    ...(raw.legacyAttempts && Number.isFinite(Number(raw.legacyAttempts))
      ? { legacyAttempts: Number(raw.legacyAttempts) }
      : {}),
    ...(raw.startedAt && Number.isFinite(Number(raw.startedAt))
      ? { startedAt: Number(raw.startedAt) }
      : {}),
    ...(raw.completedAt && Number.isFinite(Number(raw.completedAt))
      ? { completedAt: Number(raw.completedAt) }
      : {}),
  };
}

function isExistingSource(
  value: string | undefined,
): value is OnboardingExistingSource {
  return (
    value === "registered" ||
    value === "tracked" ||
    value === "queued" ||
    value === "persisted" ||
    value === "highlighted" ||
    value === "search" ||
    value === "recent"
  );
}

function isResult(
  value: string | undefined,
): value is OnboardingReminderResult {
  return (
    value === "sent" ||
    value === "existing" ||
    value === "existing_not_highlighted" ||
    value === "ineligible" ||
    value === "failed" ||
    value === "cancelled_permission" ||
    value === "delivery_unknown" ||
    value === "retry_exhausted" ||
    value === "replacement_scheduled" ||
    value === "replacement_created" ||
    value === "replacement_retrying" ||
    value === "replacement_exhausted" ||
    value === "completed_auto_disabled" ||
    value === "completed_no_recovery"
  );
}

export function serializeOnboardingReminderState(
  state: OnboardingReminderState,
): Record<string, string> {
  return {
    version: state.version,
    status: state.status,
    nextRunAt: String(state.nextRunAt),
    armedAt: String(state.armedAt),
    lifecycleSource: state.lifecycleSource,
    reminderStaggerMinutes: String(state.reminderStaggerMinutes),
    sentAt: String(state.sentAt ?? ""),
    migratedFromVersion: state.migratedFromVersion ?? "",
    legacyAttempts: String(state.legacyAttempts ?? ""),
    eligibilitySubscriberCount: String(state.eligibilitySubscriberCount ?? ""),
    ineligibilityReason: state.ineligibilityReason ?? "",
    startedAt: String(state.startedAt ?? 0),
    completedAt: String(state.completedAt ?? 0),
    postId: state.postId ?? "",
    existingSource: state.existingSource ?? "",
    result: state.result ?? "",
    errorMessage: state.errorMessage ?? "",
    attempts: String(state.attempts ?? 0),
    pausedAt: String(state.pausedAt ?? ""),
    dispatchToken: state.dispatchToken ?? "",
  };
}

export async function saveOnboardingReminderState(
  redis: RedisClient,
  state: OnboardingReminderState,
): Promise<void> {
  await redis.hSet(
    onboardingSubscriberGoalStateKey,
    onboardingWarningFields(serializeOnboardingReminderState(state)),
  );
  logOnboardingEnded("onboarding_reminder", state);
}
