import type { HighlightedPostInfo } from "@devvit/reddit";
import { logDiagnostic } from "../../shared/diagnostics";
import type { LinkId, RedditClient } from "../types";
import { deadlineFrom } from "./timeBudget";
import {
  toErrorMessage,
  type HighlightResult,
  type HighlightFailureCategory,
  resultWithIssues,
  type HighlightableSubreddit,
  type HighlightablePost,
  type HighlightAttemptOptions,
  canContinue,
  budgetError,
  readSnapshot,
  idsOf,
  type RemovedHighlight,
  type HighlightIssue,
  type HighlightAttempt,
  pollForState,
  communityHighlightLimit,
  rollbackReserveMs,
  requireTime,
  fetchHighlightablePost,
} from "./communityHighlightState";
import {
  makeRoomForHighlight,
  reportCapacityChange,
  rollbackConcurrentDisplacement,
  rollbackUnverifiedReplacement,
  restoreRemovedHighlights,
} from "./communityHighlightCapacity";

export {
  communityHighlightLimit,
  type HighlightFailureCategory,
  type HighlightIssue,
  type HighlightResult,
  type HighlightVerificationOptions,
} from "./communityHighlightState";

export const highlightVerificationMaxWaitMs = 8_000;

export const highlightVerificationIntervalMs = 500;

const highlightTotalBudgetMs = 8_000;

const requestCleanupReserveMs = 1_000;

