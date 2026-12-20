import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import { filterStoredStringList } from "../utils/runtimeValidation";
import {
  parseRecentSubscriberOrder,
  scrubRecentSubscriberOrder,
} from "./recentSubscriberOrder";
import { subscriberTrackingGenerationKey } from "./subscriberTrackingKeys";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  assertSubscriberErasureTime,
  recentPostStepReserveMs,
} from "./subscriberErasureDeadline";
import {
  subscriberGoalsKey,
  postRecentSubscriberSuffix,
  postRecentSubscriberOrderSuffix,
} from "./subGoalStorage";
import {
  planOrderIndexMove,
  recentSubscriberOrderPostsByUserIdKey,
  writeOrderIndexUpdates,
} from "./recentSubscriberOrderIndex";

export const recentSubscriberPostsByUsernameKey =
  "recent_subscriber_posts_by_username";

const normalizeUsername = (username: string): string =>
  username.trim().toLowerCase();

export const parsePostIdList = (raw: string | undefined): string[] => {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      logDiagnostic("warn", "persisted_json_invalid", {
        workflow: "sub_goal_data",
        phase: "post_index_schema",
      });
      return [];
    }
    return filterStoredStringList(parsed, {
      workflow: "sub_goal_data",
      phase: "post_index_schema",
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      { workflow: "sub_goal_data", phase: "post_index_decode" },
      error,
    );
    return [];
  }
};

export const stringifyPostIdList = (postIds: string[]): string =>
  JSON.stringify([...new Set(postIds)]);

export async function addRecentSubscriberPostIndex(
  redis: RedisClient,
  username: string,
  postId: string,
): Promise<void> {
  const normalized = normalizeUsername(username);
  if (!normalized) {
    return;
  }
  if (typeof (redis as Partial<RedisClient>).watch === "function") {
    for (let retry = 0; retry < 3; retry += 1) {
      const tx = await redis.watch(
        subscriberGoalsKey,
        recentSubscriberPostsByUsernameKey,
      );
      const [displayedUsername, existingRaw] = await Promise.all([
        redis.hGet(
          subscriberGoalsKey,
          `${postId}${postRecentSubscriberSuffix}`,
        ),
        redis.hGet(recentSubscriberPostsByUsernameKey, normalized),
      ]);
      if (normalizeUsername(displayedUsername ?? "") !== normalized) {
        await tx.unwatch();
        return;
      }
      const existing = parsePostIdList(existingRaw);
      if (existing.includes(postId)) {
        await tx.unwatch();
        return;
      }
      await tx.multi();
      await tx.hSet(recentSubscriberPostsByUsernameKey, {
        [normalized]: stringifyPostIdList([...existing, postId]),
      });
      const result = await execWatchedTransaction(tx);
      if (result.length > 0) return;
      if (retry === 2)
        throw new Error("recent_subscriber_index_update_conflict");
    }
    return;
  }
  const existing = parsePostIdList(
    await redis.hGet(recentSubscriberPostsByUsernameKey, normalized),
  );
  if (existing.includes(postId)) {
    return;
  }
  await redis.hSet(recentSubscriberPostsByUsernameKey, {
    [normalized]: stringifyPostIdList([...existing, postId]),
  });
}

export async function findRecentSubscriberUserIdsByUsername(
  redis: RedisClient,
  username: string,
): Promise<string[]> {
  const normalized = username.trim().toLowerCase();
  const postIds = parsePostIdList(
    await redis.hGet(recentSubscriberPostsByUsernameKey, normalized),
  );
  const userIds = new Set<string>();
  for (const postId of postIds) {
    const [value, orderRaw] = await Promise.all([
      redis.hGet(subscriberGoalsKey, `${postId}${postRecentSubscriberSuffix}`),
      redis.hGet(
        subscriberGoalsKey,
        `${postId}${postRecentSubscriberOrderSuffix}`,
      ),
    ]);
    const order = parseRecentSubscriberOrder(orderRaw);
    if (value?.toLowerCase() === normalized && order?.userId)
      userIds.add(order.userId);
  }
  return [...userIds];
}

function shouldPreserveRecentSubscriberEntry(
  value: string | undefined,
  normalized: string,
  order: ReturnType<typeof parseRecentSubscriberOrder>,
  userId: string | undefined,
  currentGeneration: string | undefined,
  legacyOnly: boolean,
): boolean {
  if (value?.toLowerCase() !== normalized || !order?.userId) return false;
  return (
    legacyOnly ||
    (Boolean(userId) && order.userId !== userId) ||
    currentGeneration === order.erasureGeneration
  );
}

export async function eraseFromRecentSubscribers(
  redis: RedisClient,
  username: string,
  userId?: string,
  deadlineMs?: number,
  { legacyOnly = false }: { legacyOnly?: boolean } = {},
): Promise<void> {
  const normalized = username.trim().toLowerCase();
  const indexedPostIds = parsePostIdList(
    await redis.hGet(recentSubscriberPostsByUsernameKey, normalized),
  );
  if (typeof (redis as Partial<RedisClient>).watch !== "function") {
    await eraseRecentSubscriberFieldsWithoutWatch(
      redis,
      normalized,
      indexedPostIds,
      userId,
      legacyOnly,
    );
    return;
  }
  for (const postId of indexedPostIds) {
    await eraseRecentSubscriberFromPost(
      redis,
      postId,
      normalized,
      userId,
      legacyOnly,
      deadlineMs,
    );
  }
}

