import { logDiagnostic } from "../../shared/diagnostics";
import {
  ctaOnlyPostKind,
  resolvePostKindFromPostData,
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
} from "../../shared/postKind";
import {
  isLinkId,
  type LinkId,
  type RedditClient,
  type RedisClient,
} from "../types";
import type { HighlightNotificationOutcome } from "../utils/highlightFailureNotifications";
import { getCanonicalGoalPointer } from "../data/highlightManagement";
import { getQueuedUpdates, getTrackedPosts } from "../data/updaterData";
import { getSubGoalData } from "../data/subGoalData";
import {
  getRegisteredSubscriberGoalPosts,
  registerSubscriberGoalPost,
} from "../data/subscriberGoalPostRegistry";
import { getPostAvailability } from "../utils/postStatus";
import {
  confirmPostDeleted,
  isPostAbsenceCandidate,
} from "./postDeletionConfirmation";
import type { HighlightResult } from "../utils/communityHighlights";
import { getPersistedSubscriberGoalPostIds } from "../data/subscriberGoalCandidates";
import {
  readGoalPostData,
  type GoalPostData,
  type GoalPostDataSource,
} from "./goalPostData";
import {
  isSubscriberGoalPostRetired,
  resumeIncompleteRetirement,
  retireSubscriberGoalPost,
} from "./postRetirement";

export const onboardingAuthorSearchLimit = 100;
export const onboardingAuthorSearchMaxPages = 5;
export const onboardingAuthorSearchBudgetMs = 5_000;
export const onboardingRecentPostsLimit = 25;
export const goalDiscoverySearchCursorKey =
  "subscriber_goal_discovery_search_cursor_v1";
export const goalDiscoverySearchCursorTtlMs = 24 * 60 * 60 * 1000;
export const maxDeferredSearchPostIds = 50;

type GoalDiscoverySearchCursor =
  | {
      status: "in_progress";
      newestSeenId?: LinkId;
      after: LinkId;
      firstTruncatedAt: number;
      truncationCount: number;
      deferredPostIds?: LinkId[];
    }
  | {
      status: "complete";
      newestSeenId: LinkId;
      completedAt: number;
      deferredPostIds?: LinkId[];
    };

export type OnboardingLifecycleSource =
  "install" | "upgrade" | "recovery" | "unknown";

export type OnboardingExistingSource =
  | "registered"
  | "tracked"
  | "queued"
  | "persisted"
  | "highlighted"
  | "search"
  | "recent";

export type OnboardingGoalClassification =
  "classic" | "tiny" | "cta" | "ambiguous";

export type GoalClassificationConfidence =
  "explicit" | "migrated_consistent" | "ambiguous";

export type OnboardingDetectionDiagnostics = {
  registeredInspected: number;
  trackedInspected: number;
  queuedInspected: number;
  persistedInspected: number;
  highlightedInspected: number;
  searchInspected: number;
  recentInspected: number;
  validated: number;
  stalePruned: number;
  failed: number;
};

type CandidatePost = GoalPostDataSource & {
  id?: string;
  authorName?: string;
  subredditId?: string;
  subredditName?: string;
  createdAt?: Date | string | number;
  removedByCategory?: string;
  archived?: boolean;
  locked?: boolean;
  isHighlighted?: () => Promise<boolean>;
  highlight?: (options?: {
    highlightUntil?: Date;
    highlightLabelType?:
      "ANNOUNCEMENT" | "EVENT" | "MEGATHREAD" | "SHOW_POST_FLAIR";
  }) => Promise<void>;
  unhighlight?: () => Promise<void>;
  title?: string;
  permalink?: string;
  url?: string;
  postHeight?: unknown;
};

export type OnboardingGoalCandidate = {
  postId: LinkId;
  post: CandidatePost;
  source: OnboardingExistingSource;
  createdAtMs?: number;
  isHighlighted: boolean;
  postKind?: string;
  postHeight?: string;
  classification: OnboardingGoalClassification;
  classificationConfidence: GoalClassificationConfidence;
  goal?: number;
  completedTime?: number;
  autoCreateNextGoal?: boolean;
  autoCreateNextGoalConfigured?: boolean;
  postDataOnly?: boolean;
  discoveryOrder: number;
};

