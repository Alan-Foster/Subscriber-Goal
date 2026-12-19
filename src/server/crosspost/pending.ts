import { classifyPostLookupError } from "../core/postRetirement";
import { reddit, redis } from "@devvit/web/server";
import { formatSubscriberCount } from "../../shared/numberFormat";
import {
  type PendingCrosspost,
  completeCrosspostDeletionMarkerReplay,
  getCorrespondingPost,
  hasCrosspostDeletionMarker,
  hasCrosspost,
  removePendingCrosspost,
  scheduleCrosspostDeletionMarker,
  storeCorrespondingPost,
  upsertPendingCrosspost,
} from "../data/crosspostData";
import { recordPendingMirror } from "../data/crosspostActions";
import { logCrosspostEvent, toErrorMessage } from "../utils/crosspostLogs";
import { isLinkId, type LinkId } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import { getPostAvailability } from "../utils/postStatus";
import { isNsfwOrUnknown } from "../utils/subredditSafety";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import {
  crosspostCreateInFlightTtlMs,
  finalizeCrosspostPersistenceAtomic,
  hasSourceCreateCooldown,
  setSourceCreateCooldown,
  getCrosspostCreateInFlightKey,
  isSourceCreateInFlight,
  recordCrosspostCreation,
} from "./bookkeeping";
import { isCrosspostMirrorGone } from "./mirrorLookup";
import { reconcileConflictingMirrorIds } from "./mirrorConflict";
import {
  isRetryWindowExpired,
  markTerminalFailure,
  scheduleRetry,
  type PendingCrosspostRun,
} from "./pendingRetry";

const crosspostTargetDuplicateScanLimit = 25;

const isPermanentCrosspostError = (errorMessage: string): boolean =>
  /(OVER18_SUBREDDIT_CROSSPOST|SUBREDDIT_NOEXIST|INVALID_SUBREDDIT|FORBIDDEN|NOT_ALLOWED|INVALID_CROSSPOST_THING|root_post_id|link that isn't working|is private|must be a moderator|doesn't allow crossposts|does not allow crossposts)/i.test(
    errorMessage,
  );

// R-S9-11/R-S9-20: only an answer that names this post and says it is gone
// counts. S1/S10 mean "unavailable" (D13) and generic "not found" text can come
// from Redis or another resource; both stay retryable.
export const isMissingSourcePostError = (
  error: unknown,
  sourcePostId: string,
): boolean => classifyPostLookupError(error, sourcePostId).status === "missing";

const normalizeTimestampMs = (value: number): number =>
  // Devvit may return timestamps in either seconds or milliseconds.
  value < 1_000_000_000_000 ? value * 1000 : value;

const getPostCreatedAtMs = (post: {
  createdAt?: Date | string | number;
}): number => {
  const rawCreatedAt = post.createdAt;
  if (rawCreatedAt instanceof Date) {
    return rawCreatedAt.getTime();
  }
  if (typeof rawCreatedAt === "number") {
    // Devvit may return timestamps in either seconds or milliseconds.
    return rawCreatedAt < 1_000_000_000_000
      ? rawCreatedAt * 1000
      : rawCreatedAt;
  }
  if (typeof rawCreatedAt === "string") {
    const parsed = Date.parse(rawCreatedAt);
    return Number.isNaN(parsed) ? NaN : parsed;
  }
  return NaN;
};

async function findExistingTargetCrosspost(
  sourcePostId: LinkId,
  targetSubreddit: string,
): Promise<LinkId | undefined | "unknown"> {
  try {
    const sourceBase36 = sourcePostId.slice(3).toLowerCase();
    const posts = await reddit
      .getNewPosts({
        subredditName: targetSubreddit,
        limit: crosspostTargetDuplicateScanLimit,
      })
      .get(crosspostTargetDuplicateScanLimit);

    for (const post of posts) {
      const normalizedUrl = (post.url ?? "").toLowerCase();
      const haystack =
        `${normalizedUrl}\n${post.title ?? ""}\n${post.body ?? ""}`.toLowerCase();
      const urlReferencesSource = normalizedUrl.includes(
        `/comments/${sourceBase36}/`,
      );
      if (
        (haystack.includes(sourcePostId.toLowerCase()) ||
          urlReferencesSource) &&
        isLinkId(post.id)
      ) {
        return post.id;
      }
    }
  } catch (error) {
    logDiagnostic(
      "warn",
      "crosspost_phase_failed",
      {
        workflow: "crosspost",
        phase: "existing_target_detection",
        postId: sourcePostId,
      },
      error,
    );
    // A failed scan is not "no crosspost exists" (03B, R-W7-02).
    return "unknown";
  }
  return undefined;
}

