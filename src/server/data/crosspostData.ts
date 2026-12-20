import type { ServerAppSettings } from "../settings";
import {
  isLinkId,
  type LinkId,
  type RedditClient,
  type RedisClient,
} from "../types";
import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import { crosspostListKey } from "./crosspostMappings";
export {
  crosspostListKey,
  removeCorrespondingPost,
  storeCorrespondingPost,
} from "./crosspostMappings";

export type PostActionType = "remove" | "approve" | "delete";

export const crosspostWikiPages = {
  newPost: "post",
  action: {
    remove: "remove",
    approve: "approve",
    delete: "delete",
  } as Record<PostActionType, string>,
} as const;

export const modToPostActionMap: Record<string, PostActionType> = {
  removelink: "remove",
  spamlink: "remove",
  approvelink: "approve",
};

const newPostReasonRegex = /^Post (t3_[\w\d]+) with goal (\d+)$/;

export function parseNewPostDispatchReason(
  reason: string,
): { postId: LinkId; goal: number } | undefined {
  const match = reason.match(newPostReasonRegex);
  if (!match) {
    return undefined;
  }
  const [, postId, goalString] = match;
  if (!postId || !goalString) {
    return undefined;
  }
  const goal = parseInt(goalString, 10);
  if (Number.isNaN(goal)) {
    return undefined;
  }
  return { postId: postId as LinkId, goal };
}

export function parsePostActionDispatchReason(
  reason: string,
  expectedAction: PostActionType,
): { postId: LinkId } | undefined {
  const actionRegex = new RegExp(
    `^Dispatch ${expectedAction} for (t3_[\\w\\d]+)$`,
  );
  const match = reason.match(actionRegex);
  if (!match) {
    return undefined;
  }
  const [, postId] = match;
  if (!postId) {
    return undefined;
  }
  return { postId: postId as LinkId };
}

export async function dispatchNewPost(
  reddit: RedditClient,
  appSettings: ServerAppSettings,
  postId: string,
  goal: number,
): Promise<void> {
  const page = crosspostWikiPages.newPost;
  const reason = `Post ${postId} with goal ${goal}`;
  console.info(
    `[crosspost] dispatch new post: subreddit=${appSettings.promoSubreddit} page=${page} postId=${postId} goal=${goal}`,
  );
  await reddit.updateWikiPage({
    subredditName: appSettings.promoSubreddit,
    page,
    content: `${postId}\n${goal}`,
    reason,
  });
}

export async function dispatchPostAction(
  reddit: RedditClient,
  appSettings: ServerAppSettings,
  postId: string,
  action: PostActionType,
): Promise<void> {
  const page = crosspostWikiPages.action[action];
  const reason = `Dispatch ${action} for ${postId}`;
  console.info(
    `[crosspost] dispatch action: subreddit=${appSettings.promoSubreddit} page=${page} action=${action} postId=${postId}`,
  );
  await reddit.updateWikiPage({
    subredditName: appSettings.promoSubreddit,
    page,
    content: postId,
    reason,
  });
}

export const processedRevisionsKey = "processedRevisions";
export const processedRevisionsByTimeKey = "processedRevisionsByTime";
export const crosspostDeletionMarkersKey = "crosspostDeletionMarkersV1";
export const crosspostDeletionDueKey = "crosspostDeletionDueV1";
export const crosspostPendingByTimeKeyPrefix = "crosspostPendingByTime";
export const crosspostPendingByRevisionKeyPrefix = "crosspostPendingByRevision";

export type PendingCrosspostStatus =
  | "queued_for_crosspost"
  | "crosspost_retrying"
  | "crosspost_reconciliation_pending"
  | "crosspost_terminal_failed"
  | "crosspost_succeeded";

export type PendingCrosspost = {
  revisionId: string;
  postId: LinkId;
  goal: number;
  firstSeenMs: number;
  nextAttemptMs: number;
  attemptCount: number;
  lastError: string | null;
  status: PendingCrosspostStatus;
  revisionDateMs?: number;
  createdCrosspostId?: LinkId;
  persistenceFailureReason?: string;
  reconciliationAttemptCount?: number;
};

