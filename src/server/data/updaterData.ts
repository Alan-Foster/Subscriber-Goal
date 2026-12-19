import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";

export const postsKey = "posts";
export const updatesKey = "updater";

export async function trackPost(
  redis: RedisClient,
  postId: string,
  created: Date,
): Promise<void> {
  // #357: one keyed lookup instead of reading every tracked post.
  if ((await redis.zScore(postsKey, postId)) !== undefined) return;
  await redis.zAdd(postsKey, { member: postId, score: created.getTime() });
}

export async function ensureUpdateQueued(
  redis: RedisClient,
  postId: string,
  initialUpdate: Date,
): Promise<void> {
  if ((await redis.zScore(updatesKey, postId)) !== undefined) return;
  await redis.zAdd(updatesKey, {
    member: postId,
    score: initialUpdate.getTime(),
  });
}

export async function untrackPost(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  await redis.zRem(postsKey, [postId]);
}

export async function getTrackedPosts(redis: RedisClient): Promise<string[]> {
  const zRangeResult = await redis.zRange(postsKey, 0, -1);
  return zRangeResult.map((result) => result.member);
}

export const queuedUpdatesReadPageSize = 100;
export const queuedUpdatesReadLimit = 500;

export type QueuedUpdatesReadOptions = {
  pageSize?: number;
  limit?: number;
};

/**
 * #512: bounded, paged read of the update queue (newest first) so request and
 * discovery paths never issue an unbounded `zRange(0, -1)`.
 */
export async function getQueuedUpdates(
  redis: RedisClient,
  {
    pageSize = queuedUpdatesReadPageSize,
    limit = queuedUpdatesReadLimit,
  }: QueuedUpdatesReadOptions = {},
): Promise<string[]> {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const safeLimit = Math.max(0, Math.floor(limit));
  const result: string[] = [];
  const seen = new Set<string>();
  let capped = false;
  for (let offset = 0; offset < safeLimit; offset += safePageSize) {
    const count = Math.min(safePageSize, safeLimit - offset);
    const page = await redis.zRange(updatesKey, offset, offset + count - 1, {
      by: "rank",
      reverse: true,
    });
    if (page.length === 0) break;
    for (const entry of page) {
      if (seen.has(entry.member)) continue;
      seen.add(entry.member);
      result.push(entry.member);
    }
    if (page.length < count) break;
    if (offset + safePageSize >= safeLimit) capped = true;
  }
  if (capped) {
    logDiagnostic("info", "queued_updates_read_capped", {
      workflow: "updater_data",
      limit: safeLimit,
      pageSize: safePageSize,
      returned: result.length,
    });
  }
  return result;
}

/**
 * #398: one page of the update queue, oldest first, limited to posts queued
 * at or before `maxScore` (scores are epoch milliseconds). The posts updater
 * reads pages instead of the whole queue.
 */
export type QueuedUpdatesPageRange = {
  minScore: number;
  maxScore: number;
  offset: number;
  count: number;
};

export async function getQueuedUpdatesPage(
  redis: RedisClient,
  { minScore, maxScore, offset, count }: QueuedUpdatesPageRange,
): Promise<Array<{ member: string; score: number }>> {
  return await redis.zRange(updatesKey, minScore, maxScore, {
    by: "score",
    limit: { offset, count },
  });
}

export async function queueUpdate(
  redis: RedisClient,
  postId: string,
  lastUpdate: Date,
): Promise<void> {
  await redis.zAdd(updatesKey, { member: postId, score: lastUpdate.getTime() });
}

export async function queueUpdates(
  redis: RedisClient,
  postIds: string[],
): Promise<void> {
  const members = postIds.map((postId) => ({
    member: postId,
    score: Date.now(),
  }));
  await redis.zAdd(updatesKey, ...members);
}

export async function cancelUpdates(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  await redis.zRem(updatesKey, [postId]);
}