export type OnboardingHighlightEnsuranceResult =
  OnboardingDetectionDiagnostics & {
    status: "missing" | "existing" | "existing_not_highlighted" | "completed";
    unknownPostIds?: readonly LinkId[];
    postDataOnly?: boolean;
    discoveryIncomplete?: boolean;
    postId?: string;
    source?: OnboardingExistingSource;
    classification?: OnboardingGoalClassification;
    classificationConfidence?: GoalClassificationConfidence;
    selectedWasAlreadyHighlighted?: boolean;
    /** Whether this run called the selected goal's own highlight(). */
    highlightWriteAttempted?: boolean;
    /** The selected goal's own read-back (listing and isHighlighted). */
    selectedVerifiedHighlighted?: boolean;
    pausedByRemovedGoal?: boolean;
    removedGoalBlockerPostIds?: string[];
    candidateCount: number;
    highlightedClassicCount: number;
    highlightedProtectedCount: number;
    highlightedAmbiguousCount: number;
    classicPostsUnhighlighted: string[];
    highlightSelectedPostId?: string;
    managedHighlightsRemoved?: string[];
    protectedHighlightsPreserved: string[];
    eligiblePostIds: string[];
    unhighlightedEligiblePostIds: string[];
    verificationResult?: "highlighted" | "not_highlighted";
    reconciliationOutcome?: "complete" | "degraded" | "failed";
    failureCategories?: HighlightResult["issues"][number]["category"][];
    capacityOutcome?: HighlightResult["capacityOutcome"];
    capacityOnly?: boolean;
    cleanupOutcome?: HighlightResult["cleanupOutcome"];
    rollbackOutcome?: HighlightResult["rollbackOutcome"];
    notificationOutcome?: HighlightNotificationOutcome;
    goal?: number;
    completedTime?: number;
    autoCreateNextGoal?: boolean;
    autoCreateNextGoalConfigured?: boolean;
    deferredCompletedGoal?: {
      postId: string;
      completedTime: number;
      autoCreateNextGoal: boolean;
    };
    supersededCompletedPostIds?: string[];
    errorMessage?: string;
  };

export const emptySummary = (): OnboardingDetectionDiagnostics => ({
  registeredInspected: 0,
  trackedInspected: 0,
  queuedInspected: 0,
  persistedInspected: 0,
  highlightedInspected: 0,
  searchInspected: 0,
  recentInspected: 0,
  validated: 0,
  stalePruned: 0,
  failed: 0,
});

/**
 * Discovers every valid app-owned goal needed by highlight reconciliation.
 * Unlike duplicate prevention, this intentionally includes old unhighlighted goals so an
 * install/upgrade can restore the newest one instead of creating a duplicate.
 */
export async function findValidSubscriberGoals(
  reddit: RedditClient,
  redis: RedisClient,
  nowMs = Date.now(),
  includeRecovery = true,
): Promise<
  OnboardingDetectionDiagnostics & {
    candidates: OnboardingGoalCandidate[];
    removedActiveGoals: OnboardingGoalCandidate[];
    unknownPostIds: LinkId[];
    discoveryIncomplete: boolean;
  }
> {
  const diagnostics: OnboardingDetectionDiagnostics = {
    registeredInspected: 0,
    trackedInspected: 0,
    queuedInspected: 0,
    persistedInspected: 0,
    highlightedInspected: 0,
    searchInspected: 0,
    recentInspected: 0,
    validated: 0,
    stalePruned: 0,
    failed: 0,
  };
  // Read before the registry: see getSubscriberGoalCandidatePostIds (#357).
  const persisted = await getPersistedSubscriberGoalPostIds(redis);
  const [registered, tracked, queued, canonicalPointer, subreddit, appUser] =
    await Promise.all([
      getRegisteredSubscriberGoalPosts(redis),
      getTrackedPosts(redis),
      getQueuedUpdates(redis),
      getCanonicalGoalPointer(redis),
      reddit.getCurrentSubreddit(),
      reddit.getAppUser(),
    ]);
  if (!appUser?.username) {
    throw new Error(
      "Could not resolve app user while checking onboarding posts.",
    );
  }
  const canonicalPostId = canonicalPointer?.canonicalPostId;
  const registeredWithCanonical =
    canonicalPostId && !registered.includes(canonicalPostId)
      ? [canonicalPostId, ...registered]
      : registered;
  const highlightedPosts = await subreddit.getHighlightedPosts();
  const highlightedPostIds = new Set<string>(
    highlightedPosts.map(({ postId }) => postId),
  );
  diagnostics.highlightedInspected = highlightedPosts.length;

  const candidates: OnboardingGoalCandidate[] = [];
  const removedActiveGoals: OnboardingGoalCandidate[] = [];
  const unknownPostIds: LinkId[] = [];
  const seen = new Set<string>();
  const inspect = createGoalInspector({
    redis,
    subreddit,
    username: appUser.username,
    highlightedPostIds,
    candidates,
    removedActiveGoals,
    unknownPostIds,
    seen,
    diagnostics,
    nowMs,
  });

  const knownSources: [OnboardingExistingSource, string[]][] = [
    ["registered", registeredWithCanonical],
    ["tracked", tracked],
    ["queued", queued],
    ["persisted", persisted],
  ];
  const discovery: DiscoveryPass = {
    reddit,
    redis,
    nowMs,
    diagnostics,
    seen,
    inspect,
    unknownPostIds,
    hasUnfinishedClassicCandidate: () =>
      candidates.some(
        (candidate) =>
          candidate.classification === "classic" && !candidate.completedTime,
      ),
    hasRemovedActiveGoal: () => removedActiveGoals.length > 0,
    getDeferredPostIds: () => [
      ...new Set([
        ...unknownPostIds,
        ...removedActiveGoals.map(({ postId }) => postId),
      ]),
    ],
  };
  await inspectKnownGoalPosts(discovery, knownSources);
  await inspectHighlightedGoalPosts(discovery, highlightedPosts);
  const discoveryIncomplete = includeRecovery
    ? await searchForGoalPosts(discovery, subreddit.name, appUser.username)
    : false;
  return {
    ...diagnostics,
    candidates,
    removedActiveGoals,
    unknownPostIds,
    discoveryIncomplete,
  };
}

