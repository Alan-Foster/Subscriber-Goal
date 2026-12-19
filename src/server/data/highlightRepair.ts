import { DevvitVersion } from "@devvit/shared-types/Version.js";
import type { RedisClient } from "../types";
import {
  createJobCodec,
  flagField,
  jobRecordFields,
  textField,
  timeField,
} from "../jobs/record";
import { updateJobRecord } from "../jobs/queue";

export const appRepairStateKey = "app_repair_community_highlights_v3_state";
export const appRepairLockKey = "app_repair_community_highlights_v3_lock";
export const recurringHighlightRepairIntervalMs = 6 * 60 * 60 * 1000;
export const appRepairVersion = "app_repair_community_highlights_v3";

const appRepairCodec = createJobCodec({
  ...jobRecordFields,
  scheduledAt: timeField,
  reason: textField,
  targetPostId: textField,
  flairBackfillTemplateId: textField,
  flairBackfillAfterPostId: textField,
  flairBackfillHadFailures: flagField,
  flairBackfillComplete: flagField,
  // An install/upgrade reconciliation deferred by another run's lock (#209).
  // Optional: records written before #350 have none and parse as not pending.
  lifecycleOnboardingSource: textField,
  lifecycleOnboardingRearm: flagField,
  lifecycleOnboardingReason: textField,
  lifecycleOnboardingDeferredAt: timeField,
  // The app version whose install/upgrade repair was scheduled (#522).
  // Optional: records written before #522 have none and are recovered once.
  lifecycleAppVersion: textField,
});

export const appRepairJob = {
  id: "app_repair",
  stateKey: appRepairStateKey,
  version: appRepairVersion,
  codec: appRepairCodec,
};

export type AppRepairRecord = ReturnType<typeof appRepairCodec.parse>;

export type DeferredLifecycleOnboarding = {
  source: "install" | "upgrade";
  allowOnboardingRearm: boolean;
  reason: string;
};

/**
 * Whether `running` is a later app version than the saved one. A version that
 * can't be parsed counts as later when it differs, so its repair isn't lost.
 */
export function isLaterAppVersion(
  running: string,
  saved: string | undefined,
): boolean {
  if (!saved) return true;
  try {
    return DevvitVersion.fromString(running).newerThan(
      DevvitVersion.fromString(saved),
    );
  } catch {
    // diagnostic-allow-silent: falls back to a plain comparison.
    return running !== saved;
  }
}

/** Returns whether the repair was scheduled, not skipped as already saved. */
export async function scheduleHighlightRepair(
  redis: RedisClient,
  {
    nowMs = Date.now(),
    delayMs = Math.floor(Math.random() * 60_000),
    force = false,
    reason = "lifecycle",
    targetPostId,
    lifecycleOnboarding,
    lifecycleAppVersion,
    onlyIfLaterVersion = false,
  }: {
    nowMs?: number;
    delayMs?: number;
    force?: boolean;
    reason?: string;
    targetPostId?: string;
    lifecycleOnboarding?: DeferredLifecycleOnboarding;
    /** Saved with the repair, so a later run can tell it was scheduled. */
    lifecycleAppVersion?: string | undefined;
    /** Skip unless `lifecycleAppVersion` is later than the saved version. */
    onlyIfLaterVersion?: boolean;
  } = {},
): Promise<boolean> {
  const requestedRunAt = nowMs + Math.max(0, delayMs);
  const previous = await updateJobRecord(redis, appRepairJob, (current) => {
    if (
      onlyIfLaterVersion &&
      lifecycleAppVersion &&
      !isLaterAppVersion(lifecycleAppVersion, current.lifecycleAppVersion)
    )
      return;
    const currentVersion = current.version === appRepairVersion;
    const restartingCompleted = currentVersion && current.status === "complete";
    if (currentVersion && !force && !restartingCompleted) return;

    const existingRunAt = current.nextRunAt;
    const nextRunAt =
      currentVersion && current.status === "pending" && existingRunAt != null
        ? Math.min(existingRunAt, requestedRunAt)
        : requestedRunAt;
    const preserveRetry = force && !restartingCompleted;
    return {
      version: appRepairVersion,
      status: "pending",
      attempts: preserveRetry ? (current.attempts ?? 0) : 0,
      nextRunAt: nextRunAt,
      scheduledAt:
        restartingCompleted || current.status === "processing"
          ? nowMs
          : (current.scheduledAt ?? nowMs),
      lastError: preserveRetry ? current.lastError || "" : "",
      reason,
      targetPostId:
        targetPostId ?? (restartingCompleted ? "" : current.targetPostId) ?? "",
      ...(lifecycleOnboarding
        ? deferredLifecycleFields(current, lifecycleOnboarding, nowMs)
        : {}),
      ...(lifecycleAppVersion ? { lifecycleAppVersion } : {}),
    };
  });
  return previous !== undefined;
}

/** The newest deferral wins; the first deferral time is kept for the cap. */
function deferredLifecycleFields(
  current: AppRepairRecord,
  deferred: DeferredLifecycleOnboarding,
  nowMs: number,
) {
  const pending = Boolean(current.lifecycleOnboardingSource);
  return {
    lifecycleOnboardingSource: deferred.source,
    lifecycleOnboardingRearm: deferred.allowOnboardingRearm,
    lifecycleOnboardingReason: deferred.reason,
    lifecycleOnboardingDeferredAt:
      pending && current.lifecycleOnboardingDeferredAt != null
        ? current.lifecycleOnboardingDeferredAt
        : nowMs,
  };
}

export function getDeferredLifecycleOnboarding(
  record: AppRepairRecord,
): (DeferredLifecycleOnboarding & { deferredAt: number }) | undefined {
  const source = record.lifecycleOnboardingSource;
  if (source !== "install" && source !== "upgrade") return;
  return {
    source,
    allowOnboardingRearm: record.lifecycleOnboardingRearm === true,
    reason: record.lifecycleOnboardingReason ?? "",
    deferredAt: record.lifecycleOnboardingDeferredAt ?? 0,
  };
}

/**
 * Clears a deferral once handled. A trigger that deferred again during this
 * run moved `scheduledAt`, so its deferral is kept for the next run.
 */
export async function clearDeferredLifecycleOnboarding(
  redis: RedisClient,
  claimed: AppRepairRecord,
): Promise<void> {
  await updateJobRecord(redis, appRepairJob, (current) => {
    if (
      !current.lifecycleOnboardingSource ||
      current.lifecycleOnboardingDeferredAt !==
        claimed.lifecycleOnboardingDeferredAt ||
      current.scheduledAt !== claimed.scheduledAt
    )
      return;
    return {
      lifecycleOnboardingSource: "",
      lifecycleOnboardingReason: "",
      lifecycleOnboardingDeferredAt: null,
    };
  });
}
