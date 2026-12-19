import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import { filterStoredStringList } from "../utils/runtimeValidation";
import {
  eraseFromRecentSubscribers,
  findRecentSubscriberUserIdsByUsername,
} from "./subGoalData";
import { eraseSubscriberOrdersById } from "./recentSubscriberErasure";
import {
  assertSubscriberErasureTime,
  subscriberErasureBudgetMs,
  subscriberErasureFinishReserveMs,
  subscriberErasureIndexReserveMs,
} from "./subscriberErasureDeadline";
import {
  subscriberStatsKey,
  subscriberStatsByUserIdKey,
  subscriberStatusByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  subscriberStatsLegacyMembersByUserIdKey,
} from "./subscriberStatsKeys";
import { retiredSubscriberLogMayHoldUnindexedMembers } from "./subscriberStatsRemoval";
import { subscriberTrackingGenerationKey } from "./subscriberTrackingKeys";
import { runWatchedTransaction } from "../utils/watchedTransaction";

export {
  subscriberStatsKey,
  subscriberStatsByUserIdKey,
  subscriberStatusByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  subscriberStatsLegacyMembersByUserIdKey,
} from "./subscriberStatsKeys";

export const subscriberStatsErasedUserIdsKey =
  "subscriber_stats_erased_user_ids";
export type SubscriberStats = {
  id: string;
  username: string;
  timestamp: number;
  subscribers: number;
};

type ParsedSubscriberMember = {
  id: string;
  username: string;
  subscribers: number;
  timestamp?: number;
};

const parseSubscriberMember = (
  member: string,
): ParsedSubscriberMember | undefined => {
  const [id, username, subscribers, timestamp] = member.split(":");
  if (!id || !username || !subscribers) {
    return undefined;
  }
  const parsedSubscribers = parseInt(subscribers, 10);
  if (Number.isNaN(parsedSubscribers)) {
    return undefined;
  }
  return {
    id,
    username,
    subscribers: parsedSubscribers,
    ...(timestamp && !Number.isNaN(parseInt(timestamp, 10))
      ? { timestamp: parseInt(timestamp, 10) }
      : {}),
  };
};

const serializeLegacySubscriberMember = (subStats: SubscriberStats): string =>
  `${subStats.id}:${subStats.username}:${subStats.subscribers}`;

const normalizeUsername = (username: string): string =>
  username.trim().toLowerCase();

const parseStringList = (raw: string | undefined): string[] => {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      logDiagnostic("warn", "persisted_json_invalid", {
        workflow: "subscriber_stats",
        phase: "legacy_index_schema",
      });
      return [];
    }
    return filterStoredStringList(parsed, {
      workflow: "subscriber_stats",
      phase: "legacy_index_schema",
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      { workflow: "subscriber_stats", phase: "legacy_index_decode" },
      error,
    );
    return [];
  }
};

const deleteSubscriberIndexes = async (
  redis: RedisClient,
  userId: string,
  usernames: string[],
  deadlineMs: number,
): Promise<void> => {
  // #382: one MULTI/EXEC, so a retry finds either every lookup field or none.
  // A retry by user ID reads the usernames from the by-ID record, and a retry
  // by username needs the username index; deleting them in separate calls
  // lost one or the other. Only this user's generation key is watched: the
  // hashes change on every subscribe and would conflict on busy communities.
  const normalizedUsernames = [
    ...new Set(
      usernames
        .map((username) => normalizeUsername(username))
        .filter((username) => username.length > 0),
    ),
  ];
  await runWatchedTransaction({
    redis,
    keys: [subscriberTrackingGenerationKey(userId)],
    attempts: 3,
    prepare: () => ({
      result: undefined,
      write: async (tx) => {
        await tx.hDel(subscriberStatsByUserIdKey, [userId]);
        await tx.hDel(subscriberStatusByUserIdKey, [userId]);
        await tx.hDel(subscriberStatsLegacyMembersByUserIdKey, [userId]);
        if (normalizedUsernames.length > 0)
          await tx.hDel(
            subscriberStatsUsernameToUserIdKey,
            normalizedUsernames,
          );
      },
    }),
    exhaustedError: () => new Error("subscriber_index_cleanup_conflict"),
    // Every attempt, including a retry after a WATCH conflict, starts only
    // before the deadline. A last recent-subscriber step can also run past
    // its reserve; the first attempt catches that too.
    beforeAttempt: () =>
      assertSubscriberErasureTime(deadlineMs, "subscriber_indexes"),
  });
};

export type SubscriberErasureResult = {
  status: "complete" | "partial";
  userIds: string[];
  /**
   * Why the result is partial: no indexed user, the retired log remains, or
   * (sweep 09A) no username was known, so legacy recent-subscriber entries
   * that have no order record can't be found.
   */
  reason?: "user_not_found" | "legacy_log_pending" | "username_unknown";
  /**
   * True whenever no username was available during ID-only erasure (#514),
   * even if `reason` is `legacy_log_pending`.
   */
  usernameUnknown?: boolean;
};

export async function getSubscriberStats(
  redis: RedisClient,
  userId: string,
): Promise<SubscriberStats | undefined> {
  const indexedMember = await redis.hGet(subscriberStatsByUserIdKey, userId);
  if (indexedMember) {
    const parsed = parseSubscriberMember(indexedMember);
    if (parsed) {
      return {
        id: parsed.id,
        username: parsed.username,
        timestamp: parsed.timestamp ?? Date.now(),
        subscribers: parsed.subscribers,
      };
    }
    logDiagnostic("warn", "persisted_json_invalid", {
      workflow: "subscriber_stats",
      phase: "indexed_record_schema",
    });
  }
}

