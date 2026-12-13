import type { LinkId, RedisClient } from "../types";
import {
  parsePostIdList,
  postRecentSubscriberOrderSuffix,
  postRecentSubscriberSuffix,
  recentSubscriberPostsByUsernameKey,
  stringifyPostIdList,
  subscriberGoalsKey,
} from "./subGoalData";
import {
  parseRecentSubscriberOrder,
  scrubRecentSubscriberOrder,
} from "./recentSubscriberOrder";
import { invalidateSubscriberTracking } from "./subscriberTracking";
import { subscriberTrackingGenerationKey } from "./subscriberTrackingKeys";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import {
  assertSubscriberErasureTime,
  recentOrderPageReserveMs,
  SubscriberErasureTimeoutError,
} from "./subscriberErasureDeadline";
import {
  planOrderIndexMove,
  recentSubscriberOrderPostsByUserIdKey,
  writeOrderIndexUpdates,
} from "./recentSubscriberOrderIndex";
import { isRecentSubscriberOrderBackfillComplete } from "./recentSubscriberOrderBackfill";

const pageSize = 500;
const maxPagesPerRequest = 16;
const sweepBudgetMs = 4_000;
/** Indexed posts scrubbed per transaction (#382). */
const indexedBatchSize = 25;
const cursorLifetimeMs = 60 * 60 * 1000;

type Transaction = Awaited<ReturnType<RedisClient["watch"]>>;
type IndexRemovals = Map<string, Set<string>>;
type IndexUpdate = { username: string; kept: string[] };

const cursorKey = (generation: string) =>
  `subscriber_recent_order_erasure_cursor_v1:${generation}`;

export async function eraseSubscriberOrdersById(
  redis: RedisClient,
  userId: string,
  usernames: readonly string[] = [],
  deadlineMs = Date.now() + sweepBudgetMs,
): Promise<void> {
  const generationKey = subscriberTrackingGenerationKey(userId);
  const current = await redis.get(generationKey);
  const saved = current ? await redis.get(cursorKey(current)) : undefined;
  const generation =
    current && saved
      ? current
      : await invalidateSubscriberTracking(redis, userId, usernames);
  const deadline = Math.min(Date.now() + sweepBudgetMs, deadlineMs);
  // Keyed lookup first (#382). The scan below is still needed until the
  // backfill has indexed every entry written before the index existed. The
  // marker is read before the index: if the backfill's last page indexed one
  // of this user's entries between the two reads, a pass that skipped the
  // scan would miss that entry.
  const backfillComplete = await isRecentSubscriberOrderBackfillComplete(redis);
  await eraseIndexedOrders(redis, userId, generation, deadline);
  if (backfillComplete) return;
  await sweepOrders(redis, userId, generation, saved, deadline);
  // The backfill may have indexed an entry for this user during the scan.
  await eraseIndexedOrders(redis, userId, generation, deadline);
}

async function sweepOrders(
  redis: RedisClient,
  userId: string,
  generation: string,
  saved: string | undefined,
  deadline: number,
): Promise<void> {
  let cursor = saved ? Number(saved) : 0;
  for (
    let page = 0;
    // A page starts only while a whole page still fits (#382).
    page < maxPagesPerRequest &&
    deadline - Date.now() > recentOrderPageReserveMs;
    page += 1
  ) {
    cursor = await eraseOrderPage(redis, userId, generation, cursor, deadline);
    if (cursor === 0) return;
  }
  // The next submission resumes this generation. A partial sweep must not
  // produce a success toast or delete the user's lookup indexes.
  throw new SubscriberErasureTimeoutError("recent_subscriber_orders");
}

async function eraseIndexedOrders(
  redis: RedisClient,
  userId: string,
  generation: string,
  deadline: number,
): Promise<void> {
  // Checked before the time budget: with no field there is nothing to do,
  // and a scan that finished near the deadline must not fail on it (#382).
  if (
    (await redis.hGet(recentSubscriberOrderPostsByUserIdKey, userId)) ===
    undefined
  )
    return;
  // Posts kept as new subscriptions are skipped by later batches, so each
  // batch handles posts not yet read in this request.
  const kept = new Set<string>();
  for (let batch = 0; batch < maxPagesPerRequest; batch += 1) {
    if (!(await eraseIndexedBatch(redis, userId, generation, deadline, kept)))
      return;
  }
  // The index keeps the posts not yet reached, so the next submission
  // continues from them.
  throw new SubscriberErasureTimeoutError("recent_subscriber_orders");
}

