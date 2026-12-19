import { logDiagnostic } from "../../shared/diagnostics";
import {
  crosspostListKey,
  storeCorrespondingPost,
} from "../data/crosspostMappings";
import {
  isLinkId,
  type LinkId,
  type RedditClient,
  type RedisClient,
} from "../types";
import { getPostAvailability } from "../utils/postStatus";
import { isCrosspostMirrorGone, lookupCrosspostMirror } from "./mirrorLookup";

export const crosspostMirrorConflictLastRunKey =
  "crosspostMirrorConflictLastRunV1";
export const crosspostMirrorConflictCursorKey =
  "crosspostMirrorConflictCursorV1";
export const crosspostMirrorConflictSeenKey = "crosspostMirrorConflictSeenV1";
export const crosspostMirrorConflictFailureKey =
  "crosspostMirrorConflictFailureV1";

export const crosspostMirrorConflictIntervalMs = 6 * 60 * 60 * 1000;
/**
 * 45-day sweep window: extends past the 30-day pending crosspost retention
 * window so duplicate mirrors left behind after pending evidence ages out
 * are still reached (#516).
 */
export const crosspostMirrorConflictWindowMs = 45 * 24 * 60 * 60 * 1000;
export const crosspostMirrorConflictStateTtlSeconds = 7 * 24 * 60 * 60;
export const crosspostMirrorConflictFailureTtlSeconds = 24 * 60 * 60;
export const crosspostMirrorConflictScanLimit = 25;
export const crosspostMirrorConflictMaxPerRun = 5;
export const crosspostMirrorConflictFailureBackoffMs = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
] as const;

type HubPost = Awaited<ReturnType<RedditClient["getPostById"]>>;
type AppUser = NonNullable<Awaited<ReturnType<RedditClient["getAppUser"]>>>;

export type MirrorConflictOutcome =
  | { status: "reconciled"; keptMirrorId: LinkId; deletedMirrorId: LinkId }
  | { status: "repaired"; keptMirrorId: LinkId; previousMirrorId: LinkId }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

export type HubMirrorConflictSummary = {
  scanned: number;
  conflictsFound: number;
  reconciled: number;
  repaired: number;
  skipped: number;
  failed: number;
  completedSweep: boolean;
};

type FailureState = {
  count: number;
  firstSeenAt: number;
  nextRunAt: number;
};

function parseFailureState(raw: string | undefined): FailureState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<FailureState>;
    if (
      typeof parsed.count === "number" &&
      Number.isInteger(parsed.count) &&
      parsed.count > 0 &&
      typeof parsed.firstSeenAt === "number" &&
      Number.isFinite(parsed.firstSeenAt) &&
      typeof parsed.nextRunAt === "number" &&
      Number.isFinite(parsed.nextRunAt)
    ) {
      return {
        count: parsed.count,
        firstSeenAt: parsed.firstSeenAt,
        nextRunAt: parsed.nextRunAt,
      };
    }
    return undefined;
  } catch (error) {
    logDiagnostic(
      "warn",
      "crosspost_mirror_conflict_state_invalid",
      { workflow: "crosspost", phase: "mirror_conflict" },
      error,
    );
    return undefined;
  }
}

async function recordSweepFailure(
  redis: RedisClient,
  targetSubreddit: string,
  nowMs: number,
  reason: string,
  error: unknown,
): Promise<void> {
  const previous = parseFailureState(
    await redis.get(crosspostMirrorConflictFailureKey),
  );
  const count = (previous?.count ?? 0) + 1;
  const firstSeenAt = previous?.firstSeenAt ?? nowMs;
  const delayMs =
    crosspostMirrorConflictFailureBackoffMs[
      Math.min(count - 1, crosspostMirrorConflictFailureBackoffMs.length - 1)
    ] ?? crosspostMirrorConflictIntervalMs;
  const nextRunAt = nowMs + delayMs;
  await redis.set(
    crosspostMirrorConflictFailureKey,
    JSON.stringify({ count, firstSeenAt, nextRunAt }),
    {
      expiration: new Date(
        nowMs + crosspostMirrorConflictFailureTtlSeconds * 1000,
      ),
    },
  );
  logDiagnostic(
    "warn",
    "crosspost_mirror_conflict_sweep_failed",
    {
      workflow: "crosspost",
      phase: "mirror_conflict",
      targetSubreddit,
      reason,
      repeatCount: count,
      firstSeenAt,
      nextRunAt,
    },
    error,
  );
}

