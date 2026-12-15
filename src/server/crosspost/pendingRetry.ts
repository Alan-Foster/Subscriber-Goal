import { getExponentialJobBackoffCap } from "../jobs/backoff";
import { reddit, redis } from "@devvit/web/server";
import { type ServerAppSettings } from "../settings";
import {
  type PendingCrosspost,
  removePendingCrosspost,
  upsertPendingCrosspost,
} from "../data/crosspostData";
import { recordPendingMirror } from "../data/crosspostActions";
import { crosspostMappingRetentionMs } from "../data/crosspostMappings";
import { logCrosspostEvent } from "../utils/crosspostLogs";
import { type LinkId } from "../types";
import {
  type CrosspostIngestionSummary,
  type CrosspostIngestionOptions,
} from "./summary";

const getNextRetryDelayMs = (
  attemptCount: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number => {
  return getExponentialJobBackoffCap(
    { baseMs: baseDelayMs, maxMs: maxDelayMs },
    attemptCount + 1,
  );
};

export const isRetryWindowExpired = (
  pending: PendingCrosspost,
  retryWindowMs: number,
  nowMs: number,
): boolean => nowMs - pending.firstSeenMs >= retryWindowMs;

export type PendingCrosspostRun = CrosspostIngestionOptions & {
  appSettings: ServerAppSettings;
  summary: CrosspostIngestionSummary;
  nowMs: number;
  retryWindowMs: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  hourlyHistoryKey: string;
  hourlyCreatedCount: number;
  appUserLookup?: ReturnType<typeof reddit.getAppUser>;
};

export async function scheduleRetry(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  reason: string,
  errorMessage?: string,
  options?: {
    createdCrosspostId?: LinkId;
    persistenceFailureReason?: string;
    forceReconciliation?: boolean;
    incrementReconciliation?: boolean;
  },
): Promise<void> {
  const {
    appSettings,
    nowMs,
    retryWindowMs,
    retryBaseDelayMs,
    retryMaxDelayMs,
    summary,
  } = run;
  const nextReconciliationAttemptCount =
    (pending.reconciliationAttemptCount ?? 0) +
    (options?.incrementReconciliation ? 1 : 0);
  const nextCreatedCrosspostId =
    options?.createdCrosspostId ?? pending.createdCrosspostId;
  const windowExpired = isRetryWindowExpired(pending, retryWindowMs, nowMs);
  // R-W7-01: an entry with a created crosspost is the only record of a live hub
  // post, so it outlasts the window until its mapping would be pruned anyway.
  if (
    nextCreatedCrosspostId &&
    isRetryWindowExpired(pending, crosspostMappingRetentionMs, nowMs)
  ) {
    await removePendingCrosspost(
      redis,
      appSettings.promoSubreddit,
      pending.revisionId,
    );
    summary.crosspostsSkipped += 1;
    logCrosspostEvent(
      {
        event: "crosspost_reconciliation_abandoned",
        sourcePostId: pending.postId,
        targetSubreddit: appSettings.promoSubreddit,
        crosspostId: nextCreatedCrosspostId,
        reason,
        revisionId: pending.revisionId,
        attemptCount: pending.attemptCount + 1,
        reconciliationAttemptCount: nextReconciliationAttemptCount,
        firstSeenMs: pending.firstSeenMs,
        ...(errorMessage ? { errorMessage } : {}),
      },
      "error",
    );
    return;
  }
  if (
    windowExpired &&
    !nextCreatedCrosspostId &&
    !reason.startsWith("delete_marker_")
  ) {
    await removePendingCrosspost(
      redis,
      appSettings.promoSubreddit,
      pending.revisionId,
    );
    summary.crosspostsSkipped += 1;
    logRetrySkip(
      pending,
      appSettings.promoSubreddit,
      `${reason}_retry_window_expired`,
      nextCreatedCrosspostId,
      nextReconciliationAttemptCount,
      options?.persistenceFailureReason,
      errorMessage,
    );
    return;
  }

  const nextDelayMs = windowExpired
    ? retryMaxDelayMs
    : getNextRetryDelayMs(
        pending.attemptCount,
        retryBaseDelayMs,
        retryMaxDelayMs,
      );
  await upsertPendingCrosspost(redis, appSettings.promoSubreddit, {
    ...pending,
    attemptCount: pending.attemptCount + 1,
    nextAttemptMs: nowMs + nextDelayMs,
    lastError: errorMessage ?? reason,
    status:
      options?.forceReconciliation || nextCreatedCrosspostId
        ? "crosspost_reconciliation_pending"
        : "crosspost_retrying",
    ...(nextCreatedCrosspostId
      ? { createdCrosspostId: nextCreatedCrosspostId }
      : {}),
    ...(options?.persistenceFailureReason
      ? { persistenceFailureReason: options.persistenceFailureReason }
      : pending.persistenceFailureReason
        ? { persistenceFailureReason: pending.persistenceFailureReason }
        : {}),
    ...(nextReconciliationAttemptCount > 0
      ? { reconciliationAttemptCount: nextReconciliationAttemptCount }
      : {}),
  });
  if (nextCreatedCrosspostId)
    await recordPendingMirror(redis, appSettings.promoSubreddit, pending);
  summary.crosspostsSkipped += 1;
  logRetrySkip(
    pending,
    appSettings.promoSubreddit,
    reason,
    nextCreatedCrosspostId,
    nextReconciliationAttemptCount,
    options?.persistenceFailureReason,
    errorMessage,
  );
  console.info(
    `[crosspost] crosspost_retrying: revisionId=${pending.revisionId} postId=${pending.postId} reason=${reason} attempt=${pending.attemptCount + 1} nextAttemptMs=${nowMs + nextDelayMs}`,
  );
}

function logRetrySkip(
  pending: PendingCrosspost,
  targetSubreddit: string,
  reason: string,
  nextCreatedCrosspostId: LinkId | undefined,
  nextReconciliationAttemptCount: number,
  persistenceFailureReason: string | undefined,
  errorMessage: string | undefined,
): void {
  logCrosspostEvent(
    {
      event: "crosspost_attempt_skipped",
      sourcePostId: pending.postId,
      targetSubreddit: targetSubreddit,
      reason,
      revisionId: pending.revisionId,
      ...(nextCreatedCrosspostId
        ? { crosspostId: nextCreatedCrosspostId }
        : {}),
      ...(nextReconciliationAttemptCount > 0
        ? { reconciliationAttemptCount: nextReconciliationAttemptCount }
        : {}),
      attemptCount: pending.attemptCount + 1,
      firstSeenMs: pending.firstSeenMs,
      ...(persistenceFailureReason
        ? { persistenceFailureReason: persistenceFailureReason }
        : {}),
      ...(errorMessage ? { errorMessage } : {}),
    },
    "warn",
  );
}

export async function markTerminalFailure(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  reason: string,
  errorMessage?: string,
): Promise<void> {
  const { appSettings, summary } = run;
  await removePendingCrosspost(
    redis,
    appSettings.promoSubreddit,
    pending.revisionId,
  );
  summary.crosspostsSkipped += 1;
  logCrosspostEvent(
    {
      event: "crosspost_attempt_skipped",
      sourcePostId: pending.postId,
      targetSubreddit: appSettings.promoSubreddit,
      reason,
      revisionId: pending.revisionId,
      ...(pending.createdCrosspostId
        ? { crosspostId: pending.createdCrosspostId }
        : {}),
      ...(pending.reconciliationAttemptCount
        ? { reconciliationAttemptCount: pending.reconciliationAttemptCount }
        : {}),
      ...(pending.persistenceFailureReason
        ? { persistenceFailureReason: pending.persistenceFailureReason }
        : {}),
      ...(errorMessage ? { errorMessage } : {}),
    },
    "warn",
  );
}