const toNormalizedSubredditName = (value: string): string =>
  value.trim().replace(/^r\//i, "").toLowerCase();

export const getCrosspostPendingByTimeKey = (targetSubreddit: string): string =>
  `${crosspostPendingByTimeKeyPrefix}:${toNormalizedSubredditName(targetSubreddit)}`;

export const getCrosspostPendingByRevisionKey = (
  targetSubreddit: string,
): string =>
  `${crosspostPendingByRevisionKeyPrefix}:${toNormalizedSubredditName(targetSubreddit)}`;

function isPendingCrosspostStatus(
  value: unknown,
): value is PendingCrosspostStatus {
  return (
    value === "queued_for_crosspost" ||
    value === "crosspost_retrying" ||
    value === "crosspost_reconciliation_pending" ||
    value === "crosspost_terminal_failed" ||
    value === "crosspost_succeeded"
  );
}

// Detection only (R-S9-16): a stored pending crosspost with the wrong shape is
// still treated as absent.
function reportInvalidPendingCrosspost(
  candidate: Partial<PendingCrosspost>,
): void {
  const revisionId =
    typeof candidate.revisionId === "string" ? candidate.revisionId : "unknown";
  logDiagnosticOnce(
    `pending:${revisionId}`,
    "warn",
    "persisted_record_shape_invalid",
    {
      workflow: "crosspost",
      phase: "pending_decode",
      postId:
        typeof candidate.postId === "string" ? candidate.postId : undefined,
      record: "R-S9-16",
    },
  );
}

function toPendingCrosspost(value: unknown): PendingCrosspost | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const candidate = value as Partial<PendingCrosspost>;
  if (
    typeof candidate.revisionId !== "string" ||
    typeof candidate.postId !== "string" ||
    typeof candidate.goal !== "number" ||
    !Number.isFinite(candidate.goal) ||
    typeof candidate.firstSeenMs !== "number" ||
    !Number.isFinite(candidate.firstSeenMs) ||
    typeof candidate.nextAttemptMs !== "number" ||
    !Number.isFinite(candidate.nextAttemptMs) ||
    typeof candidate.attemptCount !== "number" ||
    !Number.isFinite(candidate.attemptCount) ||
    !isPendingCrosspostStatus(candidate.status)
  ) {
    reportInvalidPendingCrosspost(candidate);
    return undefined;
  }

  const normalized: PendingCrosspost = {
    revisionId: candidate.revisionId,
    postId: candidate.postId,
    goal: Math.floor(candidate.goal),
    firstSeenMs: Math.floor(candidate.firstSeenMs),
    nextAttemptMs: Math.floor(candidate.nextAttemptMs),
    attemptCount: Math.max(0, Math.floor(candidate.attemptCount)),
    lastError:
      typeof candidate.lastError === "string" && candidate.lastError.length > 0
        ? candidate.lastError
        : null,
    status: candidate.status,
  };

  if (
    typeof candidate.revisionDateMs === "number" &&
    Number.isFinite(candidate.revisionDateMs)
  ) {
    normalized.revisionDateMs = Math.floor(candidate.revisionDateMs);
  }
  if (
    typeof candidate.createdCrosspostId === "string" &&
    /^t3_[\w\d]+$/.test(candidate.createdCrosspostId)
  ) {
    normalized.createdCrosspostId = candidate.createdCrosspostId;
  }
  if (
    typeof candidate.persistenceFailureReason === "string" &&
    candidate.persistenceFailureReason.length > 0
  ) {
    normalized.persistenceFailureReason = candidate.persistenceFailureReason;
  }
  if (
    typeof candidate.reconciliationAttemptCount === "number" &&
    Number.isFinite(candidate.reconciliationAttemptCount)
  ) {
    normalized.reconciliationAttemptCount = Math.max(
      0,
      Math.floor(candidate.reconciliationAttemptCount),
    );
  }

  return normalized;
}

function serializePendingCrosspost(pending: PendingCrosspost): string {
  return JSON.stringify(pending);
}

export async function getPendingCrosspost(
  redis: RedisClient,
  targetSubreddit: string,
  revisionId: string,
): Promise<PendingCrosspost | undefined> {
  const raw = await redis.hGet(
    getCrosspostPendingByRevisionKey(targetSubreddit),
    revisionId,
  );
  return parsePendingCrosspost(raw, revisionId);
}