type DiscoveryPass = {
  reddit: RedditClient;
  redis: RedisClient;
  nowMs: number;
  diagnostics: OnboardingDetectionDiagnostics;
  seen: Set<string>;
  unknownPostIds: LinkId[];
  hasUnfinishedClassicCandidate: () => boolean;
  hasRemovedActiveGoal: () => boolean;
  getDeferredPostIds: () => LinkId[];
  inspect: (
    post: CandidatePost,
    source: OnboardingExistingSource,
    pruneInvalid: boolean,
  ) => Promise<void>;
};

function createGoalInspector({
  redis,
  subreddit,
  username,
  highlightedPostIds,
  candidates,
  removedActiveGoals,
  unknownPostIds,
  seen,
  diagnostics,
  nowMs,
}: {
  redis: RedisClient;
  subreddit: Awaited<ReturnType<RedditClient["getCurrentSubreddit"]>>;
  username: string;
  highlightedPostIds: ReadonlySet<string>;
  candidates: OnboardingGoalCandidate[];
  removedActiveGoals: OnboardingGoalCandidate[];
  unknownPostIds: LinkId[];
  seen: Set<string>;
  diagnostics: OnboardingDetectionDiagnostics;
  nowMs: number;
}): DiscoveryPass["inspect"] {
  let discoveryOrder = 0;
  return async (
    post: CandidatePost,
    source: OnboardingExistingSource,
    pruneInvalid: boolean,
  ): Promise<void> => {
    const postId = post.id;
    if (!postId || seen.has(postId) || !isLinkId(postId)) return;
    seen.add(postId);
    if (await isSubscriberGoalPostRetired(redis, postId)) return;
    const availability = getPostAvailability(post);
    const candidate = await evaluateSubscriberGoalCandidate(
      redis,
      post,
      subreddit,
      username,
    );
    if (candidate.status === "unknown") {
      unknownPostIds.push(postId);
      return;
    }
    if (availability.status === "temporarily_removed") {
      // Historical removals must not block unrelated work. Only an unfinished
      // classic goal prevents a replacement; none of these posts are pruned.
      if (candidate.status !== "goal") return;
      const metadata = getGoalCandidateMetadata(post, candidate.data);
      if (metadata.classification !== "classic") return;
      const goalData = await getSubGoalData(
        redis,
        postId,
        candidate.data.postData,
      );
      if (goalData.completedTime) return;
      const createdAtMs = getCreatedAtMs(post.createdAt);
      removedActiveGoals.push({
        postId,
        post,
        source,
        ...(createdAtMs === undefined ? {} : { createdAtMs }),
        isHighlighted: false,
        ...metadata,
        goal: goalData.goal,
        completedTime: goalData.completedTime,
        discoveryOrder: discoveryOrder++,
      });
      return;
    }
    if (candidate.status !== "goal") {
      if (candidate.status === "not_goal" && pruneInvalid) {
        await pruneStaleCandidate(redis, postId);
        diagnostics.stalePruned += 1;
      }
      return;
    }
    const metadata = getGoalCandidateMetadata(post, candidate.data);
    const isHighlighted = highlightedPostIds.has(postId);
    const goalData =
      metadata.classification === "classic"
        ? await getSubGoalData(redis, postId, candidate.data.postData)
        : undefined;
    diagnostics.validated += 1;
    await registerSubscriberGoalPost(
      redis,
      postId,
      getCreatedAtMs(post.createdAt) ?? nowMs,
    );
    const createdAtMs = getCreatedAtMs(post.createdAt);
    candidates.push({
      postId,
      post,
      source,
      ...(createdAtMs === undefined ? {} : { createdAtMs }),
      isHighlighted,
      // Registry membership is rebuilt during discovery. It cannot prove the
      // installation still has a configuration for a kind-only candidate.
      ...(!candidate.data.hasPersistedGoal &&
      metadata.classification === "ambiguous" &&
      !metadata.postHeight
        ? { postDataOnly: true }
        : {}),
      ...metadata,
      ...(goalData?.goal === undefined ? {} : { goal: goalData.goal }),
      ...(goalData?.completedTime === undefined
        ? {}
        : { completedTime: goalData.completedTime }),
      discoveryOrder: discoveryOrder++,
    });
  };
}