/** Scrubs the first indexed posts; returns whether unread posts remain. */
async function eraseIndexedBatch(
  redis: RedisClient,
  userId: string,
  generation: string,
  deadline: number,
  kept: Set<string>,
): Promise<boolean> {
  const generationKey = subscriberTrackingGenerationKey(userId);
  for (let retry = 0; retry < 3; retry += 1) {
    assertSubscriberErasureTime(
      deadline,
      "recent_subscriber_orders",
      recentOrderPageReserveMs,
    );
    const tx = await redis.watch(
      subscriberGoalsKey,
      recentSubscriberPostsByUsernameKey,
      generationKey,
      recentSubscriberOrderPostsByUserIdKey,
    );
    let inMulti = false;
    try {
      const [current, indexedRaw] = await Promise.all([
        redis.get(generationKey),
        redis.hGet(recentSubscriberOrderPostsByUserIdKey, userId),
      ]);
      if (current !== generation)
        throw new Error("recent_subscriber_erasure_sweep_superseded");
      if (indexedRaw === undefined) {
        await tx.unwatch();
        return false;
      }
      const indexed = parsePostIdList(indexedRaw);
      const unread = indexed.filter((postId) => !kept.has(postId));
      const batch = unread.slice(0, indexedBatchSize);
      const handled = new Set(batch);
      const rows = await readOrderRows(redis, batch);
      const { fields, removals } = await planOrderPage(
        redis,
        rows,
        userId,
        generation,
      );
      const index = await readIndexUpdates(redis, removals);
      // An entry written under this erasure's own generation is a new
      // subscription, which the scan also keeps, so it stays indexed.
      const keptNow = rows
        .flatMap(({ field, value }) =>
          parseRecentSubscriberOrder(value)?.userId === userId
            ? [field.slice(0, -postRecentSubscriberOrderSuffix.length)]
            : [],
        )
        .filter(
          (postId) => !fields[`${postId}${postRecentSubscriberOrderSuffix}`],
        );
      const rest = [
        ...indexed.filter((postId) => !handled.has(postId)),
        ...keptNow,
      ];
      await tx.multi();
      inMulti = true;
      if (Object.keys(fields).length > 0)
        await tx.hSet(subscriberGoalsKey, fields);
      await writeIndexUpdates(tx, index);
      if (rest.length > 0)
        await tx.hSet(recentSubscriberOrderPostsByUserIdKey, {
          [userId]: stringifyPostIdList(rest),
        });
      else await tx.hDel(recentSubscriberOrderPostsByUserIdKey, [userId]);
      if ((await execWatchedTransaction(tx)).length > 0) {
        for (const postId of keptNow) kept.add(postId);
        return unread.length > indexedBatchSize;
      }
    } catch (error) {
      await closeFailedTransaction(tx, inMulti);
      throw error;
    }
  }
  throw new Error("recent_subscriber_erasure_conflict");
}

/** The indexed posts' order entries. A post with none left is dropped. */
async function readOrderRows(
  redis: RedisClient,
  postIds: string[],
): Promise<{ field: string; value: string }[]> {
  const fields = postIds.map(
    (postId) => `${postId}${postRecentSubscriberOrderSuffix}`,
  );
  const values = await Promise.all(
    fields.map((field) => redis.hGet(subscriberGoalsKey, field)),
  );
  return fields.flatMap((field, i) => {
    const value = values[i];
    return value === undefined ? [] : [{ field, value }];
  });
}

async function eraseOrderPage(
  redis: RedisClient,
  userId: string,
  generation: string,
  cursor: number,
  deadlineMs: number,
): Promise<number> {
  const generationKey = subscriberTrackingGenerationKey(userId);
  const progressKey = cursorKey(generation);
  for (let retry = 0; retry < 3; retry += 1) {
    // A WATCH conflict restarts the whole page, so every attempt needs a
    // whole page's time (#382).
    assertSubscriberErasureTime(
      deadlineMs,
      "recent_subscriber_orders",
      recentOrderPageReserveMs,
    );
    const tx = await redis.watch(
      subscriberGoalsKey,
      recentSubscriberPostsByUsernameKey,
      generationKey,
      progressKey,
    );
    let inMulti = false;
    try {
      const [current, progress] = await Promise.all([
        redis.get(generationKey),
        redis.get(progressKey),
      ]);
      if (current !== generation || Number(progress ?? 0) !== cursor) {
        throw new Error("recent_subscriber_erasure_sweep_superseded");
      }
      const page = await redis.hScan(
        subscriberGoalsKey,
        cursor,
        `*${postRecentSubscriberOrderSuffix}`,
        pageSize,
      );
      const { fields, removals } = await planOrderPage(
        redis,
        page.fieldValues,
        userId,
        generation,
      );
      const index = await readIndexUpdates(redis, removals);
      if (!page.cursor && !progress && Object.keys(fields).length === 0) {
        await tx.unwatch();
        return 0;
      }
      await tx.multi();
      inMulti = true;
      if (Object.keys(fields).length > 0)
        await tx.hSet(subscriberGoalsKey, fields);
      await writeIndexUpdates(tx, index);
      if (page.cursor) {
        await tx.set(progressKey, String(page.cursor), {
          expiration: new Date(Date.now() + cursorLifetimeMs),
        });
      } else if (progress) {
        await tx.del(progressKey);
      }
      if ((await execWatchedTransaction(tx)).length > 0) return page.cursor;
    } catch (error) {
      await closeFailedTransaction(tx, inMulti);
      throw error;
    }
  }
  throw new Error("recent_subscriber_erasure_conflict");
}