async function eraseRecentSubscriberFromPost(
  redis: RedisClient,
  postId: string,
  normalized: string,
  userId: string | undefined,
  legacyOnly: boolean,
  deadlineMs: number | undefined,
): Promise<void> {
  for (let retry = 0; retry < 3; retry += 1) {
    // Each post is its own transaction, and the index keeps the posts not
    // yet reached, so a stop here is finished by the next submission. Every
    // attempt, including a retry after a WATCH conflict, needs a whole
    // step's time before the deadline (#382).
    if (deadlineMs !== undefined)
      assertSubscriberErasureTime(
        deadlineMs,
        "recent_subscribers",
        recentPostStepReserveMs,
      );
    const tx = await redis.watch(
      subscriberGoalsKey,
      recentSubscriberPostsByUsernameKey,
      recentSubscriberOrderPostsByUserIdKey,
    );
    const subscriberField = `${postId}${postRecentSubscriberSuffix}`;
    const orderField = `${postId}${postRecentSubscriberOrderSuffix}`;
    const [value, orderRaw, currentIndexRaw] = await Promise.all([
      redis.hGet(subscriberGoalsKey, subscriberField),
      redis.hGet(subscriberGoalsKey, orderField),
      redis.hGet(recentSubscriberPostsByUsernameKey, normalized),
    ]);
    const order = parseRecentSubscriberOrder(orderRaw);
    const currentGeneration = order?.userId
      ? // diagnostic-allow-silent: an absent generation uses the same empty token as getSubscriberTrackingGeneration. Redis errors still propagate.
        ((await redis.get(subscriberTrackingGenerationKey(order.userId))) ?? "")
      : undefined;
    if (
      shouldPreserveRecentSubscriberEntry(
        value,
        normalized,
        order,
        userId,
        currentGeneration,
        legacyOnly,
      )
    ) {
      await tx.unwatch();
      break;
    }
    const nextIndex = parsePostIdList(currentIndexRaw).filter(
      (indexedPostId) => indexedPostId !== postId,
    );
    const scrubbed = value?.toLowerCase() === normalized;
    // A scrubbed entry no longer names its user, so the post also leaves
    // that user's order index (#382).
    const orderIndex =
      scrubbed && order?.userId
        ? await planOrderIndexMove(redis, postId, undefined, order.userId)
        : new Map<string, string[]>();
    await tx.multi();
    if (scrubbed) {
      await tx.hSet(subscriberGoalsKey, {
        [subscriberField]: "",
        ...(order?.userId
          ? { [orderField]: scrubRecentSubscriberOrder(order) }
          : {}),
      });
    }
    await writeOrderIndexUpdates(tx, orderIndex);
    if (nextIndex.length > 0) {
      await tx.hSet(recentSubscriberPostsByUsernameKey, {
        [normalized]: stringifyPostIdList(nextIndex),
      });
    } else {
      await tx.hDel(recentSubscriberPostsByUsernameKey, [normalized]);
    }
    const result = await execWatchedTransaction(tx);
    if (result.length > 0) break;
    if (retry === 2) throw new Error("recent_subscriber_erasure_conflict");
  }
}

async function eraseRecentSubscriberFieldsWithoutWatch(
  redis: RedisClient,
  normalized: string,
  indexedPostIds: string[],
  userId: string | undefined,
  legacyOnly: boolean,
): Promise<void> {
  const keysToUpdate: Record<string, string> = {};
  const preservedPostIds: string[] = [];
  const scrubbedOrders: { postId: string; userId: string }[] = [];
  for (const postId of indexedPostIds) {
    const key = `${postId}${postRecentSubscriberSuffix}`;
    const value = await redis.hGet(subscriberGoalsKey, key);
    const orderField = `${postId}${postRecentSubscriberOrderSuffix}`;
    const order = parseRecentSubscriberOrder(
      await redis.hGet(subscriberGoalsKey, orderField),
    );
    const generation = order?.userId
      ? ((await redis.get(subscriberTrackingGenerationKey(order.userId))) ?? "")
      : undefined;
    if (
      shouldPreserveRecentSubscriberEntry(
        value,
        normalized,
        order,
        userId,
        generation,
        legacyOnly,
      )
    ) {
      preservedPostIds.push(postId);
      continue;
    }
    if (value?.toLowerCase() === normalized) {
      keysToUpdate[key] = "";
      if (order?.userId) {
        keysToUpdate[orderField] = scrubRecentSubscriberOrder(order);
        scrubbedOrders.push({ postId, userId: order.userId });
      }
    }
  }
  if (Object.keys(keysToUpdate).length > 0) {
    await redis.hSet(subscriberGoalsKey, keysToUpdate);
  }
  // After the scrub, so a stop in between never leaves an entry unindexed.
  for (const { postId, userId: owner } of scrubbedOrders)
    await writeOrderIndexUpdates(
      redis,
      await planOrderIndexMove(redis, postId, undefined, owner),
    );
  if (preservedPostIds.length > 0) {
    await redis.hSet(recentSubscriberPostsByUsernameKey, {
      [normalized]: stringifyPostIdList(preservedPostIds),
    });
  } else {
    await redis.hDel(recentSubscriberPostsByUsernameKey, [normalized]);
  }
}