async function inspectKnownGoalPosts(
  pass: DiscoveryPass,
  knownSources: [OnboardingExistingSource, string[]][],
): Promise<void> {
  const { reddit, redis, nowMs, diagnostics, seen, inspect } = pass;
  for (const [source, postIds] of knownSources) {
    for (const postId of postIds) {
      if (seen.has(postId) || !isLinkId(postId)) continue;
      incrementInspected(diagnostics, source);
      // R-W5-19: a tombstoned post still listed here is an incomplete
      // retirement. Give legacy work to maintenance and skip the post.
      if (await isSubscriberGoalPostRetired(redis, postId)) {
        seen.add(postId);
        await resumeIncompleteRetirement(redis, postId, source, nowMs);
        continue;
      }
      try {
        const fetched = (await reddit.getPostById(postId)) as
          CandidatePost | undefined;
        if (!fetched) {
          throw new Error(
            `Reddit returned no post and no confirmed missing-post response for ${postId}.`,
          );
        }
        await inspect(fetched, source, true);
      } catch (error) {
        if (isPostAbsenceCandidate(error, postId)) {
          await handleCandidateAbsence(pass, postId, source, error);
          continue;
        }
        diagnostics.failed += 1;
        attachDetectionDiagnostics(error, diagnostics);
        throw error;
      }
    }
  }
}

/**
 * D13/D26 (R-S9-19): a miss is a candidate. Retire only when a fresh read
 * shows author deletion; otherwise the post is an unknown incumbent, so the
 * caller defers instead of creating a replacement.
 */
async function handleCandidateAbsence(
  { reddit, redis, nowMs, diagnostics, seen, unknownPostIds }: DiscoveryPass,
  postId: LinkId,
  source: OnboardingExistingSource,
  error: unknown,
): Promise<void> {
  seen.add(postId);
  const confirmation = await confirmPostDeleted(reddit, postId);
  if (confirmation.confirmed) {
    await retireSubscriberGoalPost(
      redis,
      postId,
      `removedByCategory:${confirmation.category}`,
      nowMs,
    );
    diagnostics.stalePruned += 1;
    return;
  }
  unknownPostIds.push(postId);
  logDiagnostic(
    "info",
    "goal_discovery_post_unavailable",
    {
      workflow: "goal_discovery",
      postId,
      source,
      reason: confirmation.reason,
      record: "R-S9-19",
    },
    error,
  );
}

async function inspectHighlightedGoalPosts(
  pass: DiscoveryPass,
  highlightedPosts: Awaited<
    ReturnType<
      Awaited<
        ReturnType<RedditClient["getCurrentSubreddit"]>
      >["getHighlightedPosts"]
    >
  >,
): Promise<void> {
  const { reddit, diagnostics, seen, inspect } = pass;
  for (const { postId } of highlightedPosts) {
    if (seen.has(postId)) continue;
    try {
      await inspect(
        (await reddit.getPostById(postId)) as CandidatePost,
        "highlighted",
        false,
      );
    } catch (error) {
      if (isLinkId(postId) && isPostAbsenceCandidate(error, postId)) {
        await handleCandidateAbsence(pass, postId, "highlighted", error);
      } else {
        diagnostics.failed += 1;
        attachDetectionDiagnostics(error, diagnostics);
        throw error;
      }
    }
  }
}

function parseDeferredPostIds(raw: unknown): LinkId[] {
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw.filter((id): id is LinkId => typeof id === "string" && isLinkId(id)),
    ),
  ].slice(0, maxDeferredSearchPostIds);
}

function parseGoalDiscoverySearchCursor(
  parsed: Record<string, unknown>,
  nowMs: number,
):
  | { status: "valid"; cursor: GoalDiscoverySearchCursor }
  | { status: "expired" | "invalid" } {
  const newestSeenId =
    typeof parsed.newestSeenId === "string" && isLinkId(parsed.newestSeenId)
      ? parsed.newestSeenId
      : undefined;
  const deferredPostIds = parseDeferredPostIds(parsed.deferredPostIds);
  const deferredField = deferredPostIds.length ? { deferredPostIds } : {};
  if (
    parsed.status === "complete" &&
    newestSeenId &&
    typeof parsed.completedAt === "number" &&
    Number.isFinite(parsed.completedAt)
  ) {
    if (parsed.completedAt + goalDiscoverySearchCursorTtlMs <= nowMs) {
      return { status: "expired" };
    }
    return {
      status: "valid",
      cursor: {
        status: "complete",
        newestSeenId,
        completedAt: parsed.completedAt,
        ...deferredField,
      },
    };
  }
  if (
    typeof parsed.after === "string" &&
    isLinkId(parsed.after) &&
    typeof parsed.firstTruncatedAt === "number" &&
    Number.isFinite(parsed.firstTruncatedAt) &&
    typeof parsed.truncationCount === "number" &&
    Number.isFinite(parsed.truncationCount) &&
    parsed.truncationCount >= 1
  ) {
    return {
      status: "valid",
      cursor: {
        status: "in_progress",
        ...(newestSeenId ? { newestSeenId } : {}),
        after: parsed.after,
        firstTruncatedAt: parsed.firstTruncatedAt,
        truncationCount: parsed.truncationCount,
        ...deferredField,
      },
    };
  }
  return { status: "invalid" };
}