export function parsePendingCrosspost(
  raw: string | undefined,
  revisionId: string,
): PendingCrosspost | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = toPendingCrosspost(JSON.parse(raw));
    if (!parsed) {
      logDiagnostic("warn", "persisted_json_invalid", {
        workflow: "crosspost",
        phase: "pending_record_schema",
        recordId: revisionId,
      });
    }
    return parsed;
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      {
        workflow: "crosspost",
        phase: "pending_record_decode",
        recordId: revisionId,
      },
      error,
    );
    return undefined;
  }
}

export async function upsertPendingCrosspost(
  redis: RedisClient,
  targetSubreddit: string,
  pending: PendingCrosspost,
): Promise<void> {
  const byRevisionKey = getCrosspostPendingByRevisionKey(targetSubreddit);
  const byTimeKey = getCrosspostPendingByTimeKey(targetSubreddit);
  const existing = await getPendingCrosspost(
    redis,
    targetSubreddit,
    pending.revisionId,
  );
  const merged: PendingCrosspost = existing
    ? {
        ...existing,
        ...pending,
        firstSeenMs: Math.min(existing.firstSeenMs, pending.firstSeenMs),
      }
    : pending;
  await redis.hSet(byRevisionKey, {
    [merged.revisionId]: serializePendingCrosspost(merged),
  });
  await redis.zAdd(byTimeKey, {
    member: merged.revisionId,
    score: merged.nextAttemptMs,
  });
}

export async function removePendingCrosspost(
  redis: RedisClient,
  targetSubreddit: string,
  revisionId: string,
): Promise<void> {
  await redis.hDel(getCrosspostPendingByRevisionKey(targetSubreddit), [
    revisionId,
  ]);
  await redis.zRem(getCrosspostPendingByTimeKey(targetSubreddit), [revisionId]);
}

export async function listDuePendingCrossposts(
  redis: RedisClient,
  targetSubreddit: string,
  options: { nowMs?: number; limit?: number } = {},
): Promise<PendingCrosspost[]> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.floor(options.limit ?? 25));
  // #357: read only the due entries, oldest first, and each one by key.
  const index = await redis.zRange(
    getCrosspostPendingByTimeKey(targetSubreddit),
    "-inf",
    nowMs,
    { by: "score", limit: { offset: 0, count: limit } },
  );
  const dueRevisionIds = index.map((entry) => entry.member);
  if (dueRevisionIds.length === 0) {
    return [];
  }
  const pendingKey = getCrosspostPendingByRevisionKey(targetSubreddit);
  const rawRecords = await Promise.all(
    dueRevisionIds.map((revisionId) => redis.hGet(pendingKey, revisionId)),
  );
  const due: PendingCrosspost[] = [];
  const staleIndexMembers: string[] = [];
  for (const [position, revisionId] of dueRevisionIds.entries()) {
    const raw = rawRecords[position];
    if (!raw) {
      staleIndexMembers.push(revisionId);
      continue;
    }
    try {
      const parsed = toPendingCrosspost(JSON.parse(raw));
      if (!parsed) {
        logDiagnostic("warn", "persisted_json_invalid", {
          workflow: "crosspost",
          phase: "pending_index_schema",
          recordId: revisionId,
        });
        staleIndexMembers.push(revisionId);
        continue;
      }
      due.push(parsed);
    } catch (error) {
      logDiagnostic(
        "warn",
        "persisted_json_invalid",
        {
          workflow: "crosspost",
          phase: "pending_index_decode",
          recordId: revisionId,
        },
        error,
      );
      staleIndexMembers.push(revisionId);
    }
  }
  if (staleIndexMembers.length > 0) {
    await redis.zRem(
      getCrosspostPendingByTimeKey(targetSubreddit),
      staleIndexMembers,
    );
  }
  return due;
}

export async function countPendingCrossposts(
  redis: RedisClient,
  targetSubreddit: string,
): Promise<number> {
  return await redis.hLen(getCrosspostPendingByRevisionKey(targetSubreddit));
}

export async function storeProcessedRevision(
  redis: RedisClient,
  wikiRevisionId: string,
  postId: string,
  processedAtMs: number = Date.now(),
): Promise<void> {
  await redis.hSet(processedRevisionsKey, {
    [wikiRevisionId]: postId,
  });
  await redis.zAdd(processedRevisionsByTimeKey, {
    member: wikiRevisionId,
    score: processedAtMs,
  });
}

