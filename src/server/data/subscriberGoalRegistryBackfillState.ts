import type { RedisClient } from "../types";

// #357: goal posts stored before the post registry existed are registered by
// a bounded maintenance sweep that saves its cursor in this hash (fields
// `cursor`, `pass`, `status`). Request paths stop scanning every stored
// goal field only once `status` is `complete`. The hash is a few fields and
// is kept as the completion marker, like the other migration state hashes.
export const subscriberGoalRegistryBackfillKey =
  "subscriber_goal_post_registry_backfill_v1";

export async function isSubscriberGoalRegistryBackfillComplete(
  redis: RedisClient,
): Promise<boolean> {
  return (
    (await redis.hGet(subscriberGoalRegistryBackfillKey, "status")) ===
    "complete"
  );
}