async function readGoalDiscoverySearchCursor(
  redis: RedisClient,
  nowMs: number,
): Promise<GoalDiscoverySearchCursor | undefined> {
  const raw = await redis.get(goalDiscoverySearchCursorKey);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const result = parseGoalDiscoverySearchCursor(parsed, nowMs);
    if (result.status === "valid") return result.cursor;
    if (result.status === "invalid") {
      logDiagnostic("warn", "goal_discovery_search_cursor_invalid", {
        workflow: "goal_discovery",
        reason: "invalid_shape",
      });
    }
    return undefined;
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_discovery_search_cursor_invalid",
      { workflow: "goal_discovery", reason: "parse_error" },
      error,
    );
    return undefined;
  }
}

async function clearGoalDiscoverySearchCursor(
  redis: RedisClient,
  hadSavedCursor: boolean,
): Promise<void> {
  if (hadSavedCursor) await redis.del(goalDiscoverySearchCursorKey);
}

async function saveCompletedSearchWatermark(
  redis: RedisClient,
  {
    newestSeenId,
    completedAt,
    deferredPostIds,
    hadSavedCursor,
  }: {
    newestSeenId: LinkId | undefined;
    completedAt: number;
    deferredPostIds: LinkId[];
    hadSavedCursor: boolean;
  },
): Promise<void> {
  if (!newestSeenId) {
    await clearGoalDiscoverySearchCursor(redis, hadSavedCursor);
    return;
  }
  await redis.set(
    goalDiscoverySearchCursorKey,
    JSON.stringify({
      status: "complete",
      newestSeenId,
      completedAt,
      ...(deferredPostIds.length ? { deferredPostIds } : {}),
    }),
    { expiration: new Date(completedAt + goalDiscoverySearchCursorTtlMs) },
  );
}

type SearchTruncationReason =
  "page_limit" | "budget_exhausted" | "cursor_stalled";

async function recordSearchTruncation(
  redis: RedisClient,
  {
    subredditName,
    pagesRead,
    searchInspected,
    reason,
    newestSeenId,
    lastScannedCursor,
    deferredPostIds,
    savedCursor,
    nowMs,
  }: {
    subredditName: string;
    pagesRead: number;
    searchInspected: number;
    reason: SearchTruncationReason;
    newestSeenId: LinkId | undefined;
    lastScannedCursor: LinkId | undefined;
    deferredPostIds: LinkId[];
    savedCursor: GoalDiscoverySearchCursor | undefined;
    nowMs: number;
  },
): Promise<void> {
  const inProgress =
    savedCursor?.status === "in_progress" ? savedCursor : undefined;
  const firstTruncatedAt = inProgress?.firstTruncatedAt ?? nowMs;
  const truncationCount = (inProgress?.truncationCount ?? 0) + 1;
  if (lastScannedCursor && reason !== "cursor_stalled") {
    await redis.set(
      goalDiscoverySearchCursorKey,
      JSON.stringify({
        status: "in_progress",
        ...(newestSeenId ? { newestSeenId } : {}),
        after: lastScannedCursor,
        firstTruncatedAt,
        truncationCount,
        ...(deferredPostIds.length ? { deferredPostIds } : {}),
      }),
      { expiration: new Date(nowMs + goalDiscoverySearchCursorTtlMs) },
    );
  }
  logDiagnostic("warn", "goal_discovery_search_truncated", {
    workflow: "goal_discovery",
    subredditName,
    pagesRead,
    searchInspected,
    reason,
    repeatCount: truncationCount,
    firstSeenAt: firstTruncatedAt,
  });
}

async function inspectDeferredSearchPosts(
  pass: DiscoveryPass,
  postIds: readonly LinkId[],
): Promise<void> {
  const { reddit, diagnostics, seen, inspect } = pass;
  for (const postId of postIds) {
    if (seen.has(postId)) continue;
    try {
      const fetched = (await reddit.getPostById(postId)) as
        CandidatePost | undefined;
      if (!fetched) {
        throw new Error(
          `Reddit returned no post and no confirmed missing-post response for ${postId}.`,
        );
      }
      await inspect(fetched, "search", false);
    } catch (error) {
      if (isPostAbsenceCandidate(error, postId)) {
        await handleCandidateAbsence(pass, postId, "search", error);
        continue;
      }
      diagnostics.failed += 1;
      attachDetectionDiagnostics(error, diagnostics);
      throw error;
    }
  }
}

