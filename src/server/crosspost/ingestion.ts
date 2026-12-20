import { redis } from "@devvit/web/server";
import { type ServerAppSettings } from "../settings";
import {
  completeCrosspostDeletionMarkerReplay,
  recordCrosspostDeletionReplayFailure,
  getPendingCrosspost,
  getCorrespondingPost,
  listDuePendingCrossposts,
  listDueCrosspostDeletionMarkers,
  removeCorrespondingPost,
  scheduleCrosspostDeletionMarker,
  storeProcessedRevision,
  upsertPendingCrosspost,
} from "../data/crosspostData";
import {
  backfillPendingMirrors,
  clearMirrorRemoval,
} from "../data/crosspostActions";
import { logCrosspostEvent, toErrorMessage } from "../utils/crosspostLogs";
import { isLinkId, type LinkId } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  crosspostHourlyCreationHistoryKeyPrefix,
  toNormalizedSubredditName,
  isSourceCreateInFlight,
  getCurrentHourlyCrosspostCount,
} from "./bookkeeping";
import {
  type CrosspostIngestionSummary,
  emptySummary,
  type CrosspostIngestionOptions,
} from "./summary";
import {
  type NewPostEvent,
  getNewPosts,
  getNewPostActions,
} from "./wikiRevisions";
import { createAppAccountLookup } from "./revisionAuthor";
import { processPendingCrossposts } from "./pending";
import { mirrorPostActions } from "./moderation";
import { lookupCrosspostMirror } from "./mirrorLookup";

const getCrosspostRetryWindowMs = (appSettings: ServerAppSettings): number => {
  const minutes =
    Number.isFinite(appSettings.crosspostRetryWindowMinutes) &&
    appSettings.crosspostRetryWindowMinutes > 0
      ? Math.floor(appSettings.crosspostRetryWindowMinutes)
      : 1440;
  return minutes * 60 * 1000;
};

const getCrosspostRetryBaseDelayMs = (
  appSettings: ServerAppSettings,
): number => {
  const seconds =
    Number.isFinite(appSettings.crosspostRetryBaseDelaySeconds) &&
    appSettings.crosspostRetryBaseDelaySeconds > 0
      ? Math.floor(appSettings.crosspostRetryBaseDelaySeconds)
      : 60;
  return seconds * 1000;
};

const getCrosspostRetryMaxDelayMs = (
  appSettings: ServerAppSettings,
): number => {
  const minutes =
    Number.isFinite(appSettings.crosspostRetryMaxDelayMinutes) &&
    appSettings.crosspostRetryMaxDelayMinutes > 0
      ? Math.floor(appSettings.crosspostRetryMaxDelayMinutes)
      : 30;
  return minutes * 60 * 1000;
};

const getCrosspostPendingBatchSize = (
  appSettings: ServerAppSettings,
): number =>
  Number.isFinite(appSettings.crosspostPendingBatchSize) &&
  appSettings.crosspostPendingBatchSize > 0
    ? Math.floor(appSettings.crosspostPendingBatchSize)
    : 25;

