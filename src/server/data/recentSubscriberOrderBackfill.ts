import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { parseRecentSubscriberOrder } from "./recentSubscriberOrder";
import { recentSubscriberOrderPostsByUserIdKey } from "./recentSubscriberOrderIndex";
import { parsePostIdList, stringifyPostIdList } from "./recentSubscribers";
import {
  postRecentSubscriberOrderSuffix,
  subscriberGoalsKey,
} from "./subGoalStorage";
import { execWatchedTransaction } from "../utils/watchedTransaction";

// #382: order entries written before the per-user index existed are found by
// a bounded maintenance sweep that saves its cursor in this hash (fields
// `cursor`, `pass`, `status`). Erasure skips its own scan of every post only
// once `status` is `complete`. The hash is a few fields and is kept as the
// completion marker, like the other migration state hashes.
export const recentSubscriberOrderBackfillKey =
  "recent_subscriber_order_index_backfill_v1";

// Two full passes: an entry an older app version wrote behind the first
// pass's cursor during the upgrade is found by the second.
export const recentSubscriberOrderBackfillPasses = 2;
// The same page size as erasure's own sweep of these fields.
const pageSize = 500;
const maxPagesPerRun = 5;
const maxAttempts = 3;

export type RecentSubscriberOrderBackfillSummary = {
  pages: number;
  indexed: number;
  pass: number;
  status: "running" | "complete";
};

type PageResult = { indexed: number; pass: number; complete: boolean };

export async function isRecentSubscriberOrderBackfillComplete(
  redis: RedisClient,
): Promise<boolean> {
  return (
    (await redis.hGet(recentSubscriberOrderBackfillKey, "status")) ===
    "complete"
  );
}

export async function processRecentSubscriberOrderBackfill(
  redis: RedisClient,
  hasTime: () => boolean,
): Promise<RecentSubscriberOrderBackfillSummary | { skipped: string }> {
  if (await isRecentSubscriberOrderBackfillComplete(redis))
    return { skipped: "complete" };
  const summary: RecentSubscriberOrderBackfillSummary = {
    pages: 0,
    indexed: 0,
    pass: 1,
    status: "running",
  };
  while (summary.pages < maxPagesPerRun && hasTime()) {
    const page = await backfillPage(redis);
    summary.pages += 1;
    summary.indexed += page.indexed;
    summary.pass = page.pass;
    if (page.complete) {
      summary.status = "complete";
      logDiagnostic("info", "recent_subscriber_order_backfill_complete", {
        workflow: "recent_subscriber_order_backfill",
        passes: recentSubscriberOrderBackfillPasses,
      });
      break;
    }
  }
  return summary;
}

async function backfillPage(redis: RedisClient): Promise<PageResult> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // Watching the goals hash makes a page conflict with an erasure that
    // scrubs an entry it read, so a scrubbed user is never indexed again.
    const tx = await redis.watch(
      subscriberGoalsKey,
      recentSubscriberOrderPostsByUserIdKey,
      recentSubscriberOrderBackfillKey,
    );
    let inMulti = false;
    try {
      const [status, cursorRaw, passRaw] = await Promise.all([
        redis.hGet(recentSubscriberOrderBackfillKey, "status"),
        redis.hGet(recentSubscriberOrderBackfillKey, "cursor"),
        redis.hGet(recentSubscriberOrderBackfillKey, "pass"),
      ]);
      const pass = Number(passRaw ?? 1) || 1;
      if (status === "complete") {
        await tx.unwatch();
        return { indexed: 0, pass, complete: true };
      }
      const page = await redis.hScan(
        subscriberGoalsKey,
        Number(cursorRaw ?? 0) || 0,
        `*${postRecentSubscriberOrderSuffix}`,
        pageSize,
      );
      const updates = await planBackfillUpdates(redis, page.fieldValues);
      const next = nextState(page.cursor, pass);
      await tx.multi();
      inMulti = true;
      if (Object.keys(updates).length > 0)
        await tx.hSet(recentSubscriberOrderPostsByUserIdKey, updates);
      await tx.hSet(recentSubscriberOrderBackfillKey, next);
      if ((await execWatchedTransaction(tx)).length > 0)
        return {
          indexed: Object.keys(updates).length,
          pass: Number(next.pass),
          complete: next.status === "complete",
        };
    } catch (error) {
      await closeFailedTransaction(tx, inMulti);
      throw error;
    }
  }
  // Retried by the next run; the cron summary counts repeated failures.
  throw new Error("recent_subscriber_order_backfill_conflict");
}

function nextState(cursor: number, pass: number): Record<string, string> {
  if (cursor) return { cursor: String(cursor), pass: String(pass) };
  if (pass < recentSubscriberOrderBackfillPasses)
    return { cursor: "0", pass: String(pass + 1) };
  return { cursor: "0", pass: String(pass), status: "complete" };
}

/** The changed index fields for one page: each user's list plus missing posts. */
async function planBackfillUpdates(
  redis: RedisClient,
  rows: { field: string; value: string }[],
): Promise<Record<string, string>> {
  const found = new Map<string, string[]>();
  for (const { field, value } of rows) {
    if (!field.endsWith(postRecentSubscriberOrderSuffix)) continue;
    const userId = parseRecentSubscriberOrder(value)?.userId;
    if (!userId) continue;
    const postId = field.slice(0, -postRecentSubscriberOrderSuffix.length);
    found.set(userId, [...(found.get(userId) ?? []), postId]);
  }
  const users = [...found];
  const stored = await Promise.all(
    users.map(([userId]) =>
      redis.hGet(recentSubscriberOrderPostsByUserIdKey, userId),
    ),
  );
  const updates: Record<string, string> = {};
  for (const [index, [userId, postIds]] of users.entries()) {
    const existing = parsePostIdList(stored[index]);
    const missing = postIds.filter((postId) => !existing.includes(postId));
    if (missing.length > 0)
      updates[userId] = stringifyPostIdList([...existing, ...missing]);
  }
  return updates;
}

async function closeFailedTransaction(
  tx: Awaited<ReturnType<RedisClient["watch"]>>,
  inMulti: boolean,
): Promise<void> {
  try {
    await (inMulti ? tx.discard() : tx.unwatch());
  } catch {
    // diagnostic-allow-silent: preserve the original backfill error, which the cron step logs.
  }
}
