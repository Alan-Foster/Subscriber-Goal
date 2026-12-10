import { cache, redis, type CacheHelper } from "@devvit/web/server";
import { prohibitedContentMessage } from "../../shared/contentPolicy";
import type { RedditClient, RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";

export const blacklistSubredditName = "SubGoal";
export const blacklistWikiPage = "blacklist";
export const blacklistCacheTtlSeconds = 5 * 60;
export const blacklistFetchTimeoutMs = 10_000;

const blacklistCacheKey = "subgoal:central-subreddit-blacklist:v1";
// Last list read successfully. Renewed on every successful read (#344).
export const blacklistLastKnownKey =
  "subgoal:central-subreddit-blacklist:last-known:v1";
export const blacklistLastKnownTtlMs = 30 * 24 * 60 * 60 * 1000;

type BlacklistStore = Pick<RedisClient, "get" | "set">;

type BlacklistOptions = {
  cacheHelper?: CacheHelper;
  redisClient?: BlacklistStore;
  timeoutMs?: number;
};

export class ProhibitedSubredditError extends Error {
  constructor() {
    super(prohibitedContentMessage);
    this.name = "ProhibitedSubredditError";
  }
}

export type SubredditBlacklistStatus = "blacklisted" | "allowed";

export function normalizeSubredditName(value: string): string {
  return value.trim().replace(/^r\//i, "").toLowerCase();
}

/**
 * The blacklist is optimistic (owner decision, #344). A failed wiki read uses
 * the last list that was read successfully; with no saved list, every
 * subreddit is allowed. Only a confirmed listing blocks.
 */
export async function isSubredditBlacklisted(
  reddit: RedditClient,
  subredditName: string,
  options: BlacklistOptions = {},
): Promise<boolean> {
  return (
    (await getSubredditBlacklistStatus(reddit, subredditName, options)) ===
    "blacklisted"
  );
}

export async function getSubredditBlacklistStatus(
  reddit: RedditClient,
  subredditName: string,
  options: BlacklistOptions = {},
): Promise<SubredditBlacklistStatus> {
  const cacheHelper = options.cacheHelper ?? cache;
  const store = options.redisClient ?? redis;
  const timeoutMs = options.timeoutMs ?? blacklistFetchTimeoutMs;
  let names: string[];
  try {
    names = await cacheHelper(
      async () => await loadBlacklistNames(reddit, store, timeoutMs),
      { key: blacklistCacheKey, ttl: blacklistCacheTtlSeconds },
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "blacklist_check_degraded",
      { workflow: "subreddit_blacklist", phase: "cache_read" },
      error,
    );
    names = await readLastKnownBlacklist(store);
  }
  return names.includes(normalizeSubredditName(subredditName))
    ? "blacklisted"
    : "allowed";
}

async function loadBlacklistNames(
  reddit: RedditClient,
  store: BlacklistStore,
  timeoutMs: number,
): Promise<string[]> {
  let names: string[];
  try {
    names = await fetchBlacklistNames(reddit, timeoutMs);
  } catch {
    // diagnostic-allow-silent: fetchBlacklistNames logs the wiki failure.
    return await readLastKnownBlacklist(store);
  }
  try {
    await store.set(blacklistLastKnownKey, JSON.stringify(names), {
      expiration: new Date(Date.now() + blacklistLastKnownTtlMs),
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "blacklist_check_degraded",
      { workflow: "subreddit_blacklist", phase: "last_known_write" },
      error,
    );
  }
  return names;
}

/** The last successfully read list, or [] (allow) when there is none. */
async function readLastKnownBlacklist(
  store: BlacklistStore,
): Promise<string[]> {
  try {
    const raw = await store.get(blacklistLastKnownKey);
    const parsed: unknown = raw === undefined ? undefined : JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.every((name) => typeof name === "string")
    ) {
      logDiagnostic("warn", "blacklist_last_known_used", {
        workflow: "subreddit_blacklist",
        phase: "fallback",
        entries: parsed.length,
      });
      return parsed;
    }
    logDiagnostic("warn", "blacklist_unavailable_allowed", {
      workflow: "subreddit_blacklist",
      phase: "fallback",
      reason: raw === undefined ? "no_last_known_list" : "last_known_invalid",
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "blacklist_unavailable_allowed",
      {
        workflow: "subreddit_blacklist",
        phase: "fallback",
        reason: "last_known_read_failed",
      },
      error,
    );
  }
  return [];
}

async function fetchBlacklistNames(
  reddit: RedditClient,
  timeoutMs: number,
): Promise<string[]> {
  try {
    const page = await withTimeout(
      reddit.getWikiPage(blacklistSubredditName, blacklistWikiPage),
      timeoutMs,
    );
    const content = page?.content;
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new Error("Wiki page returned no content.");
    }

    const parsed: unknown = JSON.parse(content);
    if (!Array.isArray(parsed) || !parsed.every(isBlacklistEntry)) {
      throw new Error("Wiki page JSON does not match the blacklist schema.");
    }

    return [...new Set(parsed.map(({ name }) => normalizeSubredditName(name)))];
  } catch (error) {
    logDiagnostic(
      "warn",
      "blacklist_check_degraded",
      { workflow: "subreddit_blacklist", phase: "wiki_read" },
      error,
    );
    throw error;
  }
}

function isBlacklistEntry(value: unknown): value is { name: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "name" in value &&
    typeof value.name === "string" &&
    normalizeSubredditName(value.name).length > 0
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`Blacklist request timed out after ${timeoutMs}ms.`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