async function inspectRecentGoalPosts(
  { reddit, diagnostics, inspect }: DiscoveryPass,
  subredditName: string,
): Promise<void> {
  const recentPosts = (await reddit
    .getNewPosts({
      subredditName,
      limit: onboardingRecentPostsLimit,
      pageSize: onboardingRecentPostsLimit,
    })
    .all()) as CandidatePost[];
  diagnostics.recentInspected += recentPosts.length;
  for (const post of recentPosts) await inspect(post, "recent", false);
}

async function inspectSearchPage(
  inspect: DiscoveryPass["inspect"],
  posts: CandidatePost[],
  watermarkPostId: LinkId | undefined,
): Promise<boolean> {
  let hitWatermark = false;
  for (const post of posts) {
    if (watermarkPostId && post.id === watermarkPostId) hitWatermark = true;
    await inspect(post, "search", false);
  }
  return hitWatermark;
}

type SearchPageStep =
  | { action: "done" }
  | {
      action: "continue";
      nextAfter: LinkId;
      resumed: boolean;
      scanned?: LinkId;
    }
  | {
      action: "truncated";
      reason: SearchTruncationReason;
      scanned?: LinkId;
    };

function resolveNextSearchPageStep({
  pageIndex,
  searchedPosts,
  hitWatermark,
  savedCursor,
  resumedFromSavedCursor,
  after,
  searchDeadlineMs,
}: {
  pageIndex: number;
  searchedPosts: CandidatePost[];
  hitWatermark: boolean;
  savedCursor: GoalDiscoverySearchCursor | undefined;
  resumedFromSavedCursor: boolean;
  after: LinkId | undefined;
  searchDeadlineMs: number;
}): SearchPageStep {
  if (hitWatermark && savedCursor?.status === "complete") {
    return { action: "done" };
  }
  if (searchedPosts.length < onboardingAuthorSearchLimit) {
    return { action: "done" };
  }
  if (
    pageIndex === 0 &&
    savedCursor?.status === "in_progress" &&
    !resumedFromSavedCursor
  ) {
    // #512: always read at least one page from the saved cursor so slow
    // Redis reads on page 0 cannot stall forward progress across runs.
    return { action: "continue", nextAfter: savedCursor.after, resumed: true };
  }
  const pageLastId = searchedPosts[searchedPosts.length - 1]?.id;
  if (!pageLastId || !isLinkId(pageLastId) || pageLastId === after) {
    return { action: "truncated", reason: "cursor_stalled" };
  }
  if (pageIndex + 1 >= onboardingAuthorSearchMaxPages) {
    return { action: "truncated", reason: "page_limit", scanned: pageLastId };
  }
  if (Date.now() >= searchDeadlineMs) {
    return {
      action: "truncated",
      reason: "budget_exhausted",
      scanned: pageLastId,
    };
  }
  return {
    action: "continue",
    nextAfter: pageLastId,
    resumed: resumedFromSavedCursor,
    scanned: pageLastId,
  };
}

async function finalizeSearchCursor(
  redis: RedisClient,
  {
    subredditName,
    pagesRead,
    searchInspected,
    truncatedReason,
    reachedEnd,
    newestSeenId,
    lastScannedCursor,
    deferredPostIds,
    savedCursor,
    hadSavedCursor,
    nowMs,
  }: {
    subredditName: string;
    pagesRead: number;
    searchInspected: number;
    truncatedReason: SearchTruncationReason | undefined;
    reachedEnd: boolean;
    newestSeenId: LinkId | undefined;
    lastScannedCursor: LinkId | undefined;
    deferredPostIds: LinkId[];
    savedCursor: GoalDiscoverySearchCursor | undefined;
    hadSavedCursor: boolean;
    nowMs: number;
  },
): Promise<boolean> {
  if (truncatedReason) {
    await recordSearchTruncation(redis, {
      subredditName,
      pagesRead,
      searchInspected,
      reason: truncatedReason,
      newestSeenId,
      lastScannedCursor,
      deferredPostIds,
      savedCursor,
      nowMs,
    });
    return true;
  }
  if (
    reachedEnd &&
    (pagesRead > 1 || hadSavedCursor) &&
    deferredPostIds.length <= maxDeferredSearchPostIds
  ) {
    const completedAt =
      savedCursor?.status === "complete" ? savedCursor.completedAt : nowMs;
    await saveCompletedSearchWatermark(redis, {
      newestSeenId,
      completedAt,
      deferredPostIds,
      hadSavedCursor,
    });
  } else {
    await clearGoalDiscoverySearchCursor(redis, hadSavedCursor);
  }
  return false;
}

