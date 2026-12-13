import { logDiagnostic } from "../../shared/diagnostics";
import { autoCreateNextGoalSuccessorsKey } from "./autoCreateNextGoalSchedule";
import { isLinkId, type LinkId, type RedisClient } from "../types";
import { runWatchedTransaction } from "../utils/watchedTransaction";

export const retiredSubscriberGoalKeyPrefix = "retired_subscriber_goal_v1";
export const retiredSubscriberGoalTtlSeconds = 30 * 24 * 60 * 60;

export function retirementTombstoneKey(postId: string): string {
  return `${retiredSubscriberGoalKeyPrefix}:${postId}`;
}

// Cleanup removes old mappings in pages, after the tombstone is visible.
export async function getUnretiredGoalSuccessor(
  redis: RedisClient,
  sourcePostId: string,
): Promise<LinkId | undefined> {
  const successor = await redis.hGet(
    autoCreateNextGoalSuccessorsKey,
    sourcePostId,
  );
  if (
    successor &&
    isLinkId(successor) &&
    (await redis.get(retirementTombstoneKey(successor))) === undefined
  )
    return successor;
}

// A writer can have selected either post before a retirement began. Watch
// both tombstones so that writer cannot put back links a scan already passed.
export async function saveLiveGoalSuccessor(
  redis: RedisClient,
  sourcePostId: string,
  successorPostId: LinkId,
): Promise<boolean> {
  const sourceKey = retirementTombstoneKey(sourcePostId);
  const successorKey = retirementTombstoneKey(successorPostId);
  const saved = await runWatchedTransaction({
    redis,
    keys: [sourceKey, successorKey],
    attempts: 3,
    prepare: async () => {
      const [source, successor] = await Promise.all([
        redis.get(sourceKey),
        redis.get(successorKey),
      ]);
      if (source !== undefined || successor !== undefined)
        return { result: false };
      return {
        result: true,
        write: async (tx) => {
          await tx.hSet(autoCreateNextGoalSuccessorsKey, {
            [sourcePostId]: successorPostId,
          });
        },
      };
    },
    exhaustedError: () =>
      new Error("Retirement changed while saving a successor"),
  });
  if (!saved)
    logDiagnostic("info", "auto_goal_successor_mapping_skipped", {
      workflow: "auto_create_next_goal",
      sourcePostId,
      postId: successorPostId,
      reason: "post_retired",
    });
  return saved;
}