export async function updateFromWikis(
  appSettings: ServerAppSettings,
  options: CrosspostIngestionOptions,
): Promise<CrosspostIngestionSummary> {
  const summary = emptySummary();
  const fetchErrors: string[] = [];
  let fetchFailureCount = 0;
  let fetchSuccessCount = 0;
  const nowMs = Date.now();
  const hourlyHistoryKey = `${crosspostHourlyCreationHistoryKeyPrefix}:${toNormalizedSubredditName(
    appSettings.promoSubreddit,
  )}`;
  const hourlyCreatedCount = await getCurrentHourlyCrosspostCount(
    redis,
    hourlyHistoryKey,
    nowMs,
  );
  const retryWindowMs = getCrosspostRetryWindowMs(appSettings);
  const retryBaseDelayMs = getCrosspostRetryBaseDelayMs(appSettings);
  const retryMaxDelayMs = getCrosspostRetryMaxDelayMs(appSettings);
  const pendingBatchSize = getCrosspostPendingBatchSize(appSettings);
  await replayDeletionMarkers(
    appSettings,
    summary,
    nowMs,
    pendingBatchSize,
    retryBaseDelayMs,
    retryWindowMs,
  );
  const wikiOptions = {
    nowMs,
    getAppAccountId: createAppAccountLookup(),
    ...(options.wikiDeadlineMs === undefined
      ? {}
      : { deadlineMs: options.wikiDeadlineMs }),
  };
  const newPostBatch = await getNewPosts(appSettings, {
    ...wikiOptions,
    // An older revision can't be crossposted anymore.
    maxAgeMs: options.revisionFreshnessWindowMs,
  });
  summary.revisionsFetched += newPostBatch.revisionsFetched;
  if (newPostBatch.ok) {
    fetchSuccessCount += 1;
  } else {
    fetchFailureCount += 1;
    if (newPostBatch.errorMessage) {
      fetchErrors.push(`post:${newPostBatch.errorMessage}`);
    }
  }

  const newPostIds = newPostBatch.events;
  summary.newPostsSeen = newPostIds.length;
  if (await enqueueNewPosts(appSettings, summary, nowMs, newPostIds))
    await newPostBatch.commit();
  const duePendingCrossposts = await listDuePendingCrossposts(
    redis,
    appSettings.promoSubreddit,
    { nowMs, limit: pendingBatchSize },
  );
  await processPendingCrossposts(duePendingCrossposts, {
    appSettings,
    ...options,
    summary,
    nowMs,
    retryWindowMs,
    retryBaseDelayMs,
    retryMaxDelayMs,
    hourlyHistoryKey,
    hourlyCreatedCount,
  });
  const pendingMirrorsKnown = await backfillPendingMirrors(
    redis,
    appSettings.promoSubreddit,
  );
  const actionBatches = await Promise.all([
    getNewPostActions(appSettings, "remove", wikiOptions),
    getNewPostActions(appSettings, "approve", wikiOptions),
    getNewPostActions(appSettings, "delete", wikiOptions),
  ]);
  const postActions = actionBatches.flatMap((batch) => batch.events);
  for (const batch of actionBatches) {
    summary.revisionsFetched += batch.revisionsFetched;
    if (batch.ok) {
      fetchSuccessCount += 1;
    } else {
      fetchFailureCount += 1;
      if (batch.errorMessage) {
        fetchErrors.push(batch.errorMessage);
      }
    }
  }

  const unhandled = await mirrorPostActions(
    {
      appSettings,
      summary,
      nowMs,
      batchSize: pendingBatchSize,
      retryWindowMs,
      retryBaseDelayMs,
      retryMaxDelayMs,
      pendingMirrorsKnown,
    },
    postActions,
  );
  for (const batch of actionBatches) {
    if (!batch.events.some(({ revisionId }) => unhandled.has(revisionId)))
      await batch.commit();
  }

  if (fetchFailureCount > 0 && fetchSuccessCount === 0) {
    summary.status = "failed";
  } else if (
    fetchFailureCount > 0 ||
    summary.crosspostsFailed > 0 ||
    summary.crosspostPersistenceFailedAfterCreate > 0
  ) {
    // R-W7-03: a run whose crossposts failed isn't a success.
    summary.status = "partial";
  } else {
    summary.status = "success";
  }

  if (fetchErrors.length > 0) {
    summary.errorMessage = fetchErrors.join(" | ");
  }

  return summary;
}

async function replayDeletionMarkers(
  appSettings: ServerAppSettings,
  summary: CrosspostIngestionSummary,
  nowMs: number,
  pendingBatchSize: number,
  retryBaseDelayMs: number,
  retryWindowMs: number,
): Promise<void> {
  const dueDeletionMarkers = await listDueCrosspostDeletionMarkers(redis, {
    nowMs,
    limit: pendingBatchSize,
  });
  for (const sourcePostId of dueDeletionMarkers) {
    try {
      const mappedMirrorId = await getCorrespondingPost(redis, sourcePostId);
      if (!mappedMirrorId || !isLinkId(mappedMirrorId)) {
        if (mappedMirrorId) await removeCorrespondingPost(redis, sourcePostId);
        if (await isSourceCreateInFlight(redis, sourcePostId)) {
          await scheduleCrosspostDeletionMarker(
            redis,
            sourcePostId,
            nowMs + retryBaseDelayMs,
          );
          continue;
        }
        await completeCrosspostDeletionMarkerReplay(redis, sourcePostId);
        continue;
      }
      const mirror = await lookupCrosspostMirror(mappedMirrorId);
      const inHub =
        mirror.status === "found" &&
        mirror.post.subredditName.toLowerCase() ===
          appSettings.promoSubreddit.toLowerCase();
      if (inHub) {
        await mirror.post.delete();
      } else {
        logDiagnostic("info", "crosspost_delete_marker_replay_skipped", {
          workflow: "crosspost",
          phase: "delete_marker_replay",
          postId: sourcePostId,
          mirrorPostId: mappedMirrorId,
          reason:
            mirror.status === "missing" ? "target_missing" : "wrong_subreddit",
        });
      }
      await clearMirrorRemoval(redis, mappedMirrorId);
      await removeCorrespondingPost(redis, sourcePostId);
      await completeCrosspostDeletionMarkerReplay(redis, sourcePostId);
      if (inHub) summary.actionsMirrored += 1;
    } catch (error) {
      logDiagnostic(
        "warn",
        "crosspost_delete_marker_replay_failed",
        {
          workflow: "crosspost",
          phase: "delete_marker_replay",
          postId: sourcePostId,
        },
        error,
      );
      await deferDeletionMarkerReplay(
        sourcePostId,
        nowMs,
        retryBaseDelayMs,
        retryWindowMs,
      );
      summary.actionsFailed += 1;
    }
  }
}