/**
 * Positive verification that a hub post is active, authored by the app
 * account, located in the hub subreddit, and explicitly crossposted from
 * `sourcePostId` (#516).
 */
export function isVerifiedAppOwnedMirror(
  post: HubPost | undefined,
  appUserId: string,
  targetSubreddit: string,
  sourcePostId: LinkId,
): post is HubPost & { id: LinkId } {
  if (!post || !isLinkId(post.id)) return false;
  if (!appUserId || post.authorId !== appUserId) return false;
  if (post.crosspostParentId !== sourcePostId) return false;
  if (
    typeof post.subredditName !== "string" ||
    post.subredditName.toLowerCase() !== targetSubreddit.toLowerCase()
  ) {
    return false;
  }
  return getPostAvailability(post).status === "active";
}

function chooseAuthoritativeMirror<T extends HubPost & { id: LinkId }>(
  postA: T,
  postB: T,
  mappedId: string | undefined,
): { keep: T; duplicate: T; mappedIsThird: boolean } {
  if (mappedId === postA.id) {
    return { keep: postA, duplicate: postB, mappedIsThird: false };
  }
  if (mappedId === postB.id) {
    return { keep: postB, duplicate: postA, mappedIsThird: false };
  }
  const timeA = postA.createdAt?.getTime?.() ?? Number.POSITIVE_INFINITY;
  const timeB = postB.createdAt?.getTime?.() ?? Number.POSITIVE_INFINITY;
  const keepA = timeA !== timeB ? timeA < timeB : postA.id < postB.id;
  const mappedIsThird = Boolean(mappedId && isLinkId(mappedId));
  return keepA
    ? { keep: postA, duplicate: postB, mappedIsThird }
    : { keep: postB, duplicate: postA, mappedIsThird };
}

async function shouldWriteMappingForSurvivor(
  reddit: RedditClient,
  mappedId: string | undefined,
  mappedIsThird: boolean,
): Promise<boolean> {
  if (!mappedId || !isLinkId(mappedId)) return true;
  if (!mappedIsThird) return false;
  try {
    return await isCrosspostMirrorGone(mappedId, reddit);
  } catch (error) {
    logDiagnostic(
      "warn",
      "crosspost_mirror_conflict_lookup_failed",
      {
        workflow: "crosspost",
        phase: "mirror_conflict",
        mirrorId: mappedId,
        reason: "third_mapping_lookup_failed",
      },
      error,
    );
    return false;
  }
}

