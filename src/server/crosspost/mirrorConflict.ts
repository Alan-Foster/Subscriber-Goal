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

export const crosspostMirrorConflictLastRunKey =
  "crosspostMirrorConflictLastRunV1";
export const crosspostMirrorConflictIntervalMs = 6 * 60 * 60 * 1000;
export const crosspostMirrorConflictScanLimit = 25;
export const crosspostMirrorConflictMaxPerRun = 5;

type HubPost = Awaited<ReturnType<RedditClient["getPostById"]>>;
type AppUser = NonNullable<Awaited<ReturnType<RedditClient["getAppUser"]>>>;

export type MirrorConflictOutcome =
  | { status: "reconciled"; keptMirrorId: LinkId; deletedMirrorId: LinkId }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

export type HubMirrorConflictSummary = {
  scanned: number;
  conflictsFound: number;
  reconciled: number;
  skipped: number;
  failed: number;
};

/**
 * Positive verification that a hub post is live, authored by the app account,
 * located in the hub subreddit (when reported), and explicitly crossposted
 * from `sourcePostId` (#516).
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
): { keep: T; duplicate: T; needsMappingWrite: boolean } {
  if (mappedId === postA.id) {
    return { keep: postA, duplicate: postB, needsMappingWrite: false };
  }
  if (mappedId === postB.id) {
    return { keep: postB, duplicate: postA, needsMappingWrite: false };
  }
  const timeA = postA.createdAt?.getTime?.() ?? Number.POSITIVE_INFINITY;
  const timeB = postB.createdAt?.getTime?.() ?? Number.POSITIVE_INFINITY;
  const keepA = timeA !== timeB ? timeA < timeB : postA.id < postB.id;
  // Never overwrite an existing valid mapping pointing to a third mirror.
  const needsMappingWrite = !mappedId || !isLinkId(mappedId);
  return keepA
    ? { keep: postA, duplicate: postB, needsMappingWrite }
    : { keep: postB, duplicate: postA, needsMappingWrite };
}

async function reconcileVerifiedPair(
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
  const { keep, duplicate, needsMappingWrite } = chooseAuthoritativeMirror(
    postA,
    postB,
    mappedId,
  );
  if (needsMappingWrite) {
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

/**
 * Fetches both hub posts by ID, positively verifies app ownership and source
 * crosspost identity on both, keeps the mapped (or oldest) mirror, and deletes
 * the duplicate (#516). Never deletes unverified or non-app posts.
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

  let postA: HubPost;
  let postB: HubPost;
  try {
    [postA, postB] = await Promise.all([
      reddit.getPostById(mirrorIdA),
      reddit.getPostById(mirrorIdB),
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

  return reconcileVerifiedPair(
    redis,
    targetSubreddit,
    sourcePostId,
    postA,
    postB,
    appUser.id,
  );
}

function recordOutcome(
  summary: HubMirrorConflictSummary,
  outcome: MirrorConflictOutcome,
): void {
  if (outcome.status === "reconciled") summary.reconciled += 1;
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
  if (mirrors.length >= 2) {
    let survivor = mirrors[0]!;
    for (let i = 1; i < mirrors.length; i += 1) {
      if (
        summary.conflictsFound >= crosspostMirrorConflictMaxPerRun ||
        Date.now() >= deadlineMs
      ) {
        break;
      }
      summary.conflictsFound += 1;
      const outcome = await reconcileVerifiedPair(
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
    return;
  }

  const single = mirrors[0]!;
  const mappedId = await redis.hGet(crosspostListKey, sourcePostId);
  if (mappedId && isLinkId(mappedId) && mappedId !== single.id) {
    summary.conflictsFound += 1;
    const outcome = await reconcileConflictingMirrorIds(
      reddit,
      redis,
      targetSubreddit,
      sourcePostId,
      mappedId,
      single.id,
      appUser,
    );
    recordOutcome(summary, outcome);
  }
}

/**
 * Bounded periodic sweep of the latest hub posts that detects and reconciles
 * conflicting live app-owned mirrors for the same source post even after
 * 30-day pending crosspost evidence has aged out (#516).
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
  if (!force) {
    const lastRunRaw = await redis.get(crosspostMirrorConflictLastRunKey);
    const lastRun = lastRunRaw ? Number(lastRunRaw) : NaN;
    if (
      Number.isFinite(lastRun) &&
      nowMs - lastRun < crosspostMirrorConflictIntervalMs
    ) {
      return { skipped: "not_due" };
    }
  }

  const appUser = await reddit.getAppUser();
  if (!appUser?.id) {
    logDiagnostic("warn", "crosspost_mirror_conflict_unverified", {
      workflow: "crosspost",
      phase: "mirror_conflict",
      targetSubreddit,
      reason: "app_user_unavailable",
    });
    return { skipped: "app_user_unavailable" };
  }

  const posts = await reddit
    .getNewPosts({
      subredditName: targetSubreddit,
      limit: crosspostMirrorConflictScanLimit,
      pageSize: crosspostMirrorConflictScanLimit,
    })
    .get(crosspostMirrorConflictScanLimit);

  const bySource = groupVerifiedMirrorsBySource(
    posts,
    appUser.id,
    targetSubreddit,
  );
  const summary: HubMirrorConflictSummary = {
    scanned: posts.length,
    conflictsFound: 0,
    reconciled: 0,
    skipped: 0,
    failed: 0,
  };

  let deferred = false;
  for (const [sourcePostId, mirrors] of bySource) {
    if (
      summary.conflictsFound >= crosspostMirrorConflictMaxPerRun ||
      Date.now() >= deadlineMs
    ) {
      deferred = true;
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

  if (!deferred) {
    await redis.set(crosspostMirrorConflictLastRunKey, String(nowMs), {
      expiration: new Date(nowMs + crosspostMirrorConflictIntervalMs),
    });
  }
  return { summary };
}
