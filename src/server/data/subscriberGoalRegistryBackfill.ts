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
// Registry scores are creation times. A legacy post's creation time is not
// stored, so it sorts before every post registered by current code.
const legacyPostScore = 0;

export type SubscriberGoalRegistryBackfillSummary = {
  pages: number;
  registered: number;
  pass: number;
  status: "running" | "complete";
};

type PageResult = { registered: number; pass: number; complete: boolean };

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
    const page = await backfillPage(redis);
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

// Watching the registry makes a page conflict with a retirement that removes
// a post it read, so a retired post is not registered again. The cursor is
// saved in the same transaction as the page's registrations.
async function backfillPage(redis: RedisClient): Promise<PageResult> {
  return runWatchedTransaction({
    redis,
    keys: [subscriberGoalPostRegistryKey, subscriberGoalRegistryBackfillKey],
    attempts: maxAttempts,
    prepare: async () => {
      const [status, cursorRaw, passRaw] = await Promise.all([
        redis.hGet(subscriberGoalRegistryBackfillKey, "status"),
        redis.hGet(subscriberGoalRegistryBackfillKey, "cursor"),
        redis.hGet(subscriberGoalRegistryBackfillKey, "pass"),
      ]);
      const pass = Number(passRaw ?? 1) || 1;
      if (status === "complete")
        return { result: { registered: 0, pass, complete: true } };
      const page = await redis.hScan(
        subscriberGoalsKey,
        Number(cursorRaw ?? 0) || 0,
        undefined,
        pageSize,
      );
      const missing = await unregisteredLivePosts(redis, page.fieldValues);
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

/** Goal posts on this page that are neither registered nor retired. */
async function unregisteredLivePosts(
  redis: RedisClient,
  rows: { field: string; value: string }[],
): Promise<string[]> {
  const postIds = [
    ...new Set(
      rows
        .map(persistedGoalPostIdFromField)
        .filter((postId): postId is string => !!postId && isLinkId(postId)),
    ),
  ];
  const states = await Promise.all(
    postIds.map(async (postId) => {
      const score = await redis.zScore(subscriberGoalPostRegistryKey, postId);
      if (score !== undefined) return false;
      return !(await redis.get(retirementTombstoneKey(postId)));
    }),
  );
  return postIds.filter((_, index) => states[index]);
}