// Retries a failed mirror deletion until the crosspost retry window has passed
// since its first failure, then stops replaying it. The marker (the delayed
// create tombstone) and the mapping both stay.
async function deferDeletionMarkerReplay(
  sourcePostId: LinkId,
  nowMs: number,
  retryBaseDelayMs: number,
  retryWindowMs: number,
): Promise<void> {
  const failure = await recordCrosspostDeletionReplayFailure(
    redis,
    sourcePostId,
    nowMs,
  );
  const fields = {
    workflow: "crosspost",
    phase: "delete_marker_replay",
    postId: sourcePostId,
    repeatCount: failure?.repeatCount,
    firstFailedAt: failure?.firstFailedAtMs,
  };
  if (failure && nowMs - failure.firstFailedAtMs >= retryWindowMs) {
    await completeCrosspostDeletionMarkerReplay(redis, sourcePostId);
    logDiagnostic("error", "crosspost_delete_marker_replay_exhausted", fields);
    return;
  }
  await scheduleCrosspostDeletionMarker(
    redis,
    sourcePostId,
    nowMs + retryBaseDelayMs,
  );
  logDiagnostic("info", "crosspost_delete_marker_replay_deferred", {
    ...fields,
    reason: failure ? "retry_scheduled" : "marker_missing",
  });
}

// Returns false when a revision couldn't be stored, so the Wiki read position
// stays put and the next run reads the same range again.
async function enqueueNewPosts(
  appSettings: ServerAppSettings,
  summary: CrosspostIngestionSummary,
  nowMs: number,
  newPostIds: NewPostEvent[],
): Promise<boolean> {
  let allQueued = true;
  for (const newPost of newPostIds) {
    try {
      const existing = await getPendingCrosspost(
        redis,
        appSettings.promoSubreddit,
        newPost.revisionId,
      );
      await upsertPendingCrosspost(redis, appSettings.promoSubreddit, {
        revisionId: newPost.revisionId,
        postId: newPost.postId,
        goal: newPost.goal,
        firstSeenMs: existing?.firstSeenMs ?? nowMs,
        nextAttemptMs: existing?.nextAttemptMs ?? nowMs,
        attemptCount: existing?.attemptCount ?? 0,
        lastError: existing?.lastError ?? null,
        status: existing?.status ?? "queued_for_crosspost",
        ...(typeof newPost.revisionDateMs === "number"
          ? { revisionDateMs: newPost.revisionDateMs }
          : {}),
      });
      await storeProcessedRevision(redis, newPost.revisionId, newPost.postId);
      logCrosspostEvent({
        event: "crosspost_attempt_started",
        sourcePostId: newPost.postId,
        targetSubreddit: appSettings.promoSubreddit,
        reason: "queued_for_crosspost",
        revisionId: newPost.revisionId,
      });
    } catch (queueError) {
      allQueued = false;
      summary.crosspostsFailed += 1;
      logCrosspostEvent(
        {
          event: "crosspost_attempt_failed",
          sourcePostId: newPost.postId,
          targetSubreddit: appSettings.promoSubreddit,
          reason: "queue_enqueue_failed",
          revisionId: newPost.revisionId,
          errorMessage: toErrorMessage(queueError),
        },
        "error",
      );
    }
  }
  return allQueued;
}
