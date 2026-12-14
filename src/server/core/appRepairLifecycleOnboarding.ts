import { logDiagnostic } from "../../shared/diagnostics";
import type { RedditClient, RedisClient } from "../types";
import {
  clearDeferredLifecycleOnboarding,
  getDeferredLifecycleOnboarding,
  type AppRepairRecord,
} from "../data/highlightRepair";
import {
  getDeferredLifecycleReason,
  reconcileOnboardingForLifecycle,
} from "./onboardingLifecycle";

/** How long app repair keeps retrying a deferred lifecycle reconciliation. */
export const lifecycleOnboardingRetryWindowMs = 48 * 60 * 60 * 1000;

export type LifecycleOnboardingResume =
  "none" | "reconciled" | "deferred" | "exhausted";

/**
 * Runs an install/upgrade onboarding reconciliation that the trigger deferred
 * because another run held a lock (#209). The trigger is not redelivered, so
 * app repair, a durable due job, owns the retry. Contention keeps the
 * deferral; a thrown error propagates to app repair's retry; the window caps
 * both.
 */
export async function resumeDeferredLifecycleOnboarding({
  reddit,
  redis,
  record,
  nowMs,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  record: AppRepairRecord;
  nowMs: number;
}): Promise<LifecycleOnboardingResume> {
  const deferred = getDeferredLifecycleOnboarding(record);
  if (!deferred) return "none";
  const context = {
    workflow: "app_repair",
    phase: "lifecycle_onboarding",
    lifecycleSource: deferred.source,
    firstDeferredAt: deferred.deferredAt,
    deferredForMs: Math.max(0, nowMs - deferred.deferredAt),
    record: "R-S9-17",
  };
  if (nowMs - deferred.deferredAt >= lifecycleOnboardingRetryWindowMs) {
    logDiagnostic("error", "onboarding_lifecycle_reconciliation_exhausted", {
      ...context,
      reason: deferred.reason || "unknown",
      windowMs: lifecycleOnboardingRetryWindowMs,
    });
    await clearDeferredLifecycleOnboarding(redis, record);
    return "exhausted";
  }
  const result = await reconcileOnboardingForLifecycle(reddit, redis, {
    lifecycleSource: deferred.source,
    nowMs,
    allowOnboardingRearm: deferred.allowOnboardingRearm,
    repair: {
      reason: record.reason || "unknown",
      deferredReason: deferred.reason || "unknown",
    },
  });
  const busyReason = getDeferredLifecycleReason(result);
  if (busyReason) {
    logDiagnostic("info", "onboarding_lifecycle_reconciliation_deferred", {
      ...context,
      reason: busyReason,
    });
    return "deferred";
  }
  await clearDeferredLifecycleOnboarding(redis, record);
  logDiagnostic("info", "onboarding_lifecycle_reconciliation_resumed", {
    ...context,
    outcome: result.status,
    ...(result.status === "unchanged" ? { reason: result.reason } : {}),
  });
  return "reconciled";
}
