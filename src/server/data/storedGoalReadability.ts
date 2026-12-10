import type { RedisClient } from "../types";
import {
  postCompletedTimeSuffix,
  postGoalSuffix,
  subscriberGoalsKey,
} from "./subGoalData";

/**
 * True when a goal's stored target or completion time is present but did not
 * parse. That is unknown, not "gone": callers defer instead of cancelling or
 * rejecting (03A R-W5-07, 03B R-W7-11). A field that is absent stays absent.
 */
export async function hasUnreadableStoredGoal(
  redis: Pick<RedisClient, "hMGet">,
  postId: string,
  parsed: { goal?: number; completedTime?: number },
): Promise<boolean> {
  const [storedGoal, storedCompletedTime] = await redis.hMGet(
    subscriberGoalsKey,
    [`${postId}${postGoalSuffix}`, `${postId}${postCompletedTimeSuffix}`],
  );
  return (
    (!(Number(parsed.goal) > 0) && !!storedGoal?.trim()) ||
    (!parsed.completedTime && !!storedCompletedTime?.trim())
  );
}