export async function isProcessedRevision(
  redis: RedisClient,
  wikiRevisionId: string,
): Promise<boolean> {
  const revision = await redis.hGet(processedRevisionsKey, wikiRevisionId);
  return !!revision;
}

export async function removeProcessedRevisions(
  redis: RedisClient,
  revisionIds: string[],
): Promise<void> {
  if (revisionIds.length === 0) {
    return;
  }
  await redis.hDel(processedRevisionsKey, revisionIds);
  await redis.zRem(processedRevisionsByTimeKey, revisionIds);
}

export async function getCorrespondingPost(
  redis: RedisClient,
  postId: string,
): Promise<string | undefined> {
  const crosspostId = await redis.hGet(crosspostListKey, postId);
  return crosspostId;
}

export async function hasCrosspost(
  redis: RedisClient,
  postId: string,
): Promise<boolean> {
  const crosspostId = await redis.hGet(crosspostListKey, postId);
  return !!crosspostId;
}

export type CrosspostDeletionMarker = {
  sourcePostId: LinkId;
  firstRevisionId: string;
  recordedAtMs: number;
  // Optional fields added in #349; markers written before them still parse.
  replayFailures?: number;
  firstReplayFailedAtMs?: number;
};

/**
 * How long a deletion blocks a delayed mirror. No pending crosspost, hub
 * mapping or readable Wiki revision is kept for longer (F-14-6).
 */
export const crosspostDeletionMarkerRetentionMs = 30 * 24 * 60 * 60 * 1000;

/** Stands in for the revision of a marker whose stored copy was damaged. */
const unreadableMarkerRevisionId = "unreadable";

export async function getCrosspostDeletionMarker(
  redis: RedisClient,
  sourcePostId: string,
): Promise<CrosspostDeletionMarker | undefined> {
  const raw = await redis.hGet(crosspostDeletionMarkersKey, sourcePostId);
  if (raw == null) return undefined;
  return decodeCrosspostDeletionMarker(raw, sourcePostId);
}

export function decodeCrosspostDeletionMarker(
  raw: string,
  sourcePostId: string,
): CrosspostDeletionMarker | undefined {
  try {
    const value = JSON.parse(raw) as Partial<CrosspostDeletionMarker>;
    if (
      value.sourcePostId !== sourcePostId ||
      typeof value.firstRevisionId !== "string" ||
      typeof value.recordedAtMs !== "number"
    ) {
      logDiagnosticOnce(
        `marker:${sourcePostId}`,
        "warn",
        "persisted_record_shape_invalid",
        {
          workflow: "crosspost",
          phase: "deletion_marker_decode",
          postId: sourcePostId,
          record: "R-S9-16",
        },
      );
      return undefined;
    }
    return value as CrosspostDeletionMarker;
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      {
        workflow: "crosspost",
        phase: "deletion_marker_decode",
        postId: sourcePostId,
      },
      error,
    );
    return undefined;
  }
}

/**
 * The deletion marker store owns this hash, so any stored entry
 * records a deletion. A damaged entry is logged and still counts (R-S9-16):
 * it keeps blocking a delayed mirror and keeps its cleanup work.
 */
export async function hasCrosspostDeletionMarker(
  redis: RedisClient,
  sourcePostId: string,
): Promise<boolean> {
  const raw = await redis.hGet(crosspostDeletionMarkersKey, sourcePostId);
  if (raw == null) return false;
  decodeCrosspostDeletionMarker(raw, sourcePostId);
  return true;
}

/** Persist and confirm the source-scoped tombstone before acknowledging delete. */
export async function storeCrosspostDeletionMarker(
  redis: RedisClient,
  sourcePostId: LinkId,
  revisionId: string,
  nowMs = Date.now(),
): Promise<CrosspostDeletionMarker> {
  const existing = await getCrosspostDeletionMarker(redis, sourcePostId);
  const marker: CrosspostDeletionMarker = existing ?? {
    sourcePostId,
    firstRevisionId: revisionId,
    recordedAtMs: nowMs,
  };
  await redis.hSet(crosspostDeletionMarkersKey, {
    [sourcePostId]: JSON.stringify(marker),
  });
  await scheduleCrosspostDeletionMarker(redis, sourcePostId, nowMs);
  const confirmed = await getCrosspostDeletionMarker(redis, sourcePostId);
  if (!confirmed) {
    throw new Error("Crosspost deletion marker persistence was not confirmed.");
  }
  return confirmed;
}

