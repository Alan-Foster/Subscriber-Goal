import { logDiagnostic } from "../../shared/diagnostics";
import {
  getCrosspostPendingByRevisionKey,
  parsePendingCrosspost,
} from "../data/crosspostData";
import {
  crosspostListByTimeKey,
  crosspostListKey,
  crosspostMappingRetentionMs,
  updateCrosspostMappings,
} from "../data/crosspostMappings";
import { isLinkId, type RedditClient, type RedisClient } from "../types";

// Keep the done marker for this migration until the rebuild is retired.
const rebuildKey = "crosspostMappingRebuildV1";
const progressKey = "crosspostMappingRebuildProgressV1";
const rebuildBatchSize = 25;
const progressTtlSeconds = 7 * 24 * 60 * 60;
export const maxMappingRebuildCursorStalls = 3;
export const mappingRebuildIncompleteState = "incomplete:cursor_stalled";

type Entry = { source: string; mirror: string; score: number };
const listingStopReasons = [
  "cutoff",
  "listing_exhausted",
  "cursor_stalled",
] as const;
type ListingStopReason = (typeof listingStopReasons)[number];
type Page = {
  entries: Entry[];
  next: string;
  phase: "listing" | "pending";
  oldestCrosspostMs?: number;
  listingStopReason?: ListingStopReason;
  cursorStalled?: boolean;
  stalledAfter?: string;
};
type Progress = {
  pagesRead: number;
  listingPagesRead: number;
  mappingsRestored: number;
  oldestCrosspostMs: number | undefined;
  listingStopReason: ListingStopReason | undefined;
  cursorStallCount: number;
};

export async function rebuildCrosspostMappings(
  reddit: RedditClient,
  redis: RedisClient,
  targetSubreddit: string,
  nowMs = Date.now(),
): Promise<void> {
  const state = await redis.get(rebuildKey);
  if (state === "done" || state === mappingRebuildIncompleteState) return;
  const cutoff = nowMs - crosspostMappingRetentionMs;
  const page = state?.startsWith("pending:")
    ? await readPendingPage(
        redis,
        targetSubreddit,
        Number(state.slice(8)),
        cutoff,
      )
    : await readListingPage(reddit, targetSubreddit, state?.slice(8), cutoff);

  await commitPage(redis, targetSubreddit, state, page);
}

function resolveNextState(
  page: Page,
  progress: Progress,
): { nextState: string; stalledExhausted: boolean } {
  if (page.cursorStalled) {
    if (progress.cursorStallCount < maxMappingRebuildCursorStalls) {
      return { nextState: page.next, stalledExhausted: false };
    }
    return { nextState: "pending:0", stalledExhausted: true };
  }
  if (page.next === "done" && progress.listingStopReason === "cursor_stalled") {
    return {
      nextState: mappingRebuildIncompleteState,
      stalledExhausted: false,
    };
  }
  return { nextState: page.next, stalledExhausted: false };
}

async function commitPage(
  redis: RedisClient,
  targetSubreddit: string,
  state: string | undefined,
  page: Page,
): Promise<void> {
  const committed: {
    progress?: Progress;
    nextState?: string;
    stalledExhausted?: boolean;
  } = {};
  await updateCrosspostMappings(redis, async () => {
    if ((await redis.get(rebuildKey)) !== state) return;
    const [missing, saved] = await Promise.all([
      getMissingMappings(redis, page.entries),
      redis.hGetAll(progressKey),
    ]);
    const progress = advanceProgress(saved, page, missing.length);
    const { nextState, stalledExhausted } = resolveNextState(page, progress);
    committed.progress = progress;
    committed.nextState = nextState;
    committed.stalledExhausted = stalledExhausted;
    const finished =
      nextState === "done" || nextState === mappingRebuildIncompleteState;
    return async (tx) => {
      if (missing.length > 0) {
        // WATCH + hMGet lets us insert only missing fields in a single hSet.
        await tx.hSet(
          crosspostListKey,
          Object.fromEntries(
            missing.map(({ source, mirror }) => [source, mirror]),
          ),
        );
        await tx.zAdd(
          crosspostListByTimeKey,
          ...missing.map(({ source, score }) => ({ member: source, score })),
        );
      }
      await tx.set(rebuildKey, nextState);
      if (finished) {
        await tx.del(progressKey);
      } else {
        await tx.hSet(progressKey, {
          pagesRead: String(progress.pagesRead),
          listingPagesRead: String(progress.listingPagesRead),
          mappingsRestored: String(progress.mappingsRestored),
          oldestCrosspostMs: String(progress.oldestCrosspostMs ?? ""),
          listingStopReason: progress.listingStopReason ?? "",
          cursorStallCount: String(progress.cursorStallCount),
        });
        await tx.expire(progressKey, progressTtlSeconds);
      }
    };
  }, [rebuildKey, progressKey]);
  if (committed.progress && committed.nextState) {
    logRebuildProgress(
      targetSubreddit,
      page,
      committed.progress,
      committed.nextState,
      Boolean(committed.stalledExhausted),
    );
  }
}

function oldestDate(
  previous: number | undefined,
  current: number | undefined,
): number | undefined {
  if (previous === undefined) return current;
  return current === undefined ? previous : Math.min(previous, current);
}