type SourcePost = Awaited<ReturnType<typeof reddit.getPostById>>;

export async function processPendingCrossposts(
  duePendingCrossposts: PendingCrosspost[],
  run: PendingCrosspostRun,
): Promise<void> {
  const reconciliationFirstPending = duePendingCrossposts.filter(
    (pending) =>
      pending.status === "crosspost_reconciliation_pending" ||
      Boolean(pending.createdCrosspostId),
  );
  const normalPending = duePendingCrossposts.filter(
    (pending) =>
      pending.status !== "crosspost_reconciliation_pending" &&
      !pending.createdCrosspostId,
  );

  for (const pending of [...reconciliationFirstPending, ...normalPending]) {
    await processPendingCrosspost(run, pending);
  }
}

async function processPendingCrosspost(
  run: PendingCrosspostRun,
  duePending: PendingCrosspost,
): Promise<void> {
  const { appSettings, summary } = run;
  // Gains createdCrosspostId as soon as a hub post is known, so the fallback
  // retry below can't write the entry back without it.
  let pending = duePending;
  let createAttempted = false;
  let sourceSubredditIsNsfwOrUnknown = false;
  let sourceCreateLock: string | undefined;
  const sourceCreateLockKey = getCrosspostCreateInFlightKey(pending.postId);
  try {
    if (await handOffDeletedSource(run, pending)) return;
    if (pending.createdCrosspostId) {
      // R-W7-01: the hub post already exists, so the limits on creating one
      // must not keep its mapping from being written.
      await finishSavedCrosspost(run, pending, pending.createdCrosspostId);
      return;
    }
    if (!(await shouldProcessPendingRevision(run, pending))) return;
    const post = await loadFreshSourcePost(run, pending);
    if (!post) return;
    const sourceSubredditInfo = await reddit.getSubredditInfoById(
      post.subredditId,
    );
    sourceSubredditIsNsfwOrUnknown = isNsfwOrUnknown(
      sourceSubredditInfo.isNsfw,
    );
    if (sourceSubredditIsNsfwOrUnknown) {
      await markTerminalFailure(run, pending, "source_subreddit_nsfw");
      return;
    }
    if (await hasCrosspost(redis, pending.postId)) {
      await removePendingCrosspost(
        redis,
        appSettings.promoSubreddit,
        pending.revisionId,
      );
      summary.crosspostsSkipped += 1;
      logCrosspostEvent({
        event: "crosspost_attempt_skipped",
        sourcePostId: pending.postId,
        targetSubreddit: appSettings.promoSubreddit,
        reason: "already_mapped",
        revisionId: pending.revisionId,
      });
      return;
    }
    if (await hasSourceCreateCooldown(redis, pending.postId)) {
      summary.crosspostsSkippedBySourceCooldown += 1;
      await scheduleRetry(run, pending, "source_post_recently_crossposted");
      return;
    }
    const existingCrosspostId = await findExistingTargetCrosspost(
      pending.postId,
      appSettings.promoSubreddit,
    );
    if (existingCrosspostId === "unknown") {
      summary.crosspostsFailed += 1;
      await scheduleRetry(run, pending, "existing_target_detection_failed");
      return;
    }
    if (existingCrosspostId) {
      const detected = pending;
      pending = { ...pending, createdCrosspostId: existingCrosspostId };
      await reconcilePendingCrosspost(run, detected, existingCrosspostId);
      return;
    }
    if (post.nsfw === true) {
      await markTerminalFailure(run, pending, "source_post_nsfw");
      return;
    }
    if (getPostAvailability(post).status !== "active") {
      await markTerminalFailure(run, pending, "source_post_unavailable");
      return;
    }

    if (!(await hasEligibleSourceAuthor(run, pending, post))) return;
    sourceCreateLock = await acquireRedisLock(
      redis,
      sourceCreateLockKey,
      crosspostCreateInFlightTtlMs,
    );
    if (!sourceCreateLock) {
      summary.crosspostsSkippedByInFlight += 1;
      await scheduleRetry(run, pending, "source_create_inflight");
      return;
    }
    // R-W7-06: from here on a hub post may exist without a mapping.
    await recordPendingMirror(redis, appSettings.promoSubreddit, pending);
    createAttempted = true;
    const crosspostId = await createCrosspost(
      run,
      pending,
      post,
      sourceSubredditInfo,
    );
    pending = { ...pending, createdCrosspostId: crosspostId as LinkId };
    await persistCreatedCrosspost(run, pending, crosspostId);
  } catch (e) {
    const errorMessage = toErrorMessage(e);
    logCrosspostEvent(
      {
        event: "crosspost_attempt_failed",
        sourcePostId: pending.postId,
        targetSubreddit: appSettings.promoSubreddit,
        reason: "crosspost_processing_failed",
        revisionId: pending.revisionId,
        attemptCount: pending.attemptCount + 1,
        firstSeenMs: pending.firstSeenMs,
        errorMessage,
      },
      "error",
    );
    const permanentFailure = isPermanentCrosspostError(errorMessage);
    const missingSourcePost = isMissingSourcePostError(e, pending.postId);
    if (
      !pending.createdCrosspostId &&
      (permanentFailure || sourceSubredditIsNsfwOrUnknown || missingSourcePost)
    ) {
      const terminalReason = getTerminalReason(
        errorMessage,
        sourceSubredditIsNsfwOrUnknown,
        missingSourcePost,
      );
      // A create Reddit refused is a failed crosspost; a source that was
      // ruled out before the create isn't.
      if (createAttempted) summary.crosspostsFailed += 1;
      await markTerminalFailure(run, pending, terminalReason, errorMessage);
      return;
    }

    summary.crosspostsFailed += 1;
    await retryFailedAttempt(run, duePending, pending, errorMessage);
  } finally {
    if (sourceCreateLock) {
      await releaseRedisLock(redis, sourceCreateLockKey, sourceCreateLock, {
        event: "crosspost_cleanup_failed",
        context: {
          workflow: "crosspost",
          phase: "source_create_lock_release",
          postId: pending.postId,
        },
      });
    }
  }
}