async function reconcileVerifiedPair(
  reddit: RedditClient,
  redis: RedisClient,
  targetSubreddit: string,
  sourcePostId: LinkId,
  postA: HubPost,
  postB: HubPost,
  appUserId: string,
): Promise<MirrorConflictOutcome> {
  if (
    !isVerifiedAppOwnedMirror(
      postA,
      appUserId,
      targetSubreddit,
      sourcePostId,
    ) ||
    !isVerifiedAppOwnedMirror(postB, appUserId, targetSubreddit, sourcePostId)
  ) {
    logDiagnostic("warn", "crosspost_mirror_conflict_unverified", {
      workflow: "crosspost",
      phase: "mirror_conflict",
      targetSubreddit,
      postId: sourcePostId,
      reason: "ownership_or_source_unverified",
    });
    return { status: "skipped", reason: "ownership_or_source_unverified" };
  }
  if (postA.id === postB.id) {
    return { status: "skipped", reason: "same_mirror" };
  }

  const mappedId = await redis.hGet(crosspostListKey, sourcePostId);
  const { keep, duplicate, mappedIsThird } = chooseAuthoritativeMirror(
    postA,
    postB,
    mappedId,
  );
  if (await shouldWriteMappingForSurvivor(reddit, mappedId, mappedIsThird)) {
    await storeCorrespondingPost(redis, sourcePostId, keep.id);
  }
  try {
    await duplicate.delete();
  } catch (error) {
    logDiagnostic(
      "warn",
      "crosspost_mirror_conflict_delete_failed",
      {
        workflow: "crosspost",
        phase: "mirror_conflict",
        targetSubreddit,
        postId: sourcePostId,
        keptMirrorId: keep.id,
        deletedMirrorId: duplicate.id,
      },
      error,
    );
    return { status: "failed", reason: "delete_failed" };
  }
  logDiagnostic("info", "crosspost_mirror_conflict_reconciled", {
    workflow: "crosspost",
    phase: "mirror_conflict",
    targetSubreddit,
    postId: sourcePostId,
    keptMirrorId: keep.id,
    deletedMirrorId: duplicate.id,
  });
  return {
    status: "reconciled",
    keptMirrorId: keep.id,
    deletedMirrorId: duplicate.id,
  };
}

function isLookupGone(
  lookup: Awaited<ReturnType<typeof lookupCrosspostMirror>>,
): boolean {
  return (
    lookup.status === "missing" ||
    getPostAvailability(lookup.post).status === "terminal"
  );
}

/**
 * Fetches both hub posts by ID. If one is confirmed gone and the other is a
 * verified active app-owned mirror (when the gone one was mapped), repairs the
 * mapping. If both are active and positively verified app-owned mirrors of
 * `sourcePostId`, keeps the mapped (or oldest) mirror and deletes the
 * duplicate (#516). Never deletes unverified or non-app posts.
 */
export async function reconcileConflictingMirrorIds(
  reddit: RedditClient,
  redis: RedisClient,
  targetSubreddit: string,
  sourcePostId: LinkId,
  mirrorIdA: LinkId,
  mirrorIdB: LinkId,
  knownAppUser?: AppUser,
): Promise<MirrorConflictOutcome> {
  if (mirrorIdA === mirrorIdB) {
    return { status: "skipped", reason: "same_mirror" };
  }
  let appUser = knownAppUser;
  if (!appUser) {
    try {
      appUser = (await reddit.getAppUser()) ?? undefined;
    } catch (error) {
      logDiagnostic(
        "warn",
        "crosspost_mirror_conflict_lookup_failed",
        {
          workflow: "crosspost",
          phase: "mirror_conflict",
          targetSubreddit,
          postId: sourcePostId,
          reason: "app_user_lookup_failed",
        },
        error,
      );
      return { status: "skipped", reason: "app_user_lookup_failed" };
    }
  }
  if (!appUser?.id) {
    logDiagnostic("warn", "crosspost_mirror_conflict_unverified", {
      workflow: "crosspost",
      phase: "mirror_conflict",
      targetSubreddit,
      postId: sourcePostId,
      reason: "app_user_unavailable",
    });
    return { status: "skipped", reason: "app_user_unavailable" };
  }

  let lookupA: Awaited<ReturnType<typeof lookupCrosspostMirror>>;
  let lookupB: Awaited<ReturnType<typeof lookupCrosspostMirror>>;
  try {
    [lookupA, lookupB] = await Promise.all([
      lookupCrosspostMirror(mirrorIdA, reddit),
      lookupCrosspostMirror(mirrorIdB, reddit),
    ]);
  } catch (error) {
    logDiagnostic(
      "warn",
      "crosspost_mirror_conflict_lookup_failed",
      {
        workflow: "crosspost",
        phase: "mirror_conflict",
        targetSubreddit,
        postId: sourcePostId,
        reason: "mirror_lookup_failed",
      },
      error,
    );
    return { status: "skipped", reason: "mirror_lookup_failed" };
  }

  const goneA = isLookupGone(lookupA);
  const goneB = isLookupGone(lookupB);
  if (goneA !== goneB) {
    const surviving = goneA
      ? lookupB.status === "found"
        ? lookupB.post
        : undefined
      : lookupA.status === "found"
        ? lookupA.post
        : undefined;
    const goneId = goneA ? mirrorIdA : mirrorIdB;
    if (
      surviving &&
      isVerifiedAppOwnedMirror(
        surviving,
        appUser.id,
        targetSubreddit,
        sourcePostId,
      )
    ) {
      const mappedId = await redis.hGet(crosspostListKey, sourcePostId);
      if (mappedId === goneId || !mappedId || !isLinkId(mappedId)) {
        await storeCorrespondingPost(redis, sourcePostId, surviving.id);
        logDiagnostic("info", "crosspost_mirror_mapping_repaired", {
          workflow: "crosspost",
          phase: "mirror_conflict",
          targetSubreddit,
          postId: sourcePostId,
          previousMirrorId: goneId,
          repairedMirrorId: surviving.id,
        });
        return {
          status: "repaired",
          keptMirrorId: surviving.id,
          previousMirrorId: goneId,
        };
      }
    }
    return { status: "skipped", reason: "mirror_already_gone" };
  }
  if (lookupA.status !== "found" || lookupB.status !== "found") {
    return { status: "skipped", reason: "mirror_already_gone" };
  }

  return reconcileVerifiedPair(
    reddit,
    redis,
    targetSubreddit,
    sourcePostId,
    lookupA.post,
    lookupB.post,
    appUser.id,
  );
}