function advanceProgress(
  saved: Record<string, string>,
  page: Page,
  restored: number,
): Progress {
  const oldest = saved.oldestCrosspostMs
    ? new Date(Number(saved.oldestCrosspostMs)).getTime()
    : NaN;
  const savedReason = listingStopReasons.find(
    (reason) => reason === saved.listingStopReason,
  );
  const previousStalls = Number(saved.cursorStallCount) || 0;
  const cursorStallCount = page.cursorStalled
    ? previousStalls + 1
    : page.phase === "listing"
      ? 0
      : previousStalls;
  const listingStopReason =
    page.listingStopReason ??
    (page.phase === "listing" &&
    !page.cursorStalled &&
    savedReason === "cursor_stalled"
      ? undefined
      : savedReason);
  return {
    pagesRead: (Number(saved.pagesRead) || 0) + 1,
    listingPagesRead:
      (Number(saved.listingPagesRead) || 0) + Number(page.phase === "listing"),
    mappingsRestored: (Number(saved.mappingsRestored) || 0) + restored,
    oldestCrosspostMs: oldestDate(
      Number.isFinite(oldest) ? oldest : undefined,
      page.oldestCrosspostMs,
    ),
    listingStopReason,
    cursorStallCount,
  };
}

function logRebuildProgress(
  targetSubreddit: string,
  page: Page,
  progress: Progress,
  nextState: string,
  stalledExhausted: boolean,
): void {
  const context = {
    workflow: "crosspost",
    targetSubreddit,
    pagesRead: progress.pagesRead,
    listingPagesRead: progress.listingPagesRead,
    mappingsRestored: progress.mappingsRestored,
    oldestCrosspostDate:
      progress.oldestCrosspostMs === undefined
        ? "none"
        : new Date(progress.oldestCrosspostMs).toISOString(),
    listingStopReason: progress.listingStopReason,
  };
  if (page.cursorStalled) {
    logDiagnostic("warn", "crosspost_mapping_rebuild_cursor_stalled", {
      ...context,
      phase: page.phase,
      after: page.stalledAfter,
      repeatCount: progress.cursorStallCount,
      maxRetries: maxMappingRebuildCursorStalls,
      exhausted: stalledExhausted,
    });
  } else {
    logDiagnostic("info", "crosspost_mapping_rebuild_page", {
      ...context,
      phase: page.phase,
    });
  }
  if (nextState === "done") {
    logDiagnostic("info", "crosspost_mapping_rebuild_completed", context);
  } else if (nextState === mappingRebuildIncompleteState) {
    logDiagnostic("error", "crosspost_mapping_rebuild_incomplete", {
      ...context,
      reason: "cursor_stalled",
      cursorStallCount: progress.cursorStallCount,
    });
  }
}

async function getMissingMappings(redis: RedisClient, entries: Entry[]) {
  const bySource = new Map<string, Entry>();
  for (const entry of entries) {
    if (!bySource.has(entry.source)) bySource.set(entry.source, entry);
  }
  const unique = [...bySource.values()];
  if (unique.length === 0) return [];
  const mapped = await redis.hMGet(crosspostListKey, [...bySource.keys()]);
  return unique.filter((_, i) => mapped[i] == null);
}

async function readListingPage(
  reddit: RedditClient,
  subredditName: string,
  after: string | undefined,
  cutoff: number,
): Promise<Page> {
  const appUser = await reddit.getAppUser();
  if (!appUser)
    throw new Error(
      "Could not identify the app account for the crosspost rebuild.",
    );
  const listing = reddit.getNewPosts({
    subredditName,
    limit: rebuildBatchSize,
    pageSize: rebuildBatchSize,
    ...(after ? { after } : {}),
  });
  const entries: Entry[] = [];
  let lastId: string | undefined;
  let oldestCrosspostMs: number | undefined;
  for await (const post of listing) {
    const score = post.createdAt.getTime();
    const isAppCrosspost =
      post.authorId === appUser.id &&
      post.crosspostParentId &&
      isLinkId(post.crosspostParentId) &&
      isLinkId(post.id) &&
      Number.isFinite(score);
    if (isAppCrosspost)
      oldestCrosspostMs = oldestDate(oldestCrosspostMs, score);
    if (score < cutoff) {
      return {
        entries,
        phase: "listing",
        next: "pending:0",
        ...(oldestCrosspostMs === undefined ? {} : { oldestCrosspostMs }),
        listingStopReason: "cutoff",
      };
    }
    lastId = post.id;
    if (isAppCrosspost && post.crosspostParentId) {
      entries.push({ source: post.crosspostParentId, mirror: post.id, score });
    }
  }
  const page = {
    entries,
    phase: "listing" as const,
    ...(oldestCrosspostMs === undefined ? {} : { oldestCrosspostMs }),
  };
  if (listing.hasMore && lastId && lastId !== after) {
    return { ...page, next: `listing:${lastId}` };
  }
  if (listing.hasMore && lastId && lastId === after) {
    return {
      ...page,
      next: `listing:${after}`,
      cursorStalled: true,
      stalledAfter: after,
      listingStopReason: "cursor_stalled",
    };
  }
  return {
    ...page,
    next: "pending:0",
    listingStopReason: "listing_exhausted",
  };
}

async function readPendingPage(
  redis: RedisClient,
  targetSubreddit: string,
  cursor: number,
  cutoff: number,
): Promise<Page> {
  const page = await redis.hScan(
    getCrosspostPendingByRevisionKey(targetSubreddit),
    cursor,
    undefined,
    rebuildBatchSize,
  );
  const pending = page.fieldValues.map(({ field, value }) =>
    parsePendingCrosspost(value, field),
  );
  const entries = pending.flatMap((item) =>
    item?.createdCrosspostId && item.firstSeenMs >= cutoff
      ? [
          {
            source: item.postId,
            mirror: item.createdCrosspostId,
            score: item.firstSeenMs,
          },
        ]
      : [],
  );
  return {
    entries,
    phase: "pending",
    next: page.cursor ? `pending:${page.cursor}` : "done",
  };
}