function getTerminalReason(
  errorMessage: string,
  sourceSubredditIsNsfwOrUnknown: boolean,
  missingSourcePost: boolean,
): string {
  if (sourceSubredditIsNsfwOrUnknown) return "source_subreddit_nsfw";
  if (missingSourcePost) return "source_post_missing";
  return /INVALID_CROSSPOST_THING|root_post_id|link that isn't working/i.test(
    errorMessage,
  )
    ? "source_not_crosspostable"
    : "target_policy_reject_or_denied";
}

// `pending` is `duePending` plus the hub post's ID, if this run learned one.
async function retryFailedAttempt(
  run: PendingCrosspostRun,
  duePending: PendingCrosspost,
  pending: PendingCrosspost,
  errorMessage: string,
): Promise<void> {
  const reason = "crosspost_attempt_failed";
  try {
    await scheduleRetry(run, pending, reason, errorMessage);
  } catch (retryError) {
    if (pending === duePending) throw retryError;
    // The hub post's ID can't be saved. Keep the retry itself, so the hub scan
    // can still find the post before anything new is created.
    logDiagnostic(
      "error",
      "crosspost_phase_failed",
      {
        workflow: "crosspost",
        phase: "saved_mirror_id_retry",
        postId: pending.postId,
        mirrorPostId: pending.createdCrosspostId,
      },
      retryError,
    );
    await scheduleRetry(run, duePending, reason, errorMessage);
  }
}

