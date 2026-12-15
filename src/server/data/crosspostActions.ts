import { logDiagnostic } from "../../shared/diagnostics";
import { isLinkId, type LinkId, type RedisClient } from "../types";
import {
  getPendingCrosspost,
  type PendingCrosspost,
  type PostActionType,
} from "./crosspostData";
import { crosspostMappingRetentionMs } from "./crosspostMappings";

// Nothing here outlives the mapping or pending entry it refers to by more than
// a day, so every key expires on its own.
const recordTtlMs = crosspostMappingRetentionMs + 24 * 60 * 60 * 1000;
const expiration = (): Date => new Date(Date.now() + recordTtlMs);

export const retainedActionDueKey = "crosspostRetainedActionDueV1";
const getRetainedActionKey = (revisionId: string): string =>
  `crosspostRetainedActionV1:${revisionId}`;
const getLatestActionKey = (sourcePostId: LinkId): string =>
  `crosspostLatestActionV1:${sourcePostId}`;
const getPendingMirrorKey = (
  targetSubreddit: string,
  sourcePostId: LinkId,
): string =>
  `crosspostPendingMirrorV1:${targetSubreddit.trim().toLowerCase()}:${sourcePostId}`;

/**
 * A hub moderation action that isn't finished. It is stored outside the Wiki
 * listing, so it survives after newer revisions push its own off the page.
 */
export type RetainedAction = {
  revisionId: string;
  postId: LinkId;
  action: PostActionType;
  revisionDateMs?: number;
  state: "waiting_for_mapping" | "mirror_failed";
  attemptCount: number;
  firstSeenMs: number;
  nextAttemptMs: number;
};

const isRetainedAction = (
  value: Partial<RetainedAction> | null,
  revisionId: string,
): value is RetainedAction =>
  value?.revisionId === revisionId &&
  typeof value.postId === "string" &&
  isLinkId(value.postId) &&
  ["remove", "approve", "delete"].includes(value.action ?? "") &&
  ["waiting_for_mapping", "mirror_failed"].includes(value.state ?? "") &&
  Number.isFinite(value.attemptCount) &&
  Number.isFinite(value.firstSeenMs) &&
  Number.isFinite(value.nextAttemptMs);

export async function getRetainedAction(
  redis: RedisClient,
  revisionId: string,
): Promise<RetainedAction | undefined> {
  const raw = await redis.get(getRetainedActionKey(revisionId));
  if (!raw) return undefined;
  const context = {
    workflow: "crosspost",
    phase: "retained_action_decode",
    recordId: revisionId,
  };
  try {
    const value = JSON.parse(raw) as Partial<RetainedAction> | null;
    if (isRetainedAction(value, revisionId)) return value;
    logDiagnostic("warn", "persisted_json_invalid", context);
  } catch (error) {
    logDiagnostic("warn", "persisted_json_invalid", context, error);
  }
  return undefined;
}

export async function storeRetainedAction(
  redis: RedisClient,
  retained: RetainedAction,
): Promise<void> {
  await redis.set(
    getRetainedActionKey(retained.revisionId),
    JSON.stringify(retained),
    { expiration: expiration() },
  );
  await redis.zAdd(retainedActionDueKey, {
    member: retained.revisionId,
    score: retained.nextAttemptMs,
  });
}

export async function removeRetainedAction(
  redis: RedisClient,
  revisionId: string,
): Promise<void> {
  await redis.zRem(retainedActionDueKey, [revisionId]);
  await redis.del(getRetainedActionKey(revisionId));
}

export async function listDueRetainedActions(
  redis: RedisClient,
  nowMs: number,
  limit: number,
): Promise<RetainedAction[]> {
  const due = await redis.zRange(retainedActionDueKey, "-inf", nowMs, {
    by: "score",
    limit: { offset: 0, count: limit },
  });
  const actions: RetainedAction[] = [];
  for (const { member } of due) {
    const retained = await getRetainedAction(redis, member);
    if (retained) {
      actions.push(retained);
      continue;
    }
    logDiagnostic("warn", "crosspost_retained_action_missing", {
      workflow: "crosspost",
      phase: "retained_action_list",
      recordId: member,
    });
    await removeRetainedAction(redis, member);
  }
  return actions;
}

/**
 * Records the newest remove or approve seen for a source and returns its date.
 * Revisions can be read out of order (a failed page, a gap read later), and an
 * older action must not undo a newer one.
 */
export async function recordLatestAction(
  redis: RedisClient,
  sourcePostId: LinkId,
  revisionDateMs: number | undefined,
): Promise<number | undefined> {
  const key = getLatestActionKey(sourcePostId);
  const stored = await redis.get(key);
  const parsed = stored ? Number(stored) : undefined;
  const storedMs = Number.isFinite(parsed) ? parsed : undefined;
  if (revisionDateMs === undefined) return storedMs;
  if (storedMs !== undefined && storedMs >= revisionDateMs) return storedMs;
  await redis.set(key, String(revisionDateMs), { expiration: expiration() });
  return revisionDateMs;
}

/**
 * Says which pending entry may own a hub post that isn't mapped yet. Written
 * before a create and whenever an entry with a hub post is retried.
 */
export async function recordPendingMirror(
  redis: RedisClient,
  targetSubreddit: string,
  pending: Pick<PendingCrosspost, "postId" | "revisionId">,
): Promise<void> {
  await redis.set(
    getPendingMirrorKey(targetSubreddit, pending.postId),
    pending.revisionId,
    { expiration: expiration() },
  );
}

/** The pending entry itself decides, so a pointer left behind is harmless. */
export async function findPendingMirror(
  redis: RedisClient,
  targetSubreddit: string,
  sourcePostId: LinkId,
): Promise<PendingCrosspost | undefined> {
  const key = getPendingMirrorKey(targetSubreddit, sourcePostId);
  const revisionId = await redis.get(key);
  if (!revisionId) return undefined;
  const pending = await getPendingCrosspost(redis, targetSubreddit, revisionId);
  if (pending) return pending;
  await redis.del(key);
  return undefined;
}
