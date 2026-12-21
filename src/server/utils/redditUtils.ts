import { logDiagnostic } from "../../shared/diagnostics";
import { cache, type CacheHelper } from "@devvit/web/server";
import { isSubredditId, type RedditClient } from "../types";
import { logCrosspostEvent, toErrorMessage } from "./crosspostLogs";

export type WikiPageRevision = {
  id: string;
  reason: string;
  /** Absent when Reddit doesn't say who wrote the revision. */
  authorId?: string;
  dateMs?: number;
};

export const WIKI_REVISION_FETCH_LIMIT = 100;
export const WIKI_FETCH_TIMEOUT_MS = 10_000;

export type WikiRevisionsFetchResult = {
  ok: boolean;
  revisions: WikiPageRevision[];
  errorMessage?: string;
  durationMs: number;
};

function normalizeTimestampMs(value: number): number {
  // Devvit may return timestamps in either seconds or milliseconds.
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string | Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        typeof timeoutMessage === "string"
          ? new Error(timeoutMessage)
          : timeoutMessage,
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function getSubredditIcon(
  reddit: RedditClient,
  subredditId: string,
  subredditSettings?: { communityIcon?: string },
  // Keep fallback app-owned to avoid external dependency for missing subreddit icons.
  // This replaces the prior remote redditforbusiness-derived fallback URL.
  defaultIconUrl: string = "/reddit_temp_logo.jpg",
  cacheHelper: CacheHelper = cache,
  requireFreshView = false,
): Promise<string> {
  if (!isSubredditId(subredditId)) {
    return defaultIconUrl;
  }
  if (subredditSettings?.communityIcon) {
    return subredditSettings.communityIcon;
  }
  try {
    return await cacheHelper(
      async () => {
        const subredditStyles = await reddit.getSubredditStyles(subredditId);
        return subredditStyles.icon ?? defaultIconUrl;
      },
      {
        key: `subgoal:subreddit-icon:v1:${subredditId}`,
        ttl: 60 * 60,
      },
    );
  } catch (error) {
    if (requireFreshView) throw error;
    logDiagnostic(
      "warn",
      "subreddit_icon_failed",
      { workflow: "post_view", phase: "styles", subredditId },
      error,
    );
    return defaultIconUrl;
  }
}

export async function safeGetWikiPageRevisions(
  reddit: RedditClient,
  subredditName: string,
  page: string,
  /** Read the page of revisions older than this one, not the newest page. */
  afterRevisionId?: string,
): Promise<WikiRevisionsFetchResult> {
  const startedAt = Date.now();

  try {
    const listing = reddit.getWikiPageRevisions({
      subredditName,
      page,
      limit: WIKI_REVISION_FETCH_LIMIT,
      ...(afterRevisionId ? { after: afterRevisionId } : {}),
    });
    const revisions = await withTimeout(
      listing.get(WIKI_REVISION_FETCH_LIMIT),
      WIKI_FETCH_TIMEOUT_MS,
      `Timed out fetching wiki revisions for ${subredditName}/${page}`,
    );
    const mapped = revisions.map((revision) => {
      const maybeDate =
        revision.date ?? (revision as { revisionDate?: unknown }).revisionDate;
      let dateMs: number | undefined;
      if (maybeDate instanceof Date) {
        const time = maybeDate.getTime();
        if (!Number.isNaN(time)) dateMs = time;
      } else if (typeof maybeDate === "number") {
        dateMs = normalizeTimestampMs(maybeDate);
      } else if (typeof maybeDate === "string") {
        const parsed = Date.parse(maybeDate);
        if (!Number.isNaN(parsed)) {
          dateMs = parsed;
        }
      }

      return {
        id: revision.id,
        reason: revision.reason ?? "",
        ...(revision.authorId ? { authorId: revision.authorId } : {}),
        ...(typeof dateMs === "number" ? { dateMs } : {}),
      };
    });
    const durationMs = Date.now() - startedAt;
    return {
      ok: true,
      revisions: mapped,
      durationMs,
    };
  } catch (e) {
    const errorMessage = toErrorMessage(e);
    const durationMs = Date.now() - startedAt;
    logCrosspostEvent(
      {
        event: "wiki_fetch_failed",
        targetSubreddit: subredditName,
        page,
        reason: afterRevisionId
          ? "fetch_older_wiki_revisions"
          : "fetch_wiki_revisions",
        errorMessage,
        durationMs,
      },
      "error",
    );
    return {
      ok: false,
      revisions: [],
      errorMessage,
      durationMs,
    };
  }
}