// A deleted source never gets a new mirror. Returns true when the pending
// entry was ended or deferred because of the deletion.
async function handOffDeletedSource(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
): Promise<boolean> {
  if (!(await hasCrosspostDeletionMarker(redis, pending.postId))) return false;
  const mappedId = await getCorrespondingPost(redis, pending.postId);
  if (
    pending.createdCrosspostId &&
    mappedId &&
    isLinkId(mappedId) &&
    mappedId !== pending.createdCrosspostId
  ) {
    // Deletion finds one mirror at a time, through the mapping. Keep this one
    // until the mapped mirror is deleted and its mapping removed.
    await scheduleRetry(run, pending, "deletion_waiting_for_mapped_mirror");
    return true;
  }
  const knownMirrorId = pending.createdCrosspostId ?? mappedId;
  if (knownMirrorId && isLinkId(knownMirrorId)) {
    await handOffMirrorToDeletion(run, pending, knownMirrorId);
    return true;
  }
  if (await isSourceCreateInFlight(redis, pending.postId)) {
    await scheduleRetry(run, pending, "source_delete_create_inflight");
    return true;
  }
  await removePendingCrosspost(
    redis,
    run.appSettings.promoSubreddit,
    pending.revisionId,
  );
  await completeCrosspostDeletionMarkerReplay(redis, pending.postId);
  recordDeletionMarkerSkip(run, pending);
  return true;
}

async function handOffMirrorToDeletion(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  mirrorId: LinkId,
): Promise<void> {
  await storeCorrespondingPost(redis, pending.postId, mirrorId);
  await scheduleCrosspostDeletionMarker(redis, pending.postId, run.nowMs);
  await removePendingCrosspost(
    redis,
    run.appSettings.promoSubreddit,
    pending.revisionId,
  );
  recordDeletionMarkerSkip(run, pending, mirrorId);
}

function recordDeletionMarkerSkip(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  mirrorId?: LinkId,
): void {
  run.summary.crosspostsSkipped += 1;
  logCrosspostEvent({
    event: "crosspost_attempt_skipped",
    sourcePostId: pending.postId,
    targetSubreddit: run.appSettings.promoSubreddit,
    reason: "deletion_marker_pending",
    revisionId: pending.revisionId,
    ...(mirrorId ? { crosspostId: mirrorId } : {}),
  });
}

// Writes the mapping for a hub post that was created earlier. If the source is
// already mapped to another hub post, this entry is the only pointer to the
// saved one, so it ends only once Reddit confirms one of the two is gone.
async function finishSavedCrosspost(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  savedId: LinkId,
): Promise<void> {
  const mappedId = await getCorrespondingPost(redis, pending.postId);
  if (!mappedId || !isLinkId(mappedId)) {
    await reconcilePendingCrosspost(run, pending, savedId);
    return;
  }
  let skipReason: string =
    mappedId === savedId ? "already_mapped" : "saved_mirror_gone";
  if (mappedId !== savedId && !(await isCrosspostMirrorGone(savedId))) {
    if (await isCrosspostMirrorGone(mappedId)) {
      await reconcilePendingCrosspost(run, pending, savedId);
      return;
    }
    const conflict = await reconcileConflictingMirrorIds(
      reddit,
      redis,
      run.appSettings.promoSubreddit,
      pending.postId,
      mappedId,
      savedId,
    );
    if (conflict.status !== "reconciled") {
      await scheduleRetry(run, pending, "already_mapped_to_other_mirror");
      return;
    }
    skipReason = "duplicate_mirror_reconciled";
  }
  await removePendingCrosspost(
    redis,
    run.appSettings.promoSubreddit,
    pending.revisionId,
  );
  run.summary.crosspostsSkipped += 1;
  logCrosspostEvent({
    event: "crosspost_attempt_skipped",
    sourcePostId: pending.postId,
    targetSubreddit: run.appSettings.promoSubreddit,
    crosspostId: savedId,
    reason: skipReason,
    revisionId: pending.revisionId,
  });
}

