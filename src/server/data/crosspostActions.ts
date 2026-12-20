import { logDiagnostic } from "../../shared/diagnostics";
import { isLinkId, type LinkId, type RedisClient } from "../types";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import {
  getCrosspostPendingByRevisionKey,
  getCrosspostPendingByTimeKey,
  getPendingCrosspost,
  parsePendingCrosspost,
  type PendingCrosspost,
  type PostActionType,
} from "./crosspostData";
import { crosspostMappingRetentionMs } from "./crosspostMappings";

// Nothing here outlives the mapping or pending entry it refers to by more than
// a day, so every key expires on its own.
const recordTtlMs = crosspostMappingRetentionMs + 24 * 60 * 60 * 1000;
const backfillBatchSize = 100;
const expiration = (): Date => new Date(Date.now() + recordTtlMs);

export const retainedActionDueKey = "crosspostRetainedActionDueV1";
const getRetainedActionKey = (revisionId: string): string =>
  `crosspostRetainedActionV1:${revisionId}`;
const getLatestActionKey = (sourcePostId: LinkId): string =>
  `crosspostLatestActionV1:${sourcePostId}`;
const getMirrorRemovalKey = (crosspostId: LinkId): string =>
  `crosspostMirrorRemovalV1:${crosspostId}`;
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
 * Where an action comes in its source's history. An approve counts as later
 * than a remove of the same time, in every run. Undefined without a date.
 */
export const getActionOrder = (
  action: PostActionType,
  revisionDateMs: number | undefined,
): number | undefined =>
  revisionDateMs === undefined
    ? undefined
    : revisionDateMs * 2 + (action === "approve" ? 1 : 0);

/**
 * Records the newest remove or approve seen for a source and returns its
 * order. Revisions can be read out of order (a failed page, a gap read later),
 * and an older action must not undo a newer one.
 */
export async function recordLatestAction(
  redis: RedisClient,
  sourcePostId: LinkId,
  order: number | undefined,
): Promise<number | undefined> {
  const key = getLatestActionKey(sourcePostId);
  const stored = await redis.get(key);
  const parsed = stored ? Number(stored) : undefined;
  const latest = Number.isFinite(parsed) ? parsed : undefined;
  if (order === undefined) return latest;
  if (latest !== undefined && latest >= order) return latest;
  await redis.set(key, String(order), { expiration: expiration() });
  return order;
}

/**
 * F-14-2: says that the app removes this hub post to mirror its source. Only
 * such a removal may be undone by a source approval. Saved before the removal,
 * so a run killed in between can't leave an unmarked one, and confirmed after
 * it. Holds the time, to tell later moderator decisions from earlier ones.
 */
export async function markMirrorRemoval(
  redis: RedisClient,
  crosspostId: LinkId,
): Promise<void> {
  await redis.set(getMirrorRemovalKey(crosspostId), `pending:${Date.now()}`, {
    expiration: expiration(),
  });
}

/** Call after Reddit accepted the removal. */
export async function confirmMirrorRemoval(
  redis: RedisClient,
  crosspostId: LinkId,
): Promise<void> {
  const key = getMirrorRemovalKey(crosspostId);
  await runWatchedTransaction({
    redis,
    // A moderator's decision since the removal clears the mark for good.
    keys: [key],
    attempts: 2,
    prepare: async () => {
      const removal = await getMirrorRemoval(redis, crosspostId);
      if (!removal || removal.confirmed) return { result: undefined };
      return {
        result: undefined,
        write: async (tx) => {
          await tx.set(key, `confirmed:${removal.removedAtMs}`, {
            expiration: expiration(),
          });
        },
      };
    },
    exhaustedError: () => new Error("Mirror removal confirmation conflicted."),
  });
}

export async function getMirrorRemoval(
  redis: RedisClient,
  crosspostId: LinkId,
): Promise<{ removedAtMs: number; confirmed: boolean } | undefined> {
  const stored = await redis.get(getMirrorRemovalKey(crosspostId));
  if (!stored) return undefined;
  const [, state, removedAtMs] =
    /^(pending|confirmed):(\d+)$/.exec(stored) ?? [];
  if (state)
    return {
      removedAtMs: Number(removedAtMs),
      confirmed: state === "confirmed",
    };
  // Without proof that the app removed it, the hub's state stands.
  logDiagnostic("warn", "persisted_record_shape_invalid", {
    workflow: "crosspost",
    phase: "mirror_removal_decode",
    recordId: crosspostId,
  });
  return undefined;
}

export async function clearMirrorRemoval(
  redis: RedisClient,
  crosspostId: LinkId,
): Promise<void> {
  await redis.del(getMirrorRemovalKey(crosspostId));
}

/**
 * Says which pending entry may own a hub post that isn't mapped yet. Written
 * before each create.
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

/**
 * Entries stored before pointers existed have none. Reads one batch of them per pass and returns true once all have a pointer;
 * until then an action without a mapping can't be called finished.
 */
export async function backfillPendingMirrors(
  redis: RedisClient,
  targetSubreddit: string,
): Promise<boolean> {
  const key = `crosspostPendingMirrorBackfillV1:${targetSubreddit.trim().toLowerCase()}`;
  try {
    const saved = await redis.get(key);
    if (saved === "done") return true;
    const page = await redis.hScan(
      getCrosspostPendingByRevisionKey(targetSubreddit),
      Number(saved) || 0,
      undefined,
      backfillBatchSize,
    );
    await Promise.all(
      page.fieldValues.map(async ({ field, value }) => {
        // An entry that left the queue is never retried, so nothing waits on it.
        const queued = await redis.zScore(
          getCrosspostPendingByTimeKey(targetSubreddit),
          field,
        );
        if (queued === undefined) return;
        const pending = parsePendingCrosspost(value, field);
        if (!pending) return;
        // An entry known to own a hub post wins over one that only may.
        await redis.set(
          getPendingMirrorKey(targetSubreddit, pending.postId),
          pending.revisionId,
          { expiration: expiration(), nx: !pending.createdCrosspostId },
        );
      }),
    );
    // The marker expires like the pointers do; another pass then is harmless.
    await redis.set(key, page.cursor ? String(page.cursor) : "done", {
      expiration: expiration(),
    });
    logDiagnostic("info", "crosspost_pending_mirror_backfill", {
      workflow: "crosspost",
      phase: "pending_mirror_backfill",
      category: page.cursor ? "partial" : "done",
      count: page.fieldValues.length,
    });
    return !page.cursor;
  } catch (error) {
    logDiagnostic(
      "warn",
      "crosspost_phase_failed",
      { workflow: "crosspost", phase: "pending_mirror_backfill" },
      error,
    );
    return false;
  }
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
