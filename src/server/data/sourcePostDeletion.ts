import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import type { LinkId, RedisClient, SubredditId } from "../types";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";
import { runWatchedTransaction } from "../utils/watchedTransaction";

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

export function parseSourcePostDeletionIntent(
  raw: string | undefined,
  intentId: string,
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
      logDiagnosticOnce(intentId, "warn", "persisted_record_shape_invalid", {
        workflow: "source_post_deletion",
        phase: "intent_decode",
        postId: typeof value.postId === "string" ? value.postId : undefined,
        record: "R-S9-16",
      });
      return undefined;
    }
    return value as SourcePostDeletionIntent;
  } catch (error) {
    // diagnostic-allow-silent: logDiagnosticOnce reports the decode error per intent.
    logDiagnosticOnce(
      intentId,
      "warn",
      "persisted_json_invalid",
      { workflow: "source_post_deletion", phase: "intent_decode", intentId },
      error,
    );
    return undefined;
  }
}

export async function getSourcePostDeletionIntent(
  redis: RedisClient,
  intentId: string,
): Promise<SourcePostDeletionIntent | undefined> {
  return (await readSourcePostDeletionIntent(redis, intentId)).intent;
}

export async function readSourcePostDeletionIntent(
  redis: RedisClient,
  intentId: string,
): Promise<{
  raw: string | undefined;
  intent: SourcePostDeletionIntent | undefined;
}> {
  const raw = await redis.hGet(sourcePostDeletionIntentsKey, intentId);
  return { raw, intent: parseSourcePostDeletionIntent(raw, intentId) };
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
  options: { nowMs?: number; limit?: number; fail?: CronFailureReporter } = {},
): Promise<SourcePostDeletionIntent[]> {
  const { nowMs = Date.now(), fail = ignoreCronFailure } = options;
  const limit = Math.max(1, Math.min(25, Math.floor(options.limit ?? 10)));
  const indexed = await redis.zRange(sourcePostDeletionDueKey, 0, limit - 1);
  const intents: SourcePostDeletionIntent[] = [];
  for (const entry of indexed) {
    if (entry.score > nowMs) break;
    const { raw, intent } = await readSourcePostDeletionIntent(
      redis,
      entry.member,
    );
    if (intent) intents.push(intent);
    else if (raw === undefined) await updateDueIntent(redis, entry, raw);
    else await deferUnreadableIntent(redis, entry, raw, nowMs, fail);
  }
  return intents;
}

type DueIntentEntry = { member: string; score: number };

// The delete form can advance an intent while the cron is reading the index.
async function updateDueIntent(
  redis: RedisClient,
  { member, score }: DueIntentEntry,
  expectedRaw: string | undefined,
  nextAttemptMs?: number,
): Promise<boolean> {
  return runWatchedTransaction({
    redis,
    keys: [sourcePostDeletionIntentsKey, sourcePostDeletionDueKey],
    attempts: 3,
    prepare: async () => {
      const [raw, currentScore] = await Promise.all([
        redis.hGet(sourcePostDeletionIntentsKey, member),
        redis.zScore(sourcePostDeletionDueKey, member),
      ]);
      if (raw !== expectedRaw || currentScore !== score)
        return { result: false };
      return {
        result: true,
        write: async (tx) => {
          if (nextAttemptMs === undefined) {
            await tx.zRem(sourcePostDeletionDueKey, [member]);
          } else {
            await tx.zAdd(sourcePostDeletionDueKey, {
              member,
              score: nextAttemptMs,
            });
          }
        },
      };
    },
    exhaustedError: () =>
      new Error(
        "Source deletion due index changed during every update attempt.",
      ),
  });
}

/** How long an unreadable intent waits before it is read again. */
export const unreadableIntentRetryMs = 60 * 60_000;

async function deferUnreadableIntent(
  redis: RedisClient,
  entry: DueIntentEntry,
  expectedRaw: string,
  nowMs: number,
  fail: CronFailureReporter,
): Promise<void> {
  const deferredUntilMs = nowMs + unreadableIntentRetryMs;
  const intentId = entry.member;
  const event = "source_post_deletion_intent_unreadable";
  const context = {
    workflow: "source_post_deletion",
    phase: "due_list",
    intentId,
  };
  try {
    if (!(await updateDueIntent(redis, entry, expectedRaw, deferredUntilMs)))
      return;
    logDiagnosticOnce(intentId, "warn", event, {
      ...context,
      outcome: "deferred",
      deferredUntilMs,
    });
  } catch (error) {
    // Leave the entry due and continue the rest of this batch.
    logDiagnostic(
      "error",
      event,
      { ...context, outcome: "defer_failed" },
      error,
    );
  }
  fail("source_post_deletion:intent_unreadable:" + intentId);
}