async function planOrderPage(
  redis: RedisClient,
  rows: { field: string; value: string }[],
  userId: string,
  generation: string,
) {
  const fields: Record<string, string> = {};
  const removals: IndexRemovals = new Map();
  const matched = rows.flatMap(({ field, value }) => {
    if (!field.endsWith(postRecentSubscriberOrderSuffix)) return [];
    const order = parseRecentSubscriberOrder(value);
    if (order?.userId !== userId || order.erasureGeneration === generation)
      return [];
    const postId = field.slice(0, -postRecentSubscriberOrderSuffix.length);
    fields[field] = scrubRecentSubscriberOrder(order);
    return [postId];
  });
  if (matched.length === 0) return { fields, removals };
  const displays = matched.map((id) => `${id}${postRecentSubscriberSuffix}`);
  const names = await redis.hMGet(subscriberGoalsKey, displays);
  for (const [i, postId] of matched.entries()) {
    const username = names[i]?.trim().toLowerCase();
    if (username) {
      fields[`${postId}${postRecentSubscriberSuffix}`] = "";
      const posts = removals.get(username) ?? new Set<string>();
      posts.add(postId);
      removals.set(username, posts);
    }
  }
  return { fields, removals };
}

async function readIndexUpdates(
  redis: RedisClient,
  removals: IndexRemovals,
): Promise<IndexUpdate[]> {
  const usernames = [...removals.keys()];
  if (usernames.length === 0) return [];
  const stored = await redis.hMGet(
    recentSubscriberPostsByUsernameKey,
    usernames,
  );
  return usernames.map((username, index) => ({
    username,
    kept: parsePostIdList(stored[index] ?? undefined).filter(
      (postId) => !removals.get(username)?.has(postId),
    ),
  }));
}

async function writeIndexUpdates(tx: Transaction, updates: IndexUpdate[]) {
  const kept = Object.fromEntries(
    updates
      .filter(({ kept }) => kept.length > 0)
      .map(({ username, kept }) => [username, stringifyPostIdList(kept)]),
  );
  const empty = updates
    .filter(({ kept }) => kept.length === 0)
    .map(({ username }) => username);
  if (Object.keys(kept).length > 0)
    await tx.hSet(recentSubscriberPostsByUsernameKey, kept);
  if (empty.length > 0)
    await tx.hDel(recentSubscriberPostsByUsernameKey, empty);
}

async function closeFailedTransaction(tx: Transaction, inMulti: boolean) {
  try {
    await (inMulti ? tx.discard() : tx.unwatch());
  } catch {
    // diagnostic-allow-silent: preserve the original erasure or retirement error.
  }
}

/**
 * Drops a retired post from the username index and from its order owner's
 * user-ID index, while its fields still name them. Retirement deletes those
 * fields only after this succeeds (#382).
 */
export async function pruneRetiredRecentSubscriber(
  redis: RedisClient,
  postId: LinkId,
): Promise<void> {
  if (!(await readRetiredPostOwners(redis, postId))) return;
  for (let retry = 0; retry < 3; retry += 1) {
    const tx = await redis.watch(
      subscriberGoalsKey,
      recentSubscriberPostsByUsernameKey,
      recentSubscriberOrderPostsByUserIdKey,
    );
    let inMulti = false;
    try {
      const owners = await readRetiredPostOwners(redis, postId);
      if (!owners) {
        await tx.unwatch();
        return;
      }
      const index = owners.username
        ? await readIndexUpdates(
            redis,
            new Map([[owners.username, new Set([postId])]]),
          )
        : [];
      const orderIndex = owners.userId
        ? await planOrderIndexMove(redis, postId, undefined, owners.userId)
        : new Map<string, string[]>();
      await tx.multi();
      inMulti = true;
      await writeIndexUpdates(tx, index);
      await writeOrderIndexUpdates(tx, orderIndex);
      if ((await execWatchedTransaction(tx)).length > 0) return;
    } catch (error) {
      await closeFailedTransaction(tx, inMulti);
      throw error;
    }
  }
  throw new Error("recent_subscriber_retirement_conflict");
}

/** The username shown on a post and the user its order names, if any. */
async function readRetiredPostOwners(
  redis: RedisClient,
  postId: string,
): Promise<
  { username?: string | undefined; userId?: string | undefined } | undefined
> {
  const [display, orderRaw] = await Promise.all([
    redis.hGet(subscriberGoalsKey, `${postId}${postRecentSubscriberSuffix}`),
    redis.hGet(
      subscriberGoalsKey,
      `${postId}${postRecentSubscriberOrderSuffix}`,
    ),
  ]);
  const username = display?.trim().toLowerCase() || undefined;
  const userId = parseRecentSubscriberOrder(orderRaw)?.userId || undefined;
  return username || userId ? { username, userId } : undefined;
}