async function shouldProcessPendingRevision(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
): Promise<boolean> {
  const {
    summary,
    nowMs,
    revisionFreshnessWindowMs,
    maxCrosspostsPerRun,
    maxCrosspostsPerHour,
  } = run;
  const revisionDateMs = pending.revisionDateMs;
  if (typeof revisionDateMs !== "number" || !Number.isFinite(revisionDateMs)) {
    console.info(
      `[crosspost] revision freshness check: revisionId=${pending.revisionId} sourcePostId=${pending.postId} revisionDateMs=unknown nowMs=${nowMs} revisionFreshnessWindowMs=${revisionFreshnessWindowMs} result=unknown`,
    );
    await scheduleRetry(run, pending, "revision_age_unknown");
    return false;
  }
  const normalizedRevisionDateMs = normalizeTimestampMs(revisionDateMs);
  const revisionAgeMs = nowMs - normalizedRevisionDateMs;
  if (revisionAgeMs > revisionFreshnessWindowMs) {
    console.info(
      `[crosspost] revision freshness check: revisionId=${pending.revisionId} sourcePostId=${pending.postId} revisionDateMs=${revisionDateMs} normalizedRevisionDateMs=${normalizedRevisionDateMs} revisionAgeMs=${revisionAgeMs} nowMs=${nowMs} revisionFreshnessWindowMs=${revisionFreshnessWindowMs} result=stale`,
    );
    await scheduleRetry(run, pending, "revision_too_old");
    return false;
  }
  if (summary.crosspostsCreatedThisRun >= maxCrosspostsPerRun) {
    summary.crosspostsBlockedByRunCap += 1;
    await scheduleRetry(run, pending, "crosspost_cap_per_run_reached");
    return false;
  }
  if (run.hourlyCreatedCount >= maxCrosspostsPerHour) {
    summary.crosspostsBlockedByHourlyCap += 1;
    await scheduleRetry(run, pending, "crosspost_cap_hourly_reached");
    return false;
  }
  return true;
}

async function loadFreshSourcePost(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
): Promise<SourcePost | undefined> {
  const { sourcePostFreshnessWindowMs } = run;
  const post = await reddit.getPostById(pending.postId);
  if (!post) {
    await markTerminalFailure(run, pending, "source_post_missing");
    return;
  }
  const createdAtMs = getPostCreatedAtMs(post);
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) {
    console.info(
      `[crosspost] source post freshness check: revisionId=${pending.revisionId} sourcePostId=${pending.postId} createdAtMs=unknown sourcePostFreshnessWindowMs=${sourcePostFreshnessWindowMs} result=unknown`,
    );
    await scheduleRetry(run, pending, "source_post_age_unknown");
    return;
  }
  const postAgeMs = Date.now() - createdAtMs;
  if (postAgeMs > sourcePostFreshnessWindowMs) {
    console.info(
      `[crosspost] source post freshness check: revisionId=${pending.revisionId} sourcePostId=${pending.postId} createdAtMs=${createdAtMs} postAgeMs=${postAgeMs} sourcePostFreshnessWindowMs=${sourcePostFreshnessWindowMs} result=stale`,
    );
    await scheduleRetry(run, pending, "source_post_too_old");
    return;
  }
  return post;
}

async function hasEligibleSourceAuthor(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  post: SourcePost,
): Promise<boolean> {
  let appUserId: string | undefined;
  try {
    appUserId = (await (run.appUserLookup ??= reddit.getAppUser()))?.id;
  } catch (error) {
    logDiagnostic(
      "warn",
      "crosspost_source_author_lookup_failed",
      {
        workflow: "crosspost",
        postId: pending.postId,
      },
      error,
    );
  }
  if (!appUserId) {
    await scheduleRetry(run, pending, "source_author_lookup_failed");
    return false;
  }
  if (post.authorId !== appUserId) {
    await markTerminalFailure(run, pending, "source_post_non_app_author");
    return false;
  }
  return true;
}