function recordOutcome(
  summary: HubMirrorConflictSummary,
  outcome: MirrorConflictOutcome,
): void {
  if (outcome.status === "reconciled") summary.reconciled += 1;
  else if (outcome.status === "repaired") summary.repaired += 1;
  else if (outcome.status === "failed") summary.failed += 1;
  else summary.skipped += 1;
}

function groupVerifiedMirrorsBySource(
  posts: HubPost[],
  appUserId: string,
  targetSubreddit: string,
): Map<LinkId, Array<HubPost & { id: LinkId }>> {
  const bySource = new Map<LinkId, Array<HubPost & { id: LinkId }>>();
  for (const post of posts) {
    const sourceId = post.crosspostParentId;
    if (
      !sourceId ||
      !isLinkId(sourceId) ||
      !isVerifiedAppOwnedMirror(post, appUserId, targetSubreddit, sourceId)
    ) {
      continue;
    }
    const list = bySource.get(sourceId) ?? [];
    list.push(post);
    bySource.set(sourceId, list);
  }
  return bySource;
}

async function reconcileSourceMirrors(
  reddit: RedditClient,
  redis: RedisClient,
  targetSubreddit: string,
  sourcePostId: LinkId,
  mirrors: Array<HubPost & { id: LinkId }>,
  appUser: AppUser,
  summary: HubMirrorConflictSummary,
  deadlineMs: number,
): Promise<void> {
  let survivor = mirrors[0]!;
  for (let i = 1; i < mirrors.length; i += 1) {
    if (
      summary.conflictsFound >= crosspostMirrorConflictMaxPerRun ||
      Date.now() >= deadlineMs
    ) {
      return;
    }
    summary.conflictsFound += 1;
    const outcome = await reconcileVerifiedPair(
      reddit,
      redis,
      targetSubreddit,
      sourcePostId,
      survivor,
      mirrors[i]!,
      appUser.id,
    );
    recordOutcome(summary, outcome);
    if (
      outcome.status === "reconciled" &&
      outcome.keptMirrorId === mirrors[i]!.id
    ) {
      survivor = mirrors[i]!;
    }
  }

  const [mappedId, seenId] = await Promise.all([
    redis.hGet(crosspostListKey, sourcePostId),
    redis.hGet(crosspostMirrorConflictSeenKey, sourcePostId),
  ]);
  const otherId =
    mappedId && isLinkId(mappedId) && mappedId !== survivor.id
      ? mappedId
      : seenId && isLinkId(seenId) && seenId !== survivor.id
        ? seenId
        : undefined;
  if (
    otherId &&
    summary.conflictsFound < crosspostMirrorConflictMaxPerRun &&
    Date.now() < deadlineMs
  ) {
    summary.conflictsFound += 1;
    const outcome = await reconcileConflictingMirrorIds(
      reddit,
      redis,
      targetSubreddit,
      sourcePostId,
      otherId,
      survivor.id,
      appUser,
    );
    recordOutcome(summary, outcome);
    if (outcome.status === "reconciled" || outcome.status === "repaired") {
      await redis.hSet(crosspostMirrorConflictSeenKey, {
        [sourcePostId]: outcome.keptMirrorId,
      });
      return;
    }
  }
  if (!seenId) {
    await redis.hSet(crosspostMirrorConflictSeenKey, {
      [sourcePostId]: survivor.id,
    });
  }
}

