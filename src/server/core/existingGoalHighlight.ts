import { logDiagnostic } from "../../shared/diagnostics";
import type { LinkId, RedditClient, RedisClient } from "../types";
import {
  clearHighlightFailureIncident,
  getPostUrl,
  notifyHighlightFailureIncident,
  type HighlightNotificationOutcome,
} from "../utils/highlightFailureNotifications";
import {
  createFailedHighlightResult,
  isCapacityOnlyHighlightFailure,
  highlightAndVerifyPost,
  type HighlightResult,
  type HighlightVerificationOptions,
} from "../utils/communityHighlights";
import { checkAppAccountHealth } from "./appAccountHealth";
import { scheduleHighlightRepair } from "../data/highlightRepair";
import {
  clearPostOperationalState,
  getPostOperationalState,
  savePostOperationalState,
} from "../data/postOperationalState";
import { type OnboardingGoalCandidate } from "./goalDiscovery";

export async function highlightExistingGoal({
  reddit,
  redis,
  selected,
  notifyOnFailure,
  scheduleRepairOnDegraded,
  highlightVerification,
  removableManagedPostIds,
  nowMs = Date.now(),
  highlightWrite,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  selected: OnboardingGoalCandidate;
  notifyOnFailure: boolean;
  scheduleRepairOnDegraded: boolean;
  highlightVerification?: Partial<HighlightVerificationOptions>;
  removableManagedPostIds?: LinkId[];
  nowMs?: number;
  /** Set to true when this goal's own highlight() is called. Not stored. */
  highlightWrite?: { attempted: boolean };
}): Promise<{
  highlightResult: HighlightResult;
  notificationOutcome: HighlightNotificationOutcome;
}> {
  const subreddit = await reddit.getCurrentSubreddit();
  const operationalState = await getPostOperationalState(
    redis,
    selected.postId,
  );
  if (selected.post.archived && operationalState?.highlightBlocked) {
    const highlightResult = createFailedHighlightResult(
      selected.postId,
      "post_state",
      "The archived Subscriber Goal cannot be highlighted until Reddit reports that it is eligible again.",
    );
    return { highlightResult, notificationOutcome: "not_requested" };
  }
  if (!selected.post.archived && operationalState?.highlightBlocked) {
    await clearPostOperationalState(redis, selected.postId);
  }
  const health = await checkAppAccountHealth({
    reddit,
    redis,
    subredditName: subreddit.name,
    subredditId: subreddit.id,
    language: subreddit.language,
    notify: false,
    nowMs,
  });
  const highlightResult =
    !health.healthy || health.status !== "healthy"
      ? createFailedHighlightResult(
          selected.postId,
          "permission",
          "Manage Posts permission could not be verified, so no Community Highlight changes were attempted.",
        )
      : typeof selected.post.highlight !== "function"
        ? createFailedHighlightResult(
            selected.postId,
            "write",
            "Unable to highlight the existing goal because post.highlight is unavailable.",
          )
        : await highlightAndVerifyPost(
            reddit,
            subreddit,
            {
              id: selected.postId,
              ...(selected.post.archived === undefined
                ? {}
                : { archived: selected.post.archived }),
              ...(selected.post.locked === undefined
                ? {}
                : { locked: selected.post.locked }),
              highlight: (options) => {
                if (highlightWrite) highlightWrite.attempted = true;
                return selected.post.highlight!(options);
              },
              ...(selected.post.unhighlight
                ? { unhighlight: () => selected.post.unhighlight!() }
                : {}),
              ...(selected.post.isHighlighted
                ? { isHighlighted: () => selected.post.isHighlighted!() }
                : {}),
            },
            {
              ...highlightVerification,
              ...(removableManagedPostIds ? { removableManagedPostIds } : {}),
              rollbackUnverifiedReplacement: true,
            },
          );
  if (
    selected.post.archived &&
    highlightResult.issues.some(({ category }) => category === "post_state")
  ) {
    await savePostOperationalState(redis, {
      postId: selected.postId,
      archived: true,
      locked: selected.post.locked === true,
      highlightBlocked: true,
      updatedAt: nowMs,
    });
  }
  if (highlightResult.issues.length === 0) {
    await clearHighlightFailureIncident(redis, selected.postId);
    return { highlightResult, notificationOutcome: "not_requested" };
  }

  if (isCapacityOnlyHighlightFailure(highlightResult)) {
    return { highlightResult, notificationOutcome: "not_requested" };
  }

  if (scheduleRepairOnDegraded) {
    await scheduleHighlightRepair(redis, {
      delayMs: 5 * 60 * 1000,
      force: true,
      reason: "highlight_reconciliation_degraded",
      nowMs,
    });
  }

  const notificationOutcome = notifyOnFailure
    ? await notifyExistingHighlightFailure({
        reddit,
        redis,
        selected,
        highlightResult,
        nowMs,
      })
    : "not_requested";
  // The degraded highlight remains eligible for repair while the notice is busy.
  return { highlightResult, notificationOutcome };
}

async function notifyExistingHighlightFailure({
  reddit,
  redis,
  selected,
  highlightResult,
  nowMs,
  additionalPostUrls,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  selected: OnboardingGoalCandidate;
  highlightResult: HighlightResult;
  nowMs: number;
  additionalPostUrls?: readonly string[];
}): Promise<HighlightNotificationOutcome> {
  try {
    const subreddit = await reddit.getCurrentSubreddit();
    return await notifyHighlightFailureIncident({
      reddit,
      redis,
      postId: selected.postId,
      result: highlightResult,
      subredditId: subreddit.id,
      subredditName: subreddit.name,
      postTitle: selected.post.title ?? "Subscriber Goal",
      postUrl:
        getPostUrl(selected.post) ??
        "https://www.reddit.com/comments/" + selected.postId.slice(3),
      additionalPostUrls,
      errorMessage: highlightResult.errorMessage,
      postOrigin: "existing",
      language: subreddit.language,
      nowMs,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "onboarding_existing_goal_notification_failed",
      {
        workflow: "onboarding_highlight_ensurance",
        phase: "highlight_notification",
        postId: selected.postId,
      },
      error,
    );
    return "failed";
  }
}
