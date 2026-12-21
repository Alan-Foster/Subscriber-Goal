import { prohibitedContentMessage } from "../../shared/contentPolicy";
import type { RedditClient, RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import { startupRefreshCoolingDown, type CronActionOutcome } from "./cronRun";
import { withTimeout } from "./redditUtils";
import { runWatchedTransaction } from "./watchedTransaction";

export const blacklistSubredditName = "SubGoal";
export const blacklistWikiPage = "blacklist";
export const blacklistRefreshMs = 10 * 60 * 1000;
export const blacklistLastKnownKey =
  "subgoal:central-subreddit-blacklist:last-known:v1";
export const blacklistLastKnownTtlMs = 30 * 24 * 60 * 60 * 1000;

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

type BlacklistStore = Pick<RedisClient, "get">;

function decodeList(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((name) => typeof name === "string" && name.trim().length > 0)
  )
    throw new Error("Invalid saved blacklist");
  return parsed as string[];
}

// #344: only a confirmed listing blocks. No Reddit lookup on viewer or creation paths.
export async function isSubredditBlacklisted(
  store: BlacklistStore,
  subredditName: string,
): Promise<boolean> {
  return (
    (await getSubredditBlacklistStatus(store, subredditName)) === "blacklisted"
  );
}

export async function getSubredditBlacklistStatus(
  store: BlacklistStore,
  subredditName: string,
): Promise<SubredditBlacklistStatus> {
  let raw: string | undefined;
  try {
    raw = await store.get(blacklistLastKnownKey);
    if (raw !== undefined)
      return decodeList(raw).includes(normalizeSubredditName(subredditName))
        ? "blacklisted"
        : "allowed";
    logDiagnostic("warn", "blacklist_unavailable_allowed", {
      workflow: "subreddit_blacklist",
      phase: "saved_list",
      reason: "no_last_known_list",
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "blacklist_unavailable_allowed",
      {
        workflow: "subreddit_blacklist",
        phase: "saved_list",
        reason:
          raw === undefined ? "last_known_read_failed" : "last_known_invalid",
      },
      // A JSON parse error can contain part of the stored list.
      raw === undefined ? error : undefined,
    );
  }
  return "allowed";
}

// Redis EXPIRETIME returns an absolute Unix timestamp in seconds. Reading
// the value too lets a damaged record be repaired before the next interval.
async function isFresh(store: RedisClient): Promise<boolean> {
  const [raw, expires] = await Promise.all([
    store.get(blacklistLastKnownKey),
    store.expireTime(blacklistLastKnownKey),
  ]);
  if (raw === undefined) return false;
  try {
    decodeList(raw);
  } catch {
    logDiagnostic("warn", "blacklist_check_degraded", {
      workflow: "subreddit_blacklist",
      phase: "invalid_saved_list",
    });
    return false;
  }
  const age = Date.now() - (expires * 1000 - blacklistLastKnownTtlMs);
  return age >= 0 && age < blacklistRefreshMs;
}

export async function refreshSubredditBlacklist(
  reddit: RedditClient,
  store: RedisClient,
  deadlineMs: number,
): Promise<CronActionOutcome> {
  if (deadlineMs - Date.now() < 6250)
    return { status: "skipped", reason: "budget_exhausted" };
  if (await withTimeout(isFresh(store), 500, "Blacklist age check timed out"))
    return { status: "idle" };
  if (await startupRefreshCoolingDown(store, "blacklist_refresh"))
    return { status: "skipped", reason: "recent_failure" };
  const names = await fetchBlacklistNames(reddit, 3000);

  // Don't hold WATCH across the network read. If another tick refreshed
  // while this one waited, discard this response even if its content differs.
  const saveDeadline = Math.min(deadlineMs, Date.now() + 2500);
  const checkBudget = () => {
    if (Date.now() >= saveDeadline)
      throw new Error("Blacklist deadline reached");
  };
  const saved = await withTimeout(
    runWatchedTransaction<boolean>({
      redis: store,
      keys: [blacklistLastKnownKey],
      attempts: 2,
      beforeAttempt: checkBudget,
      prepare: async () => {
        if (await isFresh(store)) return { result: false };
        return {
          result: true,
          write: async (tx) => {
            checkBudget();
            await tx.set(blacklistLastKnownKey, JSON.stringify(names), {
              expiration: new Date(Date.now() + blacklistLastKnownTtlMs),
            });
            checkBudget();
          },
        };
      },
      exhaustedError: () => new Error("Blacklist update conflicted"),
    }),
    2500,
    "Blacklist save timed out",
  );
  return saved
    ? { status: "acted", detail: "updated" }
    : { status: "skipped", reason: "already_refreshed" };
}

async function fetchBlacklistNames(
  reddit: RedditClient,
  timeoutMs: number,
): Promise<string[]> {
  try {
    const page = await withTimeout(
      reddit.getWikiPage(blacklistSubredditName, blacklistWikiPage),
      timeoutMs,
      "Blacklist request timed out",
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