export function isArchivedPostMutationError(error: unknown): boolean {
  const message = toErrorMessage(error);
  return /(?:post|thing).*(?:is|was) archived|archived posts? (?:cannot|can(?:not|'t))|cannot .* archived post/i.test(
    message,
  );
}

export function isCapacityOnlyHighlightFailure(
  result: HighlightResult,
): boolean {
  return (
    result.issues.length > 0 &&
    result.issues.every(({ category }) => category === "capacity")
  );
}

export function createFailedHighlightResult(
  selectedPostId: LinkId,
  category: HighlightFailureCategory,
  message: string,
): HighlightResult {
  return resultWithIssues({
    status: "not_highlighted",
    selectedPostId,
    verifiedHighlighted: false,
    issues: [{ category, message, postId: selectedPostId }],
    capacityOutcome: "not_needed",
    cleanupOutcome: "not_needed",
    removedManagedHighlightIds: [],
    preservedHighlightIds: [],
    rollbackOutcome: "not_needed",
  });
}

export async function getCommunityHighlights(
  subreddit: HighlightableSubreddit,
): Promise<HighlightedPostInfo[]> {
  return subreddit.getHighlightedPosts();
}

export async function highlightAndVerifyPost(
  reddit: RedditClient,
  subreddit: HighlightableSubreddit,
  post: HighlightablePost,
  requested: HighlightAttemptOptions = {},
): Promise<HighlightResult> {
  const options = {
    ...requested,
    maxWaitMs: requested.maxWaitMs ?? highlightVerificationMaxWaitMs,
    intervalMs: requested.intervalMs ?? highlightVerificationIntervalMs,
    budget: {
      deadlineMs: Math.min(
        deadlineFrom(Date.now(), highlightTotalBudgetMs),
        (requested.deadlineMs ?? Infinity) - requestCleanupReserveMs,
      ),
      snapshot: [] as HighlightedPostInfo[],
    },
  };
  if (!canContinue(options))
    return createFailedHighlightResult(post.id, "verification", budgetError);
  const initial = await readSnapshot(subreddit, options);
  const initialIds = idsOf(initial);
  const removableIds = new Set(options.removableManagedPostIds ?? []);
  const removed: RemovedHighlight[] = [];
  const issues: HighlightIssue[] = [];
  const capacityOutcome: HighlightResult["capacityOutcome"] = "not_needed";
  const cleanupOutcome: HighlightResult["cleanupOutcome"] = "not_needed";
  const rollbackOutcome: HighlightResult["rollbackOutcome"] = "not_needed";

  const current = await readSnapshot(subreddit, options);
  if (!canContinue(options))
    return createFailedHighlightResult(post.id, "verification", budgetError);
  const targetPresent = current.some(({ postId }) => postId === post.id);

  if (typeof post.isHighlighted !== "function") {
    issues.push({
      category: "verification",
      postId: post.id,
      message:
        "Reddit did not provide post.isHighlighted(), so no Community Highlight changes were attempted.",
    });
    return resultWithIssues({
      status: targetPresent ? "highlighted" : "not_highlighted",
      selectedPostId: post.id,
      verifiedHighlighted: false,
      issues,
      capacityOutcome,
      cleanupOutcome,
      removedManagedHighlightIds: [],
      preservedHighlightIds: idsOf(current).filter(
        (postId) => postId !== post.id,
      ),
      rollbackOutcome,
    });
  }

  const attempt: HighlightAttempt = {
    reddit,
    subreddit,
    post: post as HighlightAttempt["post"],
    options,
    initialIds,
    removableIds,
    removed,
    issues,
    capacityOutcome,
    cleanupOutcome,
    rollbackOutcome,
  };
  const earlyResult = targetPresent
    ? await verifyExistingHighlight(attempt)
    : await addAndVerifyHighlight(attempt, current);
  if (earlyResult) return earlyResult;
  await cleanObsoleteHighlights(attempt);
  return verifyFinalHighlight(attempt);
}

async function verifyExistingHighlight(
  attempt: HighlightAttempt,
): Promise<HighlightResult | undefined> {
  const {
    subreddit,
    post,
    options,
    issues,
    capacityOutcome,
    cleanupOutcome,
    rollbackOutcome,
  } = attempt;
  const verification = await pollForState(subreddit, post, true, options);
  if (!verification.matches) {
    issues.push({
      category: "verification",
      postId: post.id,
      message: "Reddit did not confirm the existing Community Highlight.",
    });
    return resultWithIssues({
      status: verification.listed ? "highlighted" : "not_highlighted",
      selectedPostId: post.id,
      verifiedHighlighted: false,
      issues,
      capacityOutcome,
      cleanupOutcome,
      removedManagedHighlightIds: [],
      preservedHighlightIds: idsOf(verification.snapshot),
      rollbackOutcome,
    });
  }
}

async function addAndVerifyHighlight(
  attempt: HighlightAttempt,
  current: HighlightedPostInfo[],
): Promise<HighlightResult | undefined> {
  const { subreddit, post, options } = attempt;
  const blocked = await makeRoomForHighlight(attempt, current);
  if (blocked) return blocked;
  // Use the last snapshot before writing as the displacement baseline.
  const preWrite = await readSnapshot(subreddit, options);
  const reserveMs =
    attempt.removed.length > 0 ||
    preWrite.length === communityHighlightLimit - 1
      ? rollbackReserveMs
      : 0;
  if (!canContinue(options, reserveMs))
    return reportUnverifiedWrite(
      attempt,
      {
        matches: false,
        listed: false,
        snapshot: preWrite,
        errorMessage: budgetError,
      },
      undefined,
    );
  if (preWrite.length >= communityHighlightLimit)
    return reportCapacityChange(attempt);
  const writeError = await writeHighlight(attempt);
  // A rejected write gets one immediate observation. Do not wait during
  // rollback either, but still restore the previous pin when it is safe.
  const verificationOptions =
    writeError === undefined ? options : { ...options, maxWaitMs: 0 };
  const verification = await pollForState(
    subreddit,
    post,
    true,
    verificationOptions,
    writeError === undefined ? reserveMs : 0,
  );
  if (writeError !== undefined || !verification.matches)
    return reportUnverifiedWrite(
      { ...attempt, options: verificationOptions },
      verification,
      writeError,
    );
  return rollbackConcurrentDisplacement(
    attempt,
    preWrite,
    verification.snapshot,
  );
}

async function writeHighlight(
  attempt: HighlightAttempt,
): Promise<string | undefined> {
  const { post, issues } = attempt;
  let writeError: string | undefined;
  try {
    await post.highlight();
  } catch (error) {
    writeError = toErrorMessage(error);
    const response = error as { status?: number; statusCode?: number } | null;
    const status = response?.status ?? response?.statusCode;
    const permissionDenied =
      status === 403 ||
      /\b(?:PERMISSION_DENIED|403\s+Forbidden)\b/i.test(writeError);
    issues.push({
      category:
        post.archived && isArchivedPostMutationError(error)
          ? "post_state"
          : permissionDenied
            ? "permission"
            : "write",
      postId: post.id,
      message: writeError,
    });
    logDiagnostic(
      "warn",
      "highlight_operation_failed",
      { workflow: "community_highlights", phase: "write", postId: post.id },
      error,
    );
  }
  return writeError;
}

async function reportUnverifiedWrite(
  attempt: HighlightAttempt,
  verification: Awaited<ReturnType<typeof pollForState>>,
  writeError: string | undefined,
): Promise<HighlightResult> {
  const {
    subreddit,
    post,
    options,
    issues,
    removed,
    cleanupOutcome,
    capacityOutcome,
    rollbackOutcome,
  } = attempt;
  if (!writeError) {
    issues.push({
      category: "verification",
      postId: post.id,
      message:
        verification.errorMessage ??
        "Reddit did not confirm the Community Highlight write.",
    });
  }
  const mustUndoReplacement =
    verification.listed &&
    options.rollbackUnverifiedReplacement &&
    removed.length > 0;
  if (verification.listed && !mustUndoReplacement) {
    return resultWithIssues({
      status: "highlighted",
      selectedPostId: post.id,
      verifiedHighlighted: false,
      issues,
      capacityOutcome,
      cleanupOutcome,
      removedManagedHighlightIds: removed.map(({ info }) => info.postId),
      preservedHighlightIds: idsOf(verification.snapshot).filter(
        (postId) => postId !== post.id,
      ),
      rollbackOutcome,
    });
  }
  const restored = mustUndoReplacement
    ? await rollbackUnverifiedReplacement(subreddit, post, removed, options)
    : await restoreRemovedHighlights(subreddit, removed, options);
  if (restored === "failed") {
    issues.push({
      category: "rollback",
      message:
        "The previously removed Community Highlight could not be safely restored.",
    });
  }
  return resultWithIssues({
    status: "not_highlighted",
    selectedPostId: post.id,
    verifiedHighlighted: false,
    issues,
    capacityOutcome,
    cleanupOutcome,
    removedManagedHighlightIds: removed.map(({ info }) => info.postId),
    preservedHighlightIds: idsOf(options.budget.snapshot).filter(
      (postId) => postId !== post.id,
    ),
    rollbackOutcome: restored,
  });
}

async function cleanObsoleteHighlights(
  attempt: HighlightAttempt,
): Promise<void> {
  const { reddit, subreddit, post, options, removableIds, issues, removed } =
    attempt;
  const cleanupSnapshot = await readSnapshot(subreddit, options);
  const cleanupTargets = cleanupSnapshot.filter(
    ({ postId }) => postId !== post.id && removableIds.has(postId),
  );
  if (cleanupTargets.length > 0) attempt.cleanupOutcome = "completed";
  for (const info of cleanupTargets) {
    try {
      requireTime(options);
      const obsoletePost = await fetchHighlightablePost(reddit, info.postId);
      if (
        typeof obsoletePost.unhighlight !== "function" ||
        typeof obsoletePost.isHighlighted !== "function"
      ) {
        throw new Error(
          `Unable to remove and verify obsolete Community Highlight ${info.postId}.`,
        );
      }
      requireTime(options);
      await obsoletePost.unhighlight();
      if (
        !(await pollForState(subreddit, obsoletePost, false, options)).matches
      ) {
        throw new Error(
          `Reddit did not confirm removal of obsolete Community Highlight ${info.postId}.`,
        );
      }
      removed.push({ info, post: obsoletePost });
    } catch (error) {
      attempt.cleanupOutcome = "failed";
      issues.push({
        category: "cleanup",
        postId: info.postId,
        message: toErrorMessage(error),
      });
      logDiagnostic(
        "warn",
        "highlight_operation_failed",
        {
          workflow: "community_highlights",
          phase: "obsolete_cleanup",
          postId: info.postId,
        },
        error,
      );
    }
  }
}

async function verifyFinalHighlight(
  attempt: HighlightAttempt,
): Promise<HighlightResult> {
  const {
    subreddit,
    post,
    options,
    issues,
    removed,
    capacityOutcome,
    cleanupOutcome,
    rollbackOutcome,
  } = attempt;
  const finalVerification = await pollForState(subreddit, post, true, options);
  const finalSnapshot = finalVerification.snapshot;
  const selectedPosition = finalSnapshot.findIndex(
    ({ postId }) => postId === post.id,
  );
  if (!finalVerification.matches) {
    issues.push({
      category:
        finalVerification.listed || !canContinue(options)
          ? "verification"
          : "concurrency",
      postId: post.id,
      message:
        finalVerification.errorMessage ??
        (finalVerification.listed
          ? "Reddit did not independently confirm the final Community Highlight state."
          : "The selected Subscriber Goal disappeared from Community Highlights during reconciliation."),
    });
  }
  return resultWithIssues({
    status: finalVerification.listed ? "highlighted" : "not_highlighted",
    selectedPostId: post.id,
    verifiedHighlighted: finalVerification.matches,
    ...(selectedPosition >= 0 ? { selectedPosition } : {}),
    issues,
    capacityOutcome,
    cleanupOutcome,
    removedManagedHighlightIds: removed.map(({ info }) => info.postId),
    preservedHighlightIds: idsOf(finalSnapshot).filter(
      (postId) => postId !== post.id,
    ),
    rollbackOutcome,
  });
}
