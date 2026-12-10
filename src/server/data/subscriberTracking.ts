import type { RedisClient } from "../types";
import {
  postRecentSubscriberOrderSuffix,
  postRecentSubscriberSuffix,
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "./subGoalData";
import {
  subscriberStatsByUserIdKey,
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  subscriberStatusByUserIdKey,
} from "./subscriberStatsKeys";
import {
  serializeSubscriptionAcceptanceEvidence,
  subscriptionAcceptanceKey,
} from "./subscriptionAttempt";
import { retiredSubscriberGoalKeyPrefix } from "../core/postRetirement";
import {
  subscriberTrackingGenerationKey,
  subscriberTrackingPendingByOperationKey,
  subscriberTrackingPendingByUserKey,
  subscriberTrackingQueueKey,
  subscriberTrackingUsernameToUserIdKey,
} from "./subscriberTrackingKeys";
import {
  compareRecentSubscriberOrder,
  parseRecentSubscriberOrder,
  serializeRecentSubscriberOrder,
  type RecentSubscriberOrder,
} from "./recentSubscriberOrder";
export {
  subscriberTrackingPendingByOperationKey,
  subscriberTrackingPendingByUserKey,
  subscriberTrackingQueueKey,
  subscriberTrackingUsernameToUserIdKey,
} from "./subscriberTrackingKeys";
import { execWatchedTransaction } from "../utils/watchedTransaction";

import {
  decode,
  decodePendingUsernameOwnership,
  encode,
  encodePendingUsernameOwnership,
  generationExpiration,
  matchesDurableGeneration,
  normalizeUsername,
  parseList,
  type PendingSubscriberTracking,
} from "./subscriberTrackingRecord";
export type { PendingSubscriberTracking } from "./subscriberTrackingRecord";
export {
  findPendingSubscriberUserIdByUsername,
  invalidateSubscriberTracking,
} from "./subscriberTrackingErasure";

export async function getSubscriberTrackingGeneration(
  redis: RedisClient,
  userId: string,
): Promise<string> {
  return (await redis.get(subscriberTrackingGenerationKey(userId))) ?? "";
}

export async function getPendingSubscriberTracking(
  redis: RedisClient,
  userId: string,
): Promise<PendingSubscriberTracking | undefined> {
  const operationId = await redis.hGet(
    subscriberTrackingPendingByUserKey,
    userId,
  );
  return operationId
    ? decode(
        await redis.hGet(subscriberTrackingPendingByOperationKey, operationId),
      )
    : undefined;
}

export async function persistAcceptedSubscriberTracking(
  redis: RedisClient,
  input: Omit<
    PendingSubscriberTracking,
    "phase" | "attempts" | "erasureGeneration"
  > & {
    erasureGeneration: string;
    attemptId?: string;
  },
): Promise<{ operation: PendingSubscriberTracking; created: boolean }> {
  const evidence = input.attemptId
    ? serializeSubscriptionAcceptanceEvidence(
        input.attemptId,
        input.postId,
        input.userId,
        input.timestamp,
      )
    : undefined;
  const evidenceKey = input.attemptId
    ? subscriptionAcceptanceKey(input.attemptId)
    : undefined;

  for (let retry = 0; retry < 3; retry += 1) {
    const watched = [
      subscriberTrackingGenerationKey(input.userId),
      subscriberTrackingPendingByUserKey,
      subscriberTrackingPendingByOperationKey,
      subscriberTrackingQueueKey,
      ...(evidenceKey ? [evidenceKey] : []),
    ];
    const tx = await redis.watch(...watched);
    const generationKey = subscriberTrackingGenerationKey(input.userId);
    const storedGeneration = await redis.get(generationKey);
    const currentGeneration = storedGeneration ?? "";
    if (currentGeneration !== input.erasureGeneration) {
      await tx.unwatch();
      throw new Error("subscriber_tracking_invalidated_by_erasure");
    }

    const currentOperationId = await redis.hGet(
      subscriberTrackingPendingByUserKey,
      input.userId,
    );
    const existing = currentOperationId
      ? decode(
          await redis.hGet(
            subscriberTrackingPendingByOperationKey,
            currentOperationId,
          ),
        )
      : undefined;
    const operation: PendingSubscriberTracking =
      existing?.userId === input.userId &&
      (storedGeneration === undefined ||
        existing.erasureGeneration === currentGeneration)
        ? existing
        : {
            operationId: input.operationId,
            userId: input.userId,
            postId: input.postId,
            username: input.username,
            subscribers: input.subscribers,
            timestamp: input.timestamp,
            shareUsername: input.shareUsername,
            erasureGeneration: input.erasureGeneration,
            phase: "pending",
            attempts: 0,
          };
    const created = operation.operationId === input.operationId;

    await tx.multi();
    if (created) {
      await tx.hSet(subscriberTrackingPendingByUserKey, {
        [input.userId]: operation.operationId,
      });
      await tx.hSet(subscriberTrackingPendingByOperationKey, {
        [operation.operationId]: encode(operation),
      });
      await tx.hSet(subscriberTrackingUsernameToUserIdKey, {
        [normalizeUsername(input.username)]:
          encodePendingUsernameOwnership(operation),
      });
      await tx.zAdd(subscriberTrackingQueueKey, {
        member: operation.operationId,
        score: input.timestamp,
      });
    } else {
      // Re-assert both halves of discoverability without changing the winner's
      // payload or due time. This also gives EXEC an observable command when
      // an overlapping request has no attempt evidence to add.
      await tx.hSet(subscriberTrackingPendingByOperationKey, {
        [operation.operationId]: encode(operation),
      });
      await tx.hSet(subscriberTrackingUsernameToUserIdKey, {
        [normalizeUsername(operation.username)]:
          encodePendingUsernameOwnership(operation),
      });
      await tx.zAdd(subscriberTrackingQueueKey, {
        member: operation.operationId,
        score: operation.timestamp,
      });
    }
    if (evidenceKey && evidence) {
      await tx.set(evidenceKey, evidence.value, {
        expiration: new Date(evidence.expiresAt),
      });
    }
    if (storedGeneration) {
      await tx.set(generationKey, storedGeneration, generationExpiration());
    }
    const result = await execWatchedTransaction(tx);
    if (result.length > 0) return { operation, created };
  }
  throw new Error("subscriber_tracking_persistence_conflict");
}

const legacyMember = (operation: PendingSubscriberTracking): string =>
  `${operation.userId}:${operation.username}:${operation.subscribers}`;
const indexedMember = (operation: PendingSubscriberTracking): string =>
  `${legacyMember(operation)}:${operation.timestamp}`;

export async function applySubscriberTracking(
  redis: RedisClient,
  operation: PendingSubscriberTracking,
): Promise<"applied" | "complete" | "obsolete" | "invalidated"> {
  if (operation.phase === "complete") return "complete";
  const generation = subscriberTrackingGenerationKey(operation.userId);
  const retiredKey = `${retiredSubscriberGoalKeyPrefix}:${operation.postId}`;
  const normalized = normalizeUsername(operation.username);
  const tx = await redis.watch(
    generation,
    subscriberTrackingPendingByUserKey,
    subscriberTrackingPendingByOperationKey,
    subscriberStatsByUserIdKey,
    subscriberStatsLegacyMembersByUserIdKey,
    recentSubscriberPostsByUsernameKey,
    subscriberGoalsKey,
    retiredKey,
  );
  const [
    currentGeneration,
    currentOperationId,
    currentRaw,
    existingStats,
    retired,
    storedRecentOrderRaw,
    storedRecentSubscriber,
  ] = await Promise.all([
    redis.get(generation),
    redis.hGet(subscriberTrackingPendingByUserKey, operation.userId),
    redis.hGet(subscriberTrackingPendingByOperationKey, operation.operationId),
    redis.hGet(subscriberStatsByUserIdKey, operation.userId),
    redis.get(retiredKey),
    redis.hGet(
      subscriberGoalsKey,
      `${operation.postId}${postRecentSubscriberOrderSuffix}`,
    ),
    redis.hGet(
      subscriberGoalsKey,
      `${operation.postId}${postRecentSubscriberSuffix}`,
    ),
  ]);
  const current = decode(currentRaw);
  if (
    currentOperationId !== operation.operationId ||
    !current ||
    !matchesDurableGeneration(currentGeneration, operation, current)
  ) {
    await tx.unwatch();
    return "invalidated";
  }
  if (current.phase === "complete") {
    await tx.unwatch();
    return "complete";
  }
  if (existingStats && existingStats !== indexedMember(operation)) {
    const completed = { ...current, phase: "complete" as const };
    await tx.multi();
    await tx.hSet(subscriberTrackingPendingByOperationKey, {
      [operation.operationId]: encode(completed),
    });
    const result = await execWatchedTransaction(tx);
    if (result.length === 0)
      throw new Error("subscriber_tracking_apply_conflict");
    return "obsolete";
  }

  const member = legacyMember(operation);
  const legacyMembers = [
    ...new Set([
      ...parseList(
        await redis.hGet(
          subscriberStatsLegacyMembersByUserIdKey,
          operation.userId,
        ),
      ),
      member,
    ]),
  ];
  const recent = await planRecentSubscriberUpdate(
    redis,
    operation,
    normalized,
    retired,
    storedRecentOrderRaw,
    storedRecentSubscriber,
  );
  return commitSubscriberTracking(tx, {
    operation,
    current,
    existingStats,
    normalized,
    member,
    legacyMembers,
    recent,
  });
}

async function planRecentSubscriberUpdate(
  redis: RedisClient,
  operation: PendingSubscriberTracking,
  normalized: string,
  retired: string | undefined,
  storedRecentOrderRaw: string | undefined,
  storedRecentSubscriber: string | undefined,
) {
  const operationOrder: RecentSubscriberOrder = {
    timestamp: operation.timestamp,
    operationId: operation.operationId,
    userId: operation.userId,
    erasureGeneration: operation.erasureGeneration,
  };
  const storedRecentOrder = parseRecentSubscriberOrder(storedRecentOrderRaw);
  const shouldUpdateRecentSubscriber =
    !retired &&
    (!storedRecentOrder ||
      compareRecentSubscriberOrder(operationOrder, storedRecentOrder) >= 0);
  const nextRecentSubscriber = operation.shareUsername
    ? operation.username
    : "";
  const previousNormalized = normalizeUsername(storedRecentSubscriber ?? "");
  const affectedRecentUsernames = new Set(
    [previousNormalized, operation.shareUsername ? normalized : ""].filter(
      Boolean,
    ),
  );
  const recentIndexUpdates = new Map<string, string[]>();
  if (shouldUpdateRecentSubscriber) {
    for (const affectedUsername of affectedRecentUsernames) {
      const existingPosts = parseList(
        await redis.hGet(recentSubscriberPostsByUsernameKey, affectedUsername),
      );
      const withoutPost = existingPosts.filter(
        (postId) => postId !== operation.postId,
      );
      recentIndexUpdates.set(
        affectedUsername,
        operation.shareUsername && affectedUsername === normalized
          ? [...new Set([...withoutPost, operation.postId])]
          : withoutPost,
      );
    }
  }
  return {
    shouldUpdateRecentSubscriber,
    nextRecentSubscriber,
    operationOrder,
    recentIndexUpdates,
  };
}

type SubscriberTrackingTransaction = Awaited<ReturnType<RedisClient["watch"]>>;

async function commitSubscriberTracking(
  tx: SubscriberTrackingTransaction,
  {
    operation,
    current,
    existingStats,
    normalized,
    member,
    legacyMembers,
    recent,
  }: {
    operation: PendingSubscriberTracking;
    current: PendingSubscriberTracking;
    existingStats: string | undefined;
    normalized: string;
    member: string;
    legacyMembers: string[];
    recent: Awaited<ReturnType<typeof planRecentSubscriberUpdate>>;
  },
): Promise<"applied"> {
  const completed = { ...current, phase: "complete" as const };
  await tx.multi();
  if (!existingStats) {
    await tx.hSet(subscriberStatsByUserIdKey, {
      [operation.userId]: indexedMember(operation),
    });
  }
  await tx.hSet(subscriberStatusByUserIdKey, { [operation.userId]: "1" });
  await tx.hSet(subscriberStatsUsernameToUserIdKey, {
    [normalized]: operation.userId,
  });
  await tx.hSet(subscriberStatsLegacyMembersByUserIdKey, {
    [operation.userId]: JSON.stringify(legacyMembers),
  });
  await tx.zAdd(subscriberStatsKey, {
    member,
    score: operation.timestamp,
  });
  const {
    shouldUpdateRecentSubscriber,
    nextRecentSubscriber,
    operationOrder,
    recentIndexUpdates,
  } = recent;
  if (shouldUpdateRecentSubscriber) {
    await tx.hSet(subscriberGoalsKey, {
      [`${operation.postId}${postRecentSubscriberSuffix}`]:
        nextRecentSubscriber,
      [`${operation.postId}${postRecentSubscriberOrderSuffix}`]:
        serializeRecentSubscriberOrder(operationOrder),
    });
    for (const [affectedUsername, postIds] of recentIndexUpdates) {
      if (postIds.length > 0) {
        await tx.hSet(recentSubscriberPostsByUsernameKey, {
          [affectedUsername]: JSON.stringify(postIds),
        });
      } else {
        await tx.hDel(recentSubscriberPostsByUsernameKey, [affectedUsername]);
      }
    }
  }
  await tx.hSet(subscriberTrackingPendingByOperationKey, {
    [operation.operationId]: encode(completed),
  });
  const result = await execWatchedTransaction(tx);
  if (result.length === 0)
    throw new Error("subscriber_tracking_apply_conflict");
  return "applied";
}

export async function cleanupSubscriberTracking(
  redis: RedisClient,
  operation: PendingSubscriberTracking,
): Promise<boolean> {
  const tx = await redis.watch(
    subscriberTrackingPendingByUserKey,
    subscriberTrackingPendingByOperationKey,
    subscriberTrackingQueueKey,
    subscriberTrackingUsernameToUserIdKey,
  );
  const normalized = normalizeUsername(operation.username);
  const [currentOperationId, currentRaw, usernameOwnershipRaw] =
    await Promise.all([
      redis.hGet(subscriberTrackingPendingByUserKey, operation.userId),
      redis.hGet(
        subscriberTrackingPendingByOperationKey,
        operation.operationId,
      ),
      redis.hGet(subscriberTrackingUsernameToUserIdKey, normalized),
    ]);
  const current = decode(currentRaw);
  const usernameOwnership =
    decodePendingUsernameOwnership(usernameOwnershipRaw);
  if (
    currentOperationId !== operation.operationId ||
    current?.operationId !== operation.operationId ||
    current.phase !== "complete"
  ) {
    await tx.unwatch();
    return false;
  }
  await tx.multi();
  await tx.hDel(subscriberTrackingPendingByUserKey, [operation.userId]);
  await tx.hDel(subscriberTrackingPendingByOperationKey, [
    operation.operationId,
  ]);
  await tx.zRem(subscriberTrackingQueueKey, [operation.operationId]);
  if (
    usernameOwnership?.userId === operation.userId &&
    (!usernameOwnership.operationId ||
      usernameOwnership.operationId === operation.operationId)
  ) {
    await tx.hDel(subscriberTrackingUsernameToUserIdKey, [normalized]);
  }
  const result = await execWatchedTransaction(tx);
  return result.length > 0;
}
