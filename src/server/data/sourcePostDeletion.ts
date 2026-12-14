import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import type { LinkId, RedisClient, SubredditId } from "../types";

export const sourcePostDeletionIntentsKey = "source_post_deletion_intents_v1";
export const sourcePostDeletionDueKey = "source_post_deletion_due_v1";

export type SourcePostDeletionStatus =
  | "ready_to_delete"
  | "verify_source"
  | "dispatch_pending"
  | "dispatched"
  | "terminal_failed";

/**
 * The positive evidence that moved an intent to dispatch_pending (#389).
 * - `reddit_deleted`: Reddit returned the post with removedByCategory "deleted".
 * - `acknowledged`: the post read as missing after an acknowledged delete.
 * - `route_deleted`: the moderator route's post.delete() resolved.
 */
export const sourceDeletionEvidenceValues = [
  "reddit_deleted",
  "acknowledged",
  "route_deleted",
] as const;
export type SourceDeletionEvidence =
  (typeof sourceDeletionEvidenceValues)[number];

export type SourcePostDeletionIntent = {
  id: string;
  postId: LinkId;
  subredditId: SubredditId;
  subredditName: string;
  status: SourcePostDeletionStatus;
  createdAtMs: number;
  updatedAtMs: number;
  nextAttemptMs: number;
  attemptCount: number;
  deleteAttemptCount: number;
  deleteLeaseToken?: string | undefined;
  /** Set only after Reddit resolved post.delete() for this intent (#379). */
  deleteAcknowledgedAtMs?: number | undefined;
  /**
   * Absent on records written before #389. Read it only through
   * hasDispatchEvidence: an absent or unknown value is unverified.
   */
  confirmedBy?: SourceDeletionEvidence | undefined;
  /**
   * The status a record had when its retries ran out (#389 review). Absent on
   * records that exhausted before this field existed: their origin is unknown.
   */
  exhaustedFromStatus?: SourcePostDeletionStatus | undefined;
  lastError: string | null;
  dispatchedAtMs?: number;
};

export function sourcePostDeletionIntentId(
  subredditId: string,
  postId: string,
): string {
  return `${subredditId}:${postId}`;
}

function parseIntent(
  raw: string | undefined,
): SourcePostDeletionIntent | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<SourcePostDeletionIntent>;
    if (
      typeof value.id !== "string" ||
      typeof value.postId !== "string" ||
      typeof value.subredditId !== "string" ||
      typeof value.subredditName !== "string" ||
      ![
        "ready_to_delete",
        "verify_source",
        "dispatch_pending",
        "dispatched",
        "terminal_failed",
      ].includes(value.status ?? "") ||
      typeof value.createdAtMs !== "number" ||
      typeof value.updatedAtMs !== "number" ||
      typeof value.nextAttemptMs !== "number" ||
      typeof value.attemptCount !== "number" ||
      typeof value.deleteAttemptCount !== "number"
    ) {
      logDiagnosticOnce(
        `intent:${typeof value.id === "string" ? value.id : raw.slice(0, 80)}`,
        "warn",
        "persisted_record_shape_invalid",
        {
          workflow: "source_post_deletion",
          phase: "intent_decode",
          postId: typeof value.postId === "string" ? value.postId : undefined,
          record: "R-S9-16",
        },
      );
      return undefined;
    }
    return value as SourcePostDeletionIntent;
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      { workflow: "source_post_deletion", phase: "intent_decode" },
      error,
    );
    return undefined;
  }
}

export async function getSourcePostDeletionIntent(
  redis: RedisClient,
  intentId: string,
): Promise<SourcePostDeletionIntent | undefined> {
  return parseIntent(await redis.hGet(sourcePostDeletionIntentsKey, intentId));
}

/**
 * Writes both the record and its discoverability index and then reads the
 * record back. Callers must not perform an irreversible action unless this
 * function resolves; a rejected/unknown write therefore remains fail closed.
 */
export async function saveSourcePostDeletionIntent(
  redis: RedisClient,
  intent: SourcePostDeletionIntent,
): Promise<SourcePostDeletionIntent> {
  await redis.hSet(sourcePostDeletionIntentsKey, {
    [intent.id]: JSON.stringify(intent),
  });
  if (intent.status === "dispatched" || intent.status === "terminal_failed") {
    await redis.zRem(sourcePostDeletionDueKey, [intent.id]);
  } else {
    await redis.zAdd(sourcePostDeletionDueKey, {
      member: intent.id,
      score: intent.nextAttemptMs,
    });
  }
  const persisted = await getSourcePostDeletionIntent(redis, intent.id);
  if (!persisted || JSON.stringify(persisted) !== JSON.stringify(intent)) {
    throw new Error("Source deletion intent persistence was not confirmed.");
  }
  return persisted;
}

export async function listDueSourcePostDeletionIntents(
  redis: RedisClient,
  options: { nowMs?: number; limit?: number } = {},
): Promise<SourcePostDeletionIntent[]> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(25, Math.floor(options.limit ?? 10)));
  const indexed = await redis.zRange(sourcePostDeletionDueKey, 0, limit - 1);
  const ids = indexed
    .filter((entry) => Number(entry.score) <= nowMs)
    .slice(0, limit)
    .map((entry) => entry.member);
  if (ids.length === 0) return [];
  const intents: SourcePostDeletionIntent[] = [];
  const stale: string[] = [];
  for (const id of ids) {
    const raw = await redis.hGet(sourcePostDeletionIntentsKey, id);
    const intent = parseIntent(raw);
    if (intent) intents.push(intent);
    else if (raw === undefined) stale.push(id);
    else await deferUnreadableIntent(redis, id, nowMs);
  }
  if (stale.length > 0) await redis.zRem(sourcePostDeletionDueKey, stale);
  return intents;
}

/** How long an unreadable intent waits before it is read again. */
export const unreadableIntentRetryMs = 60 * 60_000;

// Sweep 09A (R-S9-16): a stored intent that can't be read is invalid
// evidence, not proof that no deletion is pending. Only a missing record
// leaves the due index. An unreadable one stays, pushed back so it can't hold
// the front of the queue on every run, and stays visible in the logs.
async function deferUnreadableIntent(
  redis: RedisClient,
  id: string,
  nowMs: number,
): Promise<void> {
  const deferredUntilMs = nowMs + unreadableIntentRetryMs;
  try {
    await redis.zAdd(sourcePostDeletionDueKey, {
      member: id,
      score: deferredUntilMs,
    });
  } catch (error) {
    // The entry keeps its score, so the next run tries again; the other due
    // intents in this batch still run.
    logDiagnostic(
      "error",
      "source_post_deletion_intent_unreadable",
      {
        workflow: "source_post_deletion",
        phase: "due_list",
        intentId: id,
        outcome: "defer_failed",
      },
      error,
    );
    return;
  }
  logDiagnostic("warn", "source_post_deletion_intent_unreadable", {
    workflow: "source_post_deletion",
    phase: "due_list",
    intentId: id,
    outcome: "deferred",
    deferredUntilMs,
  });
}