async function reconcilePendingCrosspost(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  reconciliationCrosspostId: LinkId,
): Promise<void> {
  const { appSettings, summary, nowMs } = run;
  logCrosspostEvent({
    event: "crosspost_reconciliation_started",
    sourcePostId: pending.postId,
    targetSubreddit: appSettings.promoSubreddit,
    crosspostId: reconciliationCrosspostId,
    reason: pending.createdCrosspostId
      ? "reconcile_from_saved_crosspost_id"
      : "reconcile_from_existing_detection",
    revisionId: pending.revisionId,
    ...(pending.reconciliationAttemptCount
      ? { reconciliationAttemptCount: pending.reconciliationAttemptCount }
      : {}),
  });
  try {
    if (await hasCrosspostDeletionMarker(redis, pending.postId)) {
      await handOffMirrorToDeletion(run, pending, reconciliationCrosspostId);
      return;
    }
    await finalizeCrosspostPersistenceAtomic({
      redisClient: redis,
      targetSubreddit: appSettings.promoSubreddit,
      sourcePostId: pending.postId,
      crosspostId: reconciliationCrosspostId,
      revisionId: pending.revisionId,
    });
    if (await hasCrosspostDeletionMarker(redis, pending.postId)) {
      try {
        await scheduleCrosspostDeletionMarker(redis, pending.postId, nowMs);
      } catch (handoffError) {
        await upsertPendingCrosspost(redis, appSettings.promoSubreddit, {
          ...pending,
          createdCrosspostId: reconciliationCrosspostId,
          nextAttemptMs: nowMs,
          status: "crosspost_reconciliation_pending",
          lastError: toErrorMessage(handoffError),
        });
        throw handoffError;
      }
    }
    summary.crosspostsSkipped += 1;
    summary.crosspostsSkippedByExistingDetection += 1;
    logCrosspostEvent({
      event: "crosspost_reconciliation_succeeded",
      sourcePostId: pending.postId,
      targetSubreddit: appSettings.promoSubreddit,
      crosspostId: reconciliationCrosspostId,
      reason: "reconciliation_mapping_backfilled",
      revisionId: pending.revisionId,
      ...(pending.reconciliationAttemptCount
        ? { reconciliationAttemptCount: pending.reconciliationAttemptCount }
        : {}),
    });
    return;
  } catch (reconcileError) {
    const reconcileErrorMessage = toErrorMessage(reconcileError);
    summary.crosspostsFailed += 1;
    logCrosspostEvent(
      {
        event: "crosspost_reconciliation_failed",
        sourcePostId: pending.postId,
        targetSubreddit: appSettings.promoSubreddit,
        crosspostId: reconciliationCrosspostId,
        reason: "reconciliation_finalize_failed",
        revisionId: pending.revisionId,
        ...(pending.reconciliationAttemptCount
          ? {
              reconciliationAttemptCount:
                pending.reconciliationAttemptCount + 1,
            }
          : { reconciliationAttemptCount: 1 }),
        attemptCount: pending.attemptCount + 1,
        firstSeenMs: pending.firstSeenMs,
        errorMessage: reconcileErrorMessage,
      },
      isRetryWindowExpired(pending, run.retryWindowMs, nowMs)
        ? "error"
        : "warn",
    );
    await scheduleRetry(
      run,
      pending,
      "crosspost_reconciliation_failed",
      reconcileErrorMessage,
      {
        createdCrosspostId: reconciliationCrosspostId,
        forceReconciliation: true,
        incrementReconciliation: true,
      },
    );
    return;
  }
}

