import type { RedisClient } from "../types";
import { parsePostIdList, stringifyPostIdList } from "./recentSubscribers";

// #382: the posts whose recent-subscriber order entry names a user, keyed by
// user ID, so an erasure finds that user's entries with one keyed lookup
// instead of scanning every post's fields. Written in the same transaction as
// the order entry. A field is removed when the user's erasure clears it, and a
// post moves out of a user's list when a newer subscriber replaces that order.
export const recentSubscriberOrderPostsByUserIdKey =
  "recent_subscriber_order_posts_by_user_id_v1";

type Transaction = Awaited<ReturnType<RedisClient["watch"]>>;

/** Each affected user's next post list; an empty list deletes the field. */
export type OrderIndexUpdates = Map<string, string[]>;

/**
 * Plans the index change for one post whose order entry moves from
 * `previousUserId` to `nextUserId`. The caller must watch the index key.
 */
export async function planOrderIndexMove(
  redis: RedisClient,
  postId: string,
  nextUserId: string,
  previousUserId: string | undefined,
): Promise<OrderIndexUpdates> {
  const updates: OrderIndexUpdates = new Map();
  const affected = new Set([previousUserId, nextUserId].filter(Boolean));
  for (const userId of affected as Set<string>) {
    const posts = parsePostIdList(
      await redis.hGet(recentSubscriberOrderPostsByUserIdKey, userId),
    ).filter((id) => id !== postId);
    updates.set(userId, userId === nextUserId ? [...posts, postId] : posts);
  }
  return updates;
}

export async function writeOrderIndexUpdates(
  tx: Transaction,
  updates: OrderIndexUpdates,
): Promise<void> {
  const kept: Record<string, string> = {};
  const empty: string[] = [];
  for (const [userId, posts] of updates) {
    if (posts.length > 0) kept[userId] = stringifyPostIdList(posts);
    else empty.push(userId);
  }
  if (Object.keys(kept).length > 0)
    await tx.hSet(recentSubscriberOrderPostsByUserIdKey, kept);
  if (empty.length > 0)
    await tx.hDel(recentSubscriberOrderPostsByUserIdKey, empty);
}
