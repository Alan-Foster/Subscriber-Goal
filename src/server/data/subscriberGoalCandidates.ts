import type { RedisClient } from "../types";
import {
  postGoalSuffix,
  postHeightSuffix,
  postKindSuffix,
  subscriberGoalsKey,
} from "./subGoalData";
import { getRegisteredSubscriberGoalPosts } from "./subscriberGoalPostRegistry";
import { getQueuedUpdates, getTrackedPosts } from "./updaterData";
import { isSubscriberGoalRegistryBackfillComplete } from "./subscriberGoalRegistryBackfillState";
import {
  ctaOnlyPostKind,
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
} from "../../shared/postKind";

export async function getSubscriberGoalCandidatePostIds(
  redis: RedisClient,
): Promise<string[]> {
  // The persisted read checks the backfill marker first. Reading the registry
  // only after it means a backfill that completes in between cannot drop a
  // legacy post from both lists.
  const persisted = await getPersistedSubscriberGoalPostIds(redis);
  const [registered, tracked, queued] = await Promise.all([
    getRegisteredSubscriberGoalPosts(redis),
    getTrackedPosts(redis),
    getQueuedUpdates(redis),
  ]);
  return [...new Set([...registered, ...tracked, ...queued, ...persisted])];
}

/**
 * #357: posts whose stored goal fields predate the registry are only in
 * `subscriberGoalsKey`. Until the registry backfill has finished, this still
 * scans those fields (the old behavior). Afterwards the registry holds every
 * goal post, so request paths stop scanning and this returns nothing.
 */
export async function getPersistedSubscriberGoalPostIds(
  redis: RedisClient,
): Promise<string[]> {
  if (await isSubscriberGoalRegistryBackfillComplete(redis)) return [];
  const postIds = new Set<string>();
  let cursor = 0;
  do {
    const page = await redis.hScan(subscriberGoalsKey, cursor, undefined, 500);
    cursor = page.cursor;
    for (const row of page.fieldValues) {
      const postId = persistedGoalPostIdFromField(row);
      if (postId) postIds.add(postId);
    }
  } while (cursor !== 0);
  return [...postIds];
}

/** The goal post a stored goal field marks as app-made, if it marks one. */
export function persistedGoalPostIdFromField({
  field,
  value,
}: {
  field: string;
  value: string;
}): string | undefined {
  if (
    field.endsWith(postKindSuffix) &&
    (value === subscriberGoalPostKind ||
      value === subscribeOnlyPostKind ||
      value === ctaOnlyPostKind)
  )
    return field.slice(0, -postKindSuffix.length);
  if (
    field.endsWith(postGoalSuffix) &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0
  )
    return field.slice(0, -postGoalSuffix.length);
  if (field.endsWith(postHeightSuffix) && (value === "tiny" || value === "cta"))
    return field.slice(0, -postHeightSuffix.length);
  return undefined;
}
