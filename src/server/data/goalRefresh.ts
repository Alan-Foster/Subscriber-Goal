import type { LinkId, RedditClient, RedisClient } from "../types";
import {
  subscriberGoalsKey,
  postRecentSubscriberSuffix,
  postRecentSubscriberOrderSuffix,
} from "./subGoalStorage";
import {
  recentSubscriberPostsByUsernameKey,
  parsePostIdList,
  stringifyPostIdList,
} from "./recentSubscribers";
import { parseRecentSubscriberOrder } from "./recentSubscriberOrder";
import {
  recentSubscriberOrderPostsByUserIdKey,
  planOrderIndexMove,
  writeOrderIndexUpdates,
} from "./recentSubscriberOrderIndex";
import { runWatchedTransaction } from "../utils/watchedTransaction";

// One installation-local handoff, removed after verification. Keep exhausted
// evidence for repair rather than expiring the only remaining copy of a goal.
export const goalRefreshKey = "subscriber_goal_refresh_v1";

export async function hasActiveGoalRefreshHandoff(
  redis: RedisClient,
): Promise<boolean> {
  const source = await redis.hGet(goalRefreshKey, "source");
  if (!source) return false;
  return (await redis.hGet(goalRefreshKey, "exhausted")) === undefined;
}

export async function copyRefreshJoin(
  redis: RedisClient,
  source: string,
  target: string,
) {
  await runWatchedTransaction({
    redis,
    attempts: 3,
    keys: [
      subscriberGoalsKey,
      recentSubscriberPostsByUsernameKey,
      recentSubscriberOrderPostsByUserIdKey,
      goalRefreshKey,
    ],
    exhaustedError: () => new Error("Refresh join changed during transfer"),
    prepare: async () => {
      const [name, raw, current, order, copied] = await Promise.all([
        redis.hGet(subscriberGoalsKey, source + postRecentSubscriberSuffix),
        redis.hGet(
          subscriberGoalsKey,
          source + postRecentSubscriberOrderSuffix,
        ),
        redis.hGet(subscriberGoalsKey, target + postRecentSubscriberSuffix),
        redis.hGet(
          subscriberGoalsKey,
          target + postRecentSubscriberOrderSuffix,
        ),
        redis.hGet(goalRefreshKey, "copied"),
      ]);
      if (copied || current || order || (!name && !raw))
        return { result: false };
      const parsed = parseRecentSubscriberOrder(raw);
      if (raw && !parsed) throw new Error("Invalid source join");
      const key = name?.trim().toLowerCase();
      const posts = key
        ? parsePostIdList(
            await redis.hGet(recentSubscriberPostsByUsernameKey, key),
          )
        : [];
      if (key && !posts.includes(source)) return { result: false };
      const changes = await planOrderIndexMove(
        redis,
        target,
        parsed?.userId,
        undefined,
      );
      return {
        result: true,
        write: async (tx) => {
          await tx.hSet(subscriberGoalsKey, {
            [target + postRecentSubscriberSuffix]: name ?? "",
            [target + postRecentSubscriberOrderSuffix]: raw ?? "",
          });
          if (key)
            await tx.hSet(recentSubscriberPostsByUsernameKey, {
              [key]: stringifyPostIdList([...posts, target]),
            });
          await writeOrderIndexUpdates(tx, changes);
          await tx.hSet(goalRefreshKey, { copied: "yes" });
        },
      };
    },
  });
}
// Never strand a marker without a corresponding creation operation. A failed
// transaction leaves the claimed operation eligible for its first submission.
export async function reserveRefreshSubmission(
  redis: RedisClient,
  operationKey: string,
  sourceId: string,
  marker: string,
  fields: Record<string, string>,
) {
  await runWatchedTransaction({
    redis,
    keys: [goalRefreshKey, operationKey],
    attempts: 3,
    exhaustedError: () => new Error("Refresh submission reservation contended"),
    prepare: async () => {
      const [source, phase, existing, status, claimedMarker] =
        await Promise.all([
          redis.hGet(goalRefreshKey, "source"),
          redis.hGet(goalRefreshKey, "phase"),
          redis.hGet(goalRefreshKey, "marker"),
          redis.hGet(operationKey, "status"),
          redis.hGet(operationKey, "submissionMarker"),
        ]);
      if (
        source !== sourceId ||
        phase !== "confirmed" ||
        existing !== undefined ||
        status !== "claimed" ||
        claimedMarker !== marker
      )
        throw new Error("Refresh submission reservation changed");
      return {
        result: true,
        write: async (tx) => {
          await tx.hSet(goalRefreshKey, { marker });
          await tx.hSet(operationKey, fields);
        },
      };
    },
  });
}

export async function verifyRefreshMarker(
  redis: RedisClient,
  reddit: RedditClient,
  id: LinkId,
) {
  const [expected, actual] = await Promise.all([
    redis.hGet(goalRefreshKey, "marker"),
    reddit.getPostData(id),
  ]);
  if (!expected || actual?.submissionMarker !== expected)
    throw new Error("Unconfirmed Refresh submission marker");
}