export async function scheduleCrosspostDeletionMarker(
  redis: RedisClient,
  sourcePostId: LinkId,
  nextAttemptMs: number,
): Promise<void> {
  await redis.zAdd(crosspostDeletionDueKey, {
    member: sourcePostId,
    score: nextAttemptMs,
  });
  const confirmedScore = await redis.zScore(
    crosspostDeletionDueKey,
    sourcePostId,
  );
  if (confirmedScore !== nextAttemptMs) {
    throw new Error("Crosspost deletion cleanup handoff was not confirmed.");
  }
}

/** The marker that takes over from a damaged one, so the deletion is kept. */
export const createReplacementDeletionMarker = (
  sourcePostId: LinkId,
  nowMs: number,
): CrosspostDeletionMarker => ({
  sourcePostId,
  firstRevisionId: unreadableMarkerRevisionId,
  recordedAtMs: nowMs,
});

/**
 * Counts one failed replay on the marker; undefined when no marker is stored.
 * A damaged marker is rewritten in the current shape so its failures are
 * counted and the retry window still ends (R-S9-16).
 */
export async function recordCrosspostDeletionReplayFailure(
  redis: RedisClient,
  sourcePostId: LinkId,
  nowMs: number,
): Promise<{ repeatCount: number; firstFailedAtMs: number } | undefined> {
  const raw = await redis.hGet(crosspostDeletionMarkersKey, sourcePostId);
  if (raw == null) return undefined;
  const marker =
    decodeCrosspostDeletionMarker(raw, sourcePostId) ??
    createReplacementDeletionMarker(sourcePostId, nowMs);
  const { replayFailures, firstReplayFailedAtMs } = marker;
  const validReplayFailures =
    replayFailures !== undefined &&
    Number.isSafeInteger(replayFailures) &&
    replayFailures >= 0 &&
    replayFailures < Number.MAX_SAFE_INTEGER
      ? replayFailures
      : undefined;
  const validFirstFailedAt =
    firstReplayFailedAtMs !== undefined &&
    Number.isSafeInteger(firstReplayFailedAtMs) &&
    firstReplayFailedAtMs >= 0 &&
    firstReplayFailedAtMs <= nowMs
      ? firstReplayFailedAtMs
      : undefined;
  if (
    replayFailures !== validReplayFailures ||
    firstReplayFailedAtMs !== validFirstFailedAt
  ) {
    logDiagnostic("warn", "persisted_record_shape_invalid", {
      workflow: "crosspost",
      phase: "deletion_marker_replay_metadata",
      postId: sourcePostId,
      record: "R-S9-16",
    });
  }
  const repeatCount = (validReplayFailures ?? 0) + 1;
  const firstFailedAtMs = validFirstFailedAt ?? nowMs;
  await redis.hSet(crosspostDeletionMarkersKey, {
    [sourcePostId]: JSON.stringify({
      ...marker,
      replayFailures: repeatCount,
      firstReplayFailedAtMs: firstFailedAtMs,
    }),
  });
  return { repeatCount, firstFailedAtMs };
}

export async function completeCrosspostDeletionMarkerReplay(
  redis: RedisClient,
  sourcePostId: LinkId,
): Promise<void> {
  // Only the replay entry is removed here. The marker stays for another while,
  // so a delayed create still sees the deletion; cleanupDeletionMarkers drops
  // it after crosspostDeletionMarkerRetentionMs.
  await redis.zRem(crosspostDeletionDueKey, [sourcePostId]);
}

export async function listDueCrosspostDeletionMarkers(
  redis: RedisClient,
  options: { nowMs?: number; limit?: number } = {},
): Promise<LinkId[]> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(25, Math.floor(options.limit ?? 10)));
  const entries = await redis.zRange(crosspostDeletionDueKey, 0, limit - 1);
  return entries
    .filter((entry) => Number(entry.score) <= nowMs && isLinkId(entry.member))
    .map((entry) => entry.member as LinkId);
}
