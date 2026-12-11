import type { RedisClient } from "../types";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  subscriberTrackingGenerationKey,
  subscriberTrackingPendingByOperationKey,
  subscriberTrackingPendingByUserKey,
  subscriberTrackingQueueKey,
  subscriberTrackingUsernameToUserIdKey,
} from "./subscriberTrackingKeys";
import {
  decode,
  decodePendingUsernameOwnership,
  generationExpiration,
  normalizeUsername,
} from "./subscriberTrackingRecord";

export async function invalidateSubscriberTracking(
  redis: RedisClient,
  userId: string,
  knownUsernames: readonly string[] = [],
): Promise<string> {
  const nextGeneration = crypto.randomUUID();
  await writeErasureFence(redis, userId, nextGeneration);
  await clearPendingUsernameOwnership(
    redis,
    userId,
    nextGeneration,
    knownUsernames,
  );
  return nextGeneration;
}

/**
 * The pending record is the only place a not-yet-committed join's username is
 * stored, so its ownership entry is cleared in the same transaction that
 * deletes the record (#382). A request that dies after the fence leaves no
 * username that a retry could no longer find.
 */
async function writeErasureFence(
  redis: RedisClient,
  userId: string,
  generation: string,
): Promise<void> {
  const generationKey = subscriberTrackingGenerationKey(userId);
  for (let retry = 0; retry < 3; retry += 1) {
    const tx = await redis.watch(
      generationKey,
      subscriberTrackingPendingByUserKey,
      subscriberTrackingPendingByOperationKey,
      subscriberTrackingQueueKey,
      subscriberTrackingUsernameToUserIdKey,
    );
    const operationId = await redis.hGet(
      subscriberTrackingPendingByUserKey,
      userId,
    );
    // The pending record names the username whose ownership entry to clear.
    const pending = operationId
      ? decode(
          await redis.hGet(
            subscriberTrackingPendingByOperationKey,
            operationId,
          ),
        )
      : undefined;
    const ownedField = await readOwnedUsernameField(
      redis,
      userId,
      pending?.username,
    );
    await tx.multi();
    await tx.set(generationKey, generation, generationExpiration());
    if (operationId) {
      await tx.hDel(subscriberTrackingPendingByUserKey, [userId]);
      await tx.hDel(subscriberTrackingPendingByOperationKey, [operationId]);
      await tx.zRem(subscriberTrackingQueueKey, [operationId]);
    }
    if (ownedField)
      await tx.hDel(subscriberTrackingUsernameToUserIdKey, [ownedField]);
    const result = await execWatchedTransaction(tx);
    if (result.length > 0) return;
  }
  throw new Error("subscriber_tracking_invalidation_conflict");
}

// Entries owned by someone else are kept.
async function readOwnedUsernameField(
  redis: RedisClient,
  userId: string,
  username: string | undefined,
): Promise<string | undefined> {
  const field = username ? normalizeUsername(username) : "";
  if (!field) return;
  const ownership = decodePendingUsernameOwnership(
    await redis.hGet(subscriberTrackingUsernameToUserIdKey, field),
  );
  return ownership?.userId === userId ? field : undefined;
}

async function clearPendingUsernameOwnership(
  redis: RedisClient,
  userId: string,
  nextGeneration: string,
  usernames: readonly string[],
): Promise<void> {
  // Keyed lookups only (#357): check the user's own usernames instead of
  // scanning every pending username. Entries owned by someone else are kept.
  const usernameFields = new Set(
    usernames.map(normalizeUsername).filter((field) => field.length > 0),
  );
  for (const field of usernameFields) {
    for (let retry = 0; retry < 3; retry += 1) {
      const generationKey = subscriberTrackingGenerationKey(userId);
      const tx = await redis.watch(
        subscriberTrackingUsernameToUserIdKey,
        generationKey,
      );
      if ((await redis.get(generationKey)) !== nextGeneration) {
        await tx.unwatch();
        throw new Error("subscriber_tracking_invalidation_conflict");
      }
      const ownership = decodePendingUsernameOwnership(
        await redis.hGet(subscriberTrackingUsernameToUserIdKey, field),
      );
      if (
        ownership?.userId !== userId ||
        ownership.erasureGeneration === nextGeneration
      ) {
        await tx.unwatch();
        break;
      }
      await tx.multi();
      await tx.hDel(subscriberTrackingUsernameToUserIdKey, [field]);
      const result = await execWatchedTransaction(tx);
      if (result.length > 0) break;
      if (retry === 2)
        throw new Error("subscriber_tracking_username_cleanup_conflict");
    }
  }
}

export async function findPendingSubscriberUserIdByUsername(
  redis: RedisClient,
  username: string,
): Promise<string | undefined> {
  return decodePendingUsernameOwnership(
    await redis.hGet(
      subscriberTrackingUsernameToUserIdKey,
      normalizeUsername(username),
    ),
  )?.userId;
}