export async function isTrackedSubscriber(
  redis: RedisClient,
  userId: string,
): Promise<boolean> {
  const status = await redis.hGet(subscriberStatusByUserIdKey, userId);
  if (status === "1") {
    return true;
  }
  const subscriberStats = await getSubscriberStats(redis, userId);
  return subscriberStats !== undefined;
}

function logLegacyLogPending(): void {
  logDiagnostic("warn", "subscriber_erasure_legacy_log_pending", {
    workflow: "subscriber_erasure",
    phase: "retired_log_check",
    reason: "legacy_log_pending",
  });
}

export async function untrackSubscriberById(
  redis: RedisClient,
  userId: string,
  knownUsername?: string,
  deadlineMs = Date.now() + subscriberErasureBudgetMs,
): Promise<SubscriberErasureResult> {
  // Keyed lookups only (#357): the user's members come from the per-user
  // indexes, never from a scan of every subscriber. On installs where the
  // retired user_id_hash_v1 migration never finished, some log entries were
  // never indexed; the result is then partial until repair drains the log.
  // Checked first, so its reads fall inside the erasure deadline checks below.
  const legacyLogPending =
    await retiredSubscriberLogMayHoldUnindexedMembers(redis);
  const indexedRecord = await redis.hGet(subscriberStatsByUserIdKey, userId);
  const parsed = indexedRecord
    ? parseSubscriberMember(indexedRecord)
    : undefined;
  // Every caller, including local username recovery, must fence stale work
  // before deleting any of the evidence needed to retry an erasure.
  await eraseSubscriberOrdersById(
    redis,
    userId,
    [knownUsername, parsed?.username].filter((username): username is string =>
      Boolean(username),
    ),
    deadlineMs - subscriberErasureFinishReserveMs,
  );
  assertSubscriberErasureTime(deadlineMs, "subscriber_stats");

  const legacyMembers = parseStringList(
    await redis.hGet(subscriberStatsLegacyMembersByUserIdKey, userId),
  );

  if (parsed) {
    legacyMembers.push(
      serializeLegacySubscriberMember({
        id: parsed.id,
        username: parsed.username,
        subscribers: parsed.subscribers,
        timestamp: parsed.timestamp ?? Date.now(),
      }),
    );
  }
  const uniqueLegacyMembers = [...new Set(legacyMembers)];
  if (uniqueLegacyMembers.length > 0) {
    await redis.zRem(subscriberStatsKey, uniqueLegacyMembers);
  }
  const usernamesToDelete = [
    ...(parsed ? [parsed.username] : []),
    ...(knownUsername ? [knownUsername] : []),
    ...uniqueLegacyMembers
      .map((member) => parseSubscriberMember(member)?.username)
      .filter((username): username is string => Boolean(username)),
  ];
  // Each step keeps the index-delete reserve, so the deletes below never start
  // in time a slow step already used (#382).
  const recentDeadlineMs = deadlineMs - subscriberErasureIndexReserveMs;
  for (const username of usernamesToDelete) {
    assertSubscriberErasureTime(recentDeadlineMs, "recent_subscribers");
    await eraseFromRecentSubscribers(redis, username, userId, recentDeadlineMs);
  }
  // The lookup indexes go last, so an erasure that times out before this
  // point is found and finished by the next submission.
  await deleteSubscriberIndexes(redis, userId, usernamesToDelete, deadlineMs);
  await redis.hDel(subscriberStatsErasedUserIdsKey, [userId]);
  const usernameUnknown = usernamesToDelete.length === 0;
  if (legacyLogPending) {
    logLegacyLogPending();
    return {
      status: "partial",
      userIds: [userId],
      reason: "legacy_log_pending",
      ...(usernameUnknown ? { usernameUnknown: true } : {}),
    };
  }
  // Sweep 09A (R-S9-04, R-S9-05): entries with an order record were cleared
  // by user ID above, but a legacy entry holds only the name. Without one,
  // the erasure can't confirm those are gone.
  if (usernameUnknown) {
    return {
      status: "partial",
      userIds: [userId],
      reason: "username_unknown",
      usernameUnknown: true,
    };
  }
  return { status: "complete", userIds: [userId] };
}

export async function untrackSubscriberByUsername(
  redis: RedisClient,
  username: string,
  deadlineMs = Date.now() + subscriberErasureBudgetMs,
): Promise<SubscriberErasureResult> {
  const normalized = normalizeUsername(username);
  const userId = await redis.hGet(
    subscriberStatsUsernameToUserIdKey,
    normalized,
  );
  if (userId) {
    return await untrackSubscriberById(redis, userId, username, deadlineMs);
  }

  // Keyed lookups only (#357): a username missing from the index is found
  // through the recent-subscriber index, never by scanning every subscriber.
  const matchingUserIds = await findRecentSubscriberUserIdsByUsername(
    redis,
    username,
  );
  if (matchingUserIds.length === 0) {
    // The user may exist only in the retired log, which no index covers.
    if (await retiredSubscriberLogMayHoldUnindexedMembers(redis)) {
      logLegacyLogPending();
      return { status: "partial", userIds: [], reason: "legacy_log_pending" };
    }
    return { status: "partial", userIds: [], reason: "user_not_found" };
  }
  // A nested partial result must not be lost (#387 review).
  let legacyLogPending = false;
  for (const matchingUserId of matchingUserIds) {
    const result = await untrackSubscriberById(
      redis,
      matchingUserId,
      username,
      deadlineMs,
    );
    if (result.status === "partial") legacyLogPending = true;
  }
  return legacyLogPending
    ? {
        status: "partial",
        userIds: matchingUserIds,
        reason: "legacy_log_pending",
      }
    : { status: "complete", userIds: matchingUserIds };
}
