import type { RedisClient } from "../types";
import { parseList } from "./subscriberTrackingRecord";

// #382: the posts whose recent-subscriber order entry names a user, keyed by
// user ID, so an erasure finds that user's entries with one keyed lookup
// instead of scanning every post's fields. Written in the same transaction as
// the order entry. A post leaves a user's list when a newer subscriber
// replaces that order or an erasure scrubs it, and the field is deleted when
// its list is empty.
export const recentSubscriberOrderPostsByUserIdKey =
  "recent_subscriber_order_posts_by_user_id_v1";

/** A transaction, or the client itself where no transaction is available. */
type HashWriter = {
  hSet(key: string, fields: Record<string, string>): Promise<unknown>;
  hDel(key: string, fields: string[]): Promise<unknown>;
};

/** Each affected user's next post list; an empty list deletes the field. */
export type OrderIndexUpdates = Map<string, string[]>;

/**
 * Plans the index change for one post whose order entry moves from
 * `previousUserId` to `nextUserId` (undefined when the entry is scrubbed).
 * The caller must watch the index key.
 */
export async function planOrderIndexMove(
  redis: RedisClient,
  postId: string,
  nextUserId: string | undefined,
  previousUserId: string | undefined,
): Promise<OrderIndexUpdates> {
  const updates: OrderIndexUpdates = new Map();
  const affected = [
    ...new Set([previousUserId, nextUserId].filter(Boolean)),
  ] as string[];
  for (const userId of affected) {
    const posts = parseList(
      await redis.hGet(recentSubscriberOrderPostsByUserIdKey, userId),
    ).filter((id) => id !== postId);
    updates.set(userId, userId === nextUserId ? [...posts, postId] : posts);
  }
  return updates;
}

export async function writeOrderIndexUpdates(
  writer: HashWriter,
  updates: OrderIndexUpdates,
): Promise<void> {
  const kept: Record<string, string> = {};
  const empty: string[] = [];
  for (const [userId, posts] of updates) {
    if (posts.length > 0) kept[userId] = JSON.stringify([...new Set(posts)]);
    else empty.push(userId);
  }
  if (Object.keys(kept).length > 0)
    await writer.hSet(recentSubscriberOrderPostsByUserIdKey, kept);
  if (empty.length > 0)
    await writer.hDel(recentSubscriberOrderPostsByUserIdKey, empty);
}
