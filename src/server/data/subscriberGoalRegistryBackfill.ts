import { logDiagnostic } from "../../shared/diagnostics";
import { isLinkId, type RedisClient } from "../types";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import { retirementTombstoneKey } from "./postRetirementState";
import { subscriberGoalsKey } from "./subGoalStorage";
import { persistedGoalPostIdFromField } from "./subscriberGoalCandidates";
import { subscriberGoalPostRegistryKey } from "./subscriberGoalPostRegistry";
import {
  isSubscriberGoalRegistryBackfillComplete,
  subscriberGoalRegistryBackfillKey,
} from "./subscriberGoalRegistryBackfillState";

// Two full passes: a post an older app version stored behind the first
// pass's cursor during the upgrade (without registering it) is found by the
// second.
export const subscriberGoalRegistryBackfillPasses = 2;
// The same page size as the request-path scan this replaces.
const pageSize = 500;
const maxPagesPerRun = 5;
const maxAttempts = 3;
// Bounds the parallel membership and tombstone reads one page starts.
const readChunkSize = 50;
// Registry scores are creation times. A legacy post's creation time is not
// stored, so it sorts before every post registered by current code.
const legacyPostScore = 0;

export type SubscriberGoalRegistryBackfillSummary = {
  pages: number;
  registered: number;
  pass: number;
  status: "running" | "complete";
};

type PageResult = {
  registered: number;
  pass: number;
  complete: boolean;
  /** The deadline passed mid-page; nothing was written. */
  deferred?: boolean;
};

export async function processSubscriberGoalRegistryBackfill(
  redis: RedisClient,
  hasTime: () => boolean,
): Promise<SubscriberGoalRegistryBackfillSummary | { skipped: string }> {
  if (await isSubscriberGoalRegistryBackfillComplete(redis))
    return { skipped: "complete" };
  const summary: SubscriberGoalRegistryBackfillSummary = {
    pages: 0,
    registered: 0,
    pass: 1,
    status: "running",
  };
  while (summary.pages < maxPagesPerRun && hasTime()) {
    const page = await backfillPage(redis, hasTime);
    if (page.deferred) break;
    summary.pages += 1;
    summary.registered += page.registered;
    summary.pass = page.pass;
    if (page.complete) {
      summary.status = "complete";
      logDiagnostic("info", "subscriber_goal_registry_backfill_complete", {
        workflow: "subscriber_goal_registry_backfill",
        passes: subscriberGoalRegistryBackfillPasses,
      });
      break;
    }
  }
  return summary;
}

// The page watches the tombstone of every post it registers before reading
// it, so a retirement that writes the tombstone before EXEC conflicts with
// the page. (A legacy post has no registry entry, so retirement's ZREM alone
// would not.) The cursor is saved in the same transaction as the page's
// registrations. Once the deadline passes, the page writes nothing and the
// saved cursor is where the next run starts.
async function backfillPage(
  redis: RedisClient,
  hasTime: () => boolean,
): Promise<PageResult> {
  const deferred = (pass: number): PageResult => ({
    registered: 0,
    pass,
    complete: false,
    deferred: true,
  });
  return runWatchedTransaction({
    redis,
    keys: [subscriberGoalPostRegistryKey, subscriberGoalRegistryBackfillKey],
    attempts: maxAttempts,
    prepare: async (tx) => {
      const [status, cursorRaw, passRaw] = await Promise.all([
        redis.hGet(subscriberGoalRegistryBackfillKey, "status"),
        redis.hGet(subscriberGoalRegistryBackfillKey, "cursor"),
        redis.hGet(subscriberGoalRegistryBackfillKey, "pass"),
      ]);
      const pass = Number(passRaw ?? 1) || 1;
      if (status === "complete")
        return { result: { registered: 0, pass, complete: true } };
      if (!hasTime()) return { result: deferred(pass) };
      const page = await redis.hScan(
        subscriberGoalsKey,
        Number(cursorRaw ?? 0) || 0,
        undefined,
        pageSize,
      );
      const missing = await unregisteredLivePosts(
        redis,
        tx,
        page.fieldValues,
        hasTime,
      );
      if (!missing) return { result: deferred(pass) };
      const next = nextState(page.cursor, pass);
      return {
        result: {
          registered: missing.length,
          pass: Number(next.pass),
          complete: next.status === "complete",
        },
        write: async (tx) => {
          if (missing.length > 0)
            await tx.zAdd(
              subscriberGoalPostRegistryKey,
              ...missing.map((member) => ({ member, score: legacyPostScore })),
            );
          await tx.hSet(subscriberGoalRegistryBackfillKey, next);
        },
      };
    },
    // Retried by the next run; the cron summary counts repeated failures.
    exhaustedError: () =>
      new Error("subscriber_goal_registry_backfill_conflict"),
  });
}

function nextState(cursor: number, pass: number): Record<string, string> {
  if (cursor) return { cursor: String(cursor), pass: String(pass) };
  if (pass < subscriberGoalRegistryBackfillPasses)
    return { cursor: "0", pass: String(pass + 1) };
  return { cursor: "0", pass: String(pass), status: "complete" };
}

/**
 * Goal posts on this page that are neither registered nor retired, or
 * undefined when the deadline passed before every read was issued.
 */
async function unregisteredLivePosts(
  redis: RedisClient,
  tx: { watch(...keys: string[]): Promise<unknown> },
  rows: { field: string; value: string }[],
  hasTime: () => boolean,
): Promise<string[] | undefined> {
  const postIds = [
    ...new Set(
      rows
        .map(persistedGoalPostIdFromField)
        .filter((postId): postId is string => !!postId && isLinkId(postId)),
    ),
  ];
  const live: string[] = [];
  for (let start = 0; start < postIds.length; start += readChunkSize) {
    if (!hasTime()) return undefined;
    const chunk = postIds.slice(start, start + readChunkSize);
    const scores = await Promise.all(
      chunk.map((postId) =>
        redis.zScore(subscriberGoalPostRegistryKey, postId),
      ),
    );
    const unregistered = chunk.filter((_, i) => scores[i] === undefined);
    if (unregistered.length === 0) continue;
    // WATCH before GET: a tombstone written after this point fails EXEC.
    await tx.watch(...unregistered.map(retirementTombstoneKey));
    const tombstones = await Promise.all(
      unregistered.map((postId) => redis.get(retirementTombstoneKey(postId))),
    );
    live.push(...unregistered.filter((_, i) => !tombstones[i]));
  }
  return live;
}