async function readSweepPage(
  reddit: RedditClient,
  targetSubreddit: string,
  after: string | undefined,
  cutoffMs: number,
): Promise<{
  posts: HubPost[];
  nextCursor: string | undefined;
  completedSweep: boolean;
}> {
  const listing = reddit.getNewPosts({
    subredditName: targetSubreddit,
    limit: crosspostMirrorConflictScanLimit,
    pageSize: crosspostMirrorConflictScanLimit,
    ...(after ? { after } : {}),
  });
  const posts: HubPost[] = [];
  let lastId: string | undefined;
  let reachedCutoff = false;
  if (
    typeof (listing as Partial<AsyncIterable<HubPost>>)[
      Symbol.asyncIterator
    ] === "function"
  ) {
    for await (const post of listing) {
      const createdMs = post.createdAt?.getTime?.() ?? NaN;
      if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
        reachedCutoff = true;
        break;
      }
      lastId = post.id;
      posts.push(post);
    }
    const hasMore = Boolean(listing.hasMore);
    const nextCursor =
      !reachedCutoff && hasMore && lastId && lastId !== after
        ? lastId
        : undefined;
    return { posts, nextCursor, completedSweep: nextCursor === undefined };
  }
  const fallbackPosts: HubPost[] = await listing.get(
    crosspostMirrorConflictScanLimit,
  );
  for (const post of fallbackPosts) {
    const createdMs = post.createdAt?.getTime?.() ?? NaN;
    if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
      reachedCutoff = true;
      break;
    }
    lastId = post.id;
    posts.push(post);
  }
  return { posts, nextCursor: undefined, completedSweep: true };
}

/**
 * Bounded, cursor-resumable periodic sweep of hub posts (up to 45 days back,
 * one 25-post page per run) that detects and reconciles conflicting live
 * app-owned mirrors and repairs mappings pointing to deleted mirrors even
 * after 30-day pending crosspost evidence ages out (#516).
 */
