import type { RedisClient } from "../types";
import {
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
} from "./subscriberStatsKeys";

// #361: the join log and its per-user member list are write-only. Every
// install ran the user_id_hash_v1 index migration (0.13.1, then the 1.0.0
// force-update), and lookups read the per-user hashes instead. Deleting both
// keys is safe to repeat; a failure is reported by the caller's repair phase.
export async function removeRetiredSubscriberStatsLog(
  redis: RedisClient,
): Promise<number> {
  const keys = [subscriberStatsKey, subscriberStatsLegacyMembersByUserIdKey];
  const present = await redis.exists(...keys);
  if (present === 0) {
    console.info(
      "[subscriberStatsRemoval] skipped retired log removal: reason=already_removed",
    );
    return 0;
  }
  await redis.del(...keys);
  console.info(
    `[subscriberStatsRemoval] removed retired keys: count=${present}`,
  );
  return present;
}