async function createCrosspost(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  post: SourcePost,
  sourceSubredditInfo: Awaited<ReturnType<typeof reddit.getSubredditInfoById>>,
): Promise<string> {
  const { appSettings, nowMs } = run;
  logCrosspostEvent({
    event: "crosspost_attempt_started",
    sourcePostId: pending.postId,
    targetSubreddit: appSettings.promoSubreddit,
    reason: "dispatch_new_post",
    revisionId: pending.revisionId,
  });

  let crosspostId: string;
  try {
    const crosspost = await reddit.crosspost({
      subredditName: appSettings.promoSubreddit,
      title: translate(
        (sourceSubredditInfo as { language?: unknown }).language,
        "outbound.crosspost.titleV2",
        {
          subredditName: post.subredditName,
          goal: formatSubscriberCount(pending.goal),
        },
      ),
      postId: post.id,
      nsfw: post.nsfw ?? sourceSubredditInfo.isNsfw,
    });
    crosspostId = crosspost.id;
  } catch (error) {
    logCrosspostEvent(
      {
        event: "crosspost_attempt_failed",
        sourcePostId: pending.postId,
        targetSubreddit: appSettings.promoSubreddit,
        reason: "dispatch_new_post",
        revisionId: pending.revisionId,
        attemptCount: pending.attemptCount + 1,
        firstSeenMs: pending.firstSeenMs,
        errorMessage: toErrorMessage(error),
      },
      "error",
    );
    throw error;
  }
  logCrosspostEvent({
    event: "crosspost_attempt_succeeded",
    sourcePostId: pending.postId,
    targetSubreddit: appSettings.promoSubreddit,
    crosspostId,
    reason: "crosspost_succeeded",
    revisionId: pending.revisionId,
  });

  // The hub post exists now, so a failure from here on must not lose its ID:
  // persistCreatedCrosspost maps it and checks the deletion marker again.
  try {
    if (await hasCrosspostDeletionMarker(redis, pending.postId)) {
      await upsertPendingCrosspost(redis, appSettings.promoSubreddit, {
        ...pending,
        createdCrosspostId: crosspostId as LinkId,
        nextAttemptMs: nowMs,
        status: "crosspost_reconciliation_pending",
        lastError: null,
      });
      await storeCorrespondingPost(redis, pending.postId, crosspostId);
      await scheduleCrosspostDeletionMarker(redis, pending.postId, nowMs);
    }
  } catch (handoffError) {
    logDiagnostic(
      "warn",
      "crosspost_phase_failed",
      {
        workflow: "crosspost",
        phase: "created_mirror_deletion_handoff",
        postId: pending.postId,
      },
      handoffError,
    );
  }

  try {
    await setSourceCreateCooldown(redis, pending.postId);
  } catch (cooldownError) {
    logDiagnostic(
      "warn",
      "crosspost_phase_failed",
      {
        workflow: "crosspost",
        phase: "source_create_cooldown",
        postId: pending.postId,
      },
      cooldownError,
    );
  }
  return crosspostId;
}

async function persistCreatedCrosspost(
  run: PendingCrosspostRun,
  pending: PendingCrosspost,
  crosspostId: string,
): Promise<void> {
  const { appSettings, summary, nowMs, hourlyHistoryKey } = run;
  try {
    await finalizeCrosspostPersistenceAtomic({
      redisClient: redis,
      targetSubreddit: appSettings.promoSubreddit,
      sourcePostId: pending.postId,
      crosspostId: crosspostId as LinkId,
      revisionId: pending.revisionId,
    });
    if (await hasCrosspostDeletionMarker(redis, pending.postId)) {
      try {
        await scheduleCrosspostDeletionMarker(redis, pending.postId, nowMs);
      } catch (handoffError) {
        await upsertPendingCrosspost(redis, appSettings.promoSubreddit, {
          ...pending,
          createdCrosspostId: crosspostId as LinkId,
          nextAttemptMs: nowMs,
          status: "crosspost_reconciliation_pending",
          lastError: toErrorMessage(handoffError),
        });
        throw handoffError;
      }
    }
    summary.crosspostsCreated += 1;
    summary.crosspostsCreatedThisRun += 1;
    run.hourlyCreatedCount += 1;
    await recordCrosspostCreation(
      redis,
      hourlyHistoryKey,
      pending.revisionId,
      Date.now(),
    );
  } catch (finalizeError) {
    const finalizeErrorMessage = toErrorMessage(finalizeError);
    summary.crosspostPersistenceFailedAfterCreate += 1;
    logCrosspostEvent(
      {
        event: "crosspost_finalize_transaction_failed",
        sourcePostId: pending.postId,
        targetSubreddit: appSettings.promoSubreddit,
        crosspostId,
        reason: "crosspost_finalize_transaction_failed",
        revisionId: pending.revisionId,
        errorMessage: finalizeErrorMessage,
      },
      "error",
    );
    await scheduleRetry(
      run,
      pending,
      "crosspost_persistence_failed_after_create",
      finalizeErrorMessage,
      {
        createdCrosspostId: crosspostId as LinkId,
        persistenceFailureReason: "crosspost_finalize_transaction_failed",
        forceReconciliation: true,
        incrementReconciliation: true,
      },
    );
    logCrosspostEvent(
      {
        event: "crosspost_persistence_failed_after_create",
        sourcePostId: pending.postId,
        targetSubreddit: appSettings.promoSubreddit,
        crosspostId,
        reason: "crosspost_persistence_failed_after_create",
        revisionId: pending.revisionId,
        errorMessage: finalizeErrorMessage,
      },
      "error",
    );
  }
}
