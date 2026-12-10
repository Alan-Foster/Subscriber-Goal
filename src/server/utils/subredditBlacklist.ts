import { cache, type CacheHelper } from "@devvit/web/server";
import { prohibitedContentMessage } from "../../shared/contentPolicy";
import type { RedditClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";

export const blacklistSubredditName = "SubGoal";
export const blacklistWikiPage = "blacklist";
export const blacklistCacheTtlSeconds = 5 * 60;
export const blacklistFetchTimeoutMs = 10_000;

const blacklistCacheKey = "subgoal:central-subreddit-blacklist:v1";

type BlacklistOptions = {
  cacheHelper?: CacheHelper;
  timeoutMs?: number;
};

export class ProhibitedSubredditError extends Error {
  constructor() {
    super(prohibitedContentMessage);
    this.name = "ProhibitedSubredditError";
  }
}

/** The blacklist could not be read, so the subreddit is neither allowed nor blocked. */
export class SubredditBlacklistUnavailableError extends Error {
  constructor() {
    super("Subreddit blacklist is unavailable.");
    this.name = "SubredditBlacklistUnavailableError";
  }
}

export type SubredditBlacklistStatus = "blacklisted" | "allowed" | "unknown";

export function normalizeSubredditName(value: string): string {
  return value.trim().replace(/^r\//i, "").toLowerCase();
}

/**
 * Interactive views fail open: an unreadable blacklist reads as not blocked.
 * Automated creation uses getSubredditBlacklistStatus and defers on unknown.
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
  try {
    const names = await cacheHelper(
      async () =>
        await fetchBlacklistNames(
          reddit,
          options.timeoutMs ?? blacklistFetchTimeoutMs,
        ),
      {
        key: blacklistCacheKey,
        ttl: blacklistCacheTtlSeconds,
      },
    );
    return names.includes(normalizeSubredditName(subredditName))
      ? "blacklisted"
      : "allowed";
  } catch (error) {
    logDiagnostic(
      "warn",
      "blacklist_check_degraded",
      { workflow: "subreddit_blacklist", phase: "cache_read" },
      error,
    );
    return "unknown";
  }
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
    // Throw instead of returning [], so an unreadable list is never cached
    // as a valid empty one.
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