export async function reconcileConflictingHubMirrors(
  reddit: RedditClient,
  redis: RedisClient,
  targetSubreddit: string,
  {
    nowMs = Date.now(),
    deadlineMs = nowMs + 10_000,
    force = false,
  }: { nowMs?: number; deadlineMs?: number; force?: boolean } = {},
): Promise<{ summary: HubMirrorConflictSummary } | { skipped: string }> {
  const [cursorRaw, lastRunRaw, failureRaw] = await Promise.all([
    redis.get(crosspostMirrorConflictCursorKey),
    redis.get(crosspostMirrorConflictLastRunKey),
    redis.get(crosspostMirrorConflictFailureKey),
  ]);
  const failure = parseFailureState(failureRaw);
  if (!force && failure && failure.nextRunAt > nowMs) {
    logDiagnostic("info", "crosspost_mirror_conflict_sweep_skipped", {
      workflow: "crosspost",
      phase: "mirror_conflict",
      targetSubreddit,
      reason: "failure_backoff",
      nextRunAt: failure.nextRunAt,
    });
    return { skipped: "failure_backoff" };
  }
  const after = cursorRaw && isLinkId(cursorRaw) ? cursorRaw : undefined;
  const lastRun = lastRunRaw ? Number(lastRunRaw) : NaN;
  if (
    !force &&
    !after &&
    Number.isFinite(lastRun) &&
    nowMs - lastRun < crosspostMirrorConflictIntervalMs
  ) {
    logDiagnostic("info", "crosspost_mirror_conflict_sweep_skipped", {
      workflow: "crosspost",
      phase: "mirror_conflict",
      targetSubreddit,
      reason: "not_due",
    });
    return { skipped: "not_due" };
  }

  let appUser: AppUser | undefined;
  let page: Awaited<ReturnType<typeof readSweepPage>>;
  try {
    appUser = (await reddit.getAppUser()) ?? undefined;
    if (!appUser?.id) {
      await recordSweepFailure(
        redis,
        targetSubreddit,
        nowMs,
        "app_user_unavailable",
        new Error("App user unavailable for mirror conflict sweep."),
      );
      return { skipped: "app_user_unavailable" };
    }
    page = await readSweepPage(
      reddit,
      targetSubreddit,
      after,
      nowMs - crosspostMirrorConflictWindowMs,
    );
  } catch (error) {
    // diagnostic-allow-silent: logged with repeatCount and firstSeenAt by recordSweepFailure.
    await recordSweepFailure(
      redis,
      targetSubreddit,
      nowMs,
      "listing_read_failed",
      error,
    );
    return { skipped: "listing_read_failed" };
  }

  const bySource = groupVerifiedMirrorsBySource(
    page.posts,
    appUser.id,
    targetSubreddit,
  );
  const summary: HubMirrorConflictSummary = {
    scanned: page.posts.length,
    conflictsFound: 0,
    reconciled: 0,
    repaired: 0,
    skipped: 0,
    failed: 0,
    completedSweep: page.completedSweep,
  };

  for (const [sourcePostId, mirrors] of bySource) {
    if (
      summary.conflictsFound >= crosspostMirrorConflictMaxPerRun ||
      Date.now() >= deadlineMs
    ) {
      break;
    }
    await reconcileSourceMirrors(
      reddit,
      redis,
      targetSubreddit,
      sourcePostId,
      mirrors,
      appUser,
      summary,
      deadlineMs,
    );
  }

  await redis.del(crosspostMirrorConflictFailureKey);
  if (page.completedSweep) {
    await Promise.all([
      redis.del(
        crosspostMirrorConflictCursorKey,
        crosspostMirrorConflictSeenKey,
      ),
      redis.set(crosspostMirrorConflictLastRunKey, String(nowMs), {
        expiration: new Date(nowMs + crosspostMirrorConflictIntervalMs),
      }),
    ]);
  } else if (page.nextCursor) {
    await Promise.all([
      redis.set(crosspostMirrorConflictCursorKey, page.nextCursor, {
        expiration: new Date(
          nowMs + crosspostMirrorConflictStateTtlSeconds * 1000,
        ),
      }),
      redis.expire(
        crosspostMirrorConflictSeenKey,
        crosspostMirrorConflictStateTtlSeconds,
      ),
    ]);
  }

  logDiagnostic("info", "crosspost_mirror_conflict_sweep", {
    workflow: "crosspost",
    phase: "mirror_conflict",
    targetSubreddit,
    ...summary,
  });
  return { summary };
}