async function searchForGoalPosts(
  pass: DiscoveryPass,
  subredditName: string,
  username: string,
): Promise<boolean> {
  const {
    reddit,
    redis,
    nowMs,
    diagnostics,
    inspect,
    hasUnfinishedClassicCandidate,
    hasRemovedActiveGoal,
    getDeferredPostIds,
  } = pass;
  const savedCursor = await readGoalDiscoverySearchCursor(redis, nowMs);
  const hadSavedCursor = savedCursor !== undefined;
  if (savedCursor?.deferredPostIds?.length) {
    await inspectDeferredSearchPosts(pass, savedCursor.deferredPostIds);
  }
  const searchDeadlineMs = Date.now() + onboardingAuthorSearchBudgetMs;
  let after: LinkId | undefined;
  let resumedFromSavedCursor = false;
  let newestSeenId: LinkId | undefined = savedCursor?.newestSeenId;
  let lastScannedCursor: LinkId | undefined =
    savedCursor?.status === "in_progress" ? savedCursor.after : undefined;
  let pagesRead = 0;
  let reachedEnd = false;
  let truncatedReason: SearchTruncationReason | undefined;

  for (
    let pageIndex = 0;
    pageIndex < onboardingAuthorSearchMaxPages;
    pageIndex += 1
  ) {
    const searchedPosts = (await reddit
      .searchPosts({
        query: `author:${username}`,
        subredditName,
        sort: "new",
        timeframe: "all",
        limit: onboardingAuthorSearchLimit,
        pageSize: onboardingAuthorSearchLimit,
        ...(after ? { after } : {}),
      })
      .all()) as CandidatePost[];
    pagesRead += 1;
    diagnostics.searchInspected += searchedPosts.length;
    if (pageIndex === 0) {
      const firstId = searchedPosts[0]?.id;
      if (firstId && isLinkId(firstId)) newestSeenId = firstId;
    }
    const hitWatermark = await inspectSearchPage(
      inspect,
      searchedPosts,
      pageIndex === 0 ? savedCursor?.newestSeenId : undefined,
    );
    if (hasUnfinishedClassicCandidate()) {
      await clearGoalDiscoverySearchCursor(redis, hadSavedCursor);
      return false;
    }
    const step = resolveNextSearchPageStep({
      pageIndex,
      searchedPosts,
      hitWatermark,
      savedCursor,
      resumedFromSavedCursor,
      after,
      searchDeadlineMs,
    });
    if (step.action === "done") {
      reachedEnd = true;
      break;
    }
    if (step.scanned) lastScannedCursor = step.scanned;
    if (step.action === "truncated") {
      truncatedReason = step.reason;
      break;
    }
    resumedFromSavedCursor = step.resumed;
    after = step.nextAfter;
  }

  // #512: fall back to one bounded newest-posts page when search found no
  // unfinished classic goal so Reddit search indexing lag cannot hide a
  // brand-new goal or AutoGoal successor.
  if (!hasUnfinishedClassicCandidate() && !hasRemovedActiveGoal()) {
    await inspectRecentGoalPosts(pass, subredditName);
    if (hasUnfinishedClassicCandidate()) {
      await clearGoalDiscoverySearchCursor(redis, hadSavedCursor);
      return false;
    }
  }

  return finalizeSearchCursor(redis, {
    subredditName,
    pagesRead,
    searchInspected: diagnostics.searchInspected,
    truncatedReason,
    reachedEnd,
    newestSeenId,
    lastScannedCursor,
    deferredPostIds: getDeferredPostIds(),
    savedCursor,
    hadSavedCursor,
    nowMs,
  });
}

function getGoalCandidateMetadata(
  post: CandidatePost,
  { postData, persistedKind, persistedHeight }: GoalPostData,
): {
  postKind?: string;
  postHeight?: string;
  classification: OnboardingGoalClassification;
  classificationConfidence: GoalClassificationConfidence;
} {
  const inline =
    postData && typeof postData === "object"
      ? (postData as { postKind?: unknown; postHeight?: unknown })
      : undefined;
  const inlineKind =
    typeof inline?.postKind === "string" ? inline.postKind : undefined;
  const inlineHeight = inline?.postHeight ?? post.postHeight;
  const explicitHeight =
    typeof inlineHeight === "string" ? inlineHeight : undefined;
  return classifyGoalCandidate(
    post.id,
    inlineKind,
    persistedKind,
    explicitHeight,
    persistedHeight,
  );
}

