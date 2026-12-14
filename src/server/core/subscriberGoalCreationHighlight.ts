import { logDiagnostic } from "../../shared/diagnostics";
import {
  createFailedHighlightResult,
  highlightAndVerifyPost,
  highlightVerificationIntervalMs,
  highlightVerificationMaxWaitMs,
  type HighlightResult,
} from "../utils/communityHighlights";
import { toErrorMessage } from "../utils/crosspostLogs";
import { withTimeout } from "../utils/redditUtils";
import { checkAppAccountHealth } from "./appAccountHealth";
import {
  type CreateSubscriberGoalOptions,
  type GoalCreationInput,
  type CreationSubreddit,
  type GoalPost,
  SubscriberGoalCreationInProgressError,
} from "./subscriberGoalCreationModel";

export async function approveAndHighlightGoal(
  { reddit, redis, options }: GoalCreationInput,
  subreddit: CreationSubreddit,
  post: GoalPost,
  existingClassicGoalPostIds: Array<GoalPost["id"]>,
  isCompactActionPost: boolean,
): Promise<HighlightResult> {
  const requestDeadlineMs =
    options.operationId && !options.automaticPermissionCheck
      ? options.requestDeadlineMs
      : undefined;
  const finishBy = (requestDeadlineMs ?? Infinity) - creationResultReserveMs;
  const remaining = () => finishBy - Date.now();
  // Operation-aware callers have saved the submitted ID and can replay setup.
  ensureCreationSetupTime(options, post.id, "approval", remaining());
  try {
    await (requestDeadlineMs === undefined
      ? post.approve()
      : withTimeout(
          post.approve(),
          remaining(),
          "Goal approval exceeded its request budget.",
        ));
  } catch (error) {
    ensureCreationSetupTime(options, post.id, "approval", remaining());
    throw error;
  }
  ensureCreationSetupTime(options, post.id, "highlight", remaining());
  let highlightResult: HighlightResult;
  try {
    const highlightHealth = await checkAppAccountHealth({
      reddit,
      redis,
      subredditName: subreddit.name,
      subredditId: subreddit.id,
      language: options.language,
      notify: false,
    });
    highlightResult =
      highlightHealth.healthy && highlightHealth.status === "healthy"
        ? await highlightAndVerifyPost(reddit, subreddit, post, {
            ...(requestDeadlineMs === undefined
              ? {}
              : { deadlineMs: requestDeadlineMs, boundReads: true }),
            maxWaitMs:
              options.highlightVerification?.maxWaitMs ??
              highlightVerificationMaxWaitMs,
            intervalMs:
              options.highlightVerification?.intervalMs ??
              highlightVerificationIntervalMs,
            ...(!isCompactActionPost
              ? { removableManagedPostIds: existingClassicGoalPostIds }
              : {}),
          })
        : createFailedHighlightResult(
            post.id,
            "permission",
            "Manage Posts permission could not be verified, so no Community Highlight changes were attempted.",
          );
  } catch (error) {
    const errorMessage = toErrorMessage(error);
    logDiagnostic(
      "warn",
      "highlight_operation_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "replacement",
        postId: post.id,
      },
      error,
    );
    highlightResult = createFailedHighlightResult(
      post.id,
      "write",
      errorMessage,
    );
  }
  ensureCreationSetupTime(options, post.id, "highlight", remaining());
  return highlightResult;
}

const creationResultReserveMs = 1_000;

function ensureCreationSetupTime(
  options: CreateSubscriberGoalOptions,
  postId: GoalPost["id"],
  phase: "approval" | "highlight",
  remainingMs: number,
): void {
  if (!options.operationId || remainingMs > 0) return;
  logDiagnostic("info", "goal_creation_setup_deferred", {
    workflow: "create_subscriber_goal",
    phase,
    postId,
    reason: "request_deadline",
  });
  throw new SubscriberGoalCreationInProgressError(options.language);
}