function classifyGoalCandidate(
  postId: CandidatePost["id"],
  inlineKind: string | undefined,
  persistedKind: string | null | undefined,
  explicitHeight: string | undefined,
  persistedHeight: string | null | undefined,
) {
  const postKind = inlineKind ?? persistedKind;
  const postHeight = explicitHeight ?? persistedHeight;
  let classification: OnboardingGoalClassification = "ambiguous";
  let classificationConfidence: GoalClassificationConfidence = "ambiguous";
  const kinds = new Set([inlineKind, persistedKind].filter(Boolean));
  const heights = new Set([explicitHeight, persistedHeight].filter(Boolean));
  const hasClassic =
    kinds.has(subscriberGoalPostKind) ||
    heights.has("regular") ||
    heights.has("short");
  const hasTiny = kinds.has(subscribeOnlyPostKind) || heights.has("tiny");
  const hasCta = kinds.has(ctaOnlyPostKind) || heights.has("cta");
  const conflicting = [hasClassic, hasTiny, hasCta].filter(Boolean).length > 1;
  if (!conflicting) {
    if (
      postKind === subscriberGoalPostKind &&
      (postHeight === "regular" || postHeight === "short")
    ) {
      classification = "classic";
    } else if (postKind === subscribeOnlyPostKind && postHeight === "tiny") {
      classification = "tiny";
    } else if (postKind === ctaOnlyPostKind && postHeight === "cta") {
      classification = "cta";
    }
    if (classification !== "ambiguous") {
      classificationConfidence =
        inlineKind !== undefined && explicitHeight !== undefined
          ? "explicit"
          : "migrated_consistent";
    }
  } else {
    logDiagnostic("warn", "subscriber_goal_metadata_conflict_preserved", {
      workflow: "onboarding_highlight_ensurance",
      phase: "classification",
      postId: postId ?? "unknown",
      inlineKind: inlineKind ?? "none",
      persistedKind: persistedKind ?? "none",
      inlineHeight: explicitHeight ?? "none",
      persistedHeight: persistedHeight ?? "none",
    });
  }
  return {
    ...(postKind ? { postKind } : {}),
    ...(postHeight ? { postHeight } : {}),
    classification,
    classificationConfidence,
  };
}

async function evaluateSubscriberGoalCandidate(
  redis: RedisClient,
  post: CandidatePost,
  subreddit: { id: string; name: string },
  appUsername: string,
): Promise<
  { status: "goal"; data: GoalPostData } | { status: "not_goal" | "unknown" }
> {
  if (
    !post.id ||
    post.authorName?.toLowerCase() !== appUsername.toLowerCase() ||
    getPostAvailability(post).status === "terminal"
  ) {
    return { status: "not_goal" };
  }
  if (
    post.subredditId !== subreddit.id &&
    post.subredditName?.toLowerCase() !== subreddit.name.toLowerCase()
  ) {
    return { status: "not_goal" };
  }
  const data = await readGoalPostData(redis, post.id, post);
  if (data.status === "unknown") return { status: "unknown" };
  if (data.hasPersistedGoal || resolvePostKindFromPostData(data.postData)) {
    return { status: "goal", data };
  }
  return { status: "not_goal" };
}

function incrementInspected(
  diagnostics: OnboardingDetectionDiagnostics,
  source: OnboardingExistingSource,
): void {
  if (source === "registered") diagnostics.registeredInspected += 1;
  else if (source === "tracked") diagnostics.trackedInspected += 1;
  else if (source === "queued") diagnostics.queuedInspected += 1;
  else if (source === "persisted") diagnostics.persistedInspected += 1;
}

export function formatDetectionDiagnostics(
  diagnostics: OnboardingDetectionDiagnostics,
): string {
  return `registeredInspected=${diagnostics.registeredInspected} trackedInspected=${diagnostics.trackedInspected} queuedInspected=${diagnostics.queuedInspected} persistedInspected=${diagnostics.persistedInspected} highlightedInspected=${diagnostics.highlightedInspected} searchInspected=${diagnostics.searchInspected} recentInspected=${diagnostics.recentInspected} validated=${diagnostics.validated} stalePruned=${diagnostics.stalePruned} failed=${diagnostics.failed}`;
}

function attachDetectionDiagnostics(
  error: unknown,
  diagnostics: OnboardingDetectionDiagnostics,
): void {
  if (error && typeof error === "object") {
    Object.assign(error, {
      onboardingDetectionDiagnostics: { ...diagnostics },
    });
  }
}

export function getDetectionDiagnosticsFromError(
  error: unknown,
): OnboardingDetectionDiagnostics | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  return (error as { onboardingDetectionDiagnostics?: unknown })
    .onboardingDetectionDiagnostics as OnboardingDetectionDiagnostics;
}

async function pruneStaleCandidate(
  redis: RedisClient,
  postId: LinkId,
): Promise<void> {
  await retireSubscriberGoalPost(
    redis,
    postId,
    "invalid_reconciliation_candidate",
  );
}

function getCreatedAtMs(value: CandidatePost["createdAt"]): number | undefined {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "number") {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}
