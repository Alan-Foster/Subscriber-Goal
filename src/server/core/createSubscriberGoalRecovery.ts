import type { RedditClient, RedisClient } from "../types";
import { isCrosspostDispatchResult } from "../data/crosspostDispatchResult";
import { parseStoredJson } from "../utils/runtimeValidation";
import { isLinkId } from "../types";
import {
  confirmPostDeleted,
  isPostAbsenceCandidate,
} from "./postDeletionConfirmation";
import { logDiagnostic } from "../../shared/diagnostics";
import { isSubscriberGoalPostRetired } from "./postRetirement";
import {
  getPostAvailability,
  PostTemporarilyUnavailableError,
} from "../utils/postStatus";
import {
  type CreateSubscriberGoalResult,
  createTerminalCreationResult,
  isSubscriberGoalFlairResult,
} from "./subscriberGoalCreationModel";
import { normalizeStoredHighlightResult } from "./storedHighlightResult";

export type StoredCreationOperation = Record<string, string>;

type CompletedCreationRecovery =
  | { status: "complete"; result: CreateSubscriberGoalResult }
  | { status: "retired"; postId: `t3_${string}`; reason?: string }
  | { status: "missing" }
  | { status: "unknown" };

export async function recoverCompletedCreation(
  reddit: RedditClient,
  redis: RedisClient,
  raw: StoredCreationOperation,
  expectedSubreddit?: {
    id?: string | undefined;
    name?: string | undefined;
  },
): Promise<CompletedCreationRecovery> {
  const postId = raw.postId ?? "";
  try {
    if (!isLinkId(postId)) {
      throw new Error(
        "Completed Subscriber Goal operation has no valid post ID.",
      );
    }
    if (await isSubscriberGoalPostRetired(redis, postId)) {
      return { status: "retired", postId };
    }
    let post: Awaited<ReturnType<typeof reddit.getPostById>>;
    try {
      post = await reddit.getPostById(postId);
    } catch (error) {
      if (!isPostAbsenceCandidate(error, postId)) throw error;
      const confirmation = await confirmPostDeleted(reddit, postId);
      if (!confirmation.confirmed) {
        throw new PostTemporarilyUnavailableError(postId, confirmation.reason);
      }
      return {
        status: "retired",
        postId,
        reason: `creation_retry_removed:${confirmation.category}`,
      };
    }
    if (!post) throw new PostTemporarilyUnavailableError(postId);
    const scope =
      expectedSubreddit ??
      (raw.subredditId && raw.subredditName
        ? { id: raw.subredditId, name: raw.subredditName }
        : undefined);
    if (
      scope &&
      (post.subredditId !== scope.id ||
        normalizeSubredditName(post.subredditName) !==
          normalizeSubredditName(scope.name))
    ) {
      return { status: "missing" };
    }
    const availability = getPostAvailability(post);
    if (availability.status === "terminal") {
      return {
        status: "retired",
        postId,
        reason: `creation_retry_removed:${availability.category}`,
      };
    }
    const crosspostDispatchResult = parseStoredJson(
      raw.crosspostDispatchResult,
      isCrosspostDispatchResult,
      {
        workflow: "create_subscriber_goal",
        phase: "completed_crosspost_result",
        postId,
      },
    );
    if (!crosspostDispatchResult) return { status: "unknown" };
    const storedHighlightResult = raw.highlightResult || raw.stickyResult;
    if (!storedHighlightResult) {
      throw new Error(
        "Completed Subscriber Goal operation has missing result metadata.",
      );
    }
    const parsedHighlightResult: unknown = JSON.parse(storedHighlightResult);
    return {
      status: "complete",
      result: {
        outcome: "created",
        post,
        crosspostDispatchResult,
        highlightResult: normalizeStoredHighlightResult(
          parsedHighlightResult,
          postId,
        ),
        flairResult: parseStoredJson(
          raw.flairResult,
          isSubscriberGoalFlairResult,
          {
            workflow: "create_subscriber_goal",
            phase: "completed_flair_result",
            postId,
          },
        ) ?? { status: "unknown" },
      },
    };
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_recovery_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "completed_operation",
        postId,
      },
      error,
    );
    throw error;
  }
}

export function recoverTerminalCreation(
  raw: StoredCreationOperation,
): CreateSubscriberGoalResult | undefined {
  const postId = raw.postId ?? "";
  if (
    (raw.status !== "superseded" && raw.status !== "retired") ||
    !isLinkId(postId)
  ) {
    return undefined;
  }
  return createTerminalCreationResult(
    raw.status,
    postId,
    isLinkId(raw.supersedingPostId ?? "")
      ? (raw.supersedingPostId as `t3_${string}`)
      : undefined,
  );
}

export async function getStoredTerminalSubscriberGoalCreation(
  redis: RedisClient,
  operationId: string,
): Promise<CreateSubscriberGoalResult | undefined> {
  return recoverTerminalCreation(
    await redis.hGetAll(`subscriber_goal_creation_v1:${operationId}`),
  );
}

export type SubscriberGoalCreationRecovery =
  | { status: "complete"; result: CreateSubscriberGoalResult }
  | {
      status: "superseded" | "retired";
      postId: `t3_${string}`;
      supersedingPostId?: `t3_${string}`;
    }
  | { status: "unknown" }
  | { status: "missing" };

type ManualOperationScope = {
  actorUserId?: string | undefined;
  subredditId?: string | undefined;
  subredditName?: string | undefined;
};

export function operationScopeMatches(
  raw: StoredCreationOperation,
  expected: ManualOperationScope,
): boolean {
  if (!expected.actorUserId) return true;
  return (
    raw.actorUserId === expected.actorUserId &&
    raw.subredditId === expected.subredditId &&
    normalizeSubredditName(raw.subredditName) ===
      normalizeSubredditName(expected.subredditName)
  );
}

const normalizeSubredditName = (value: string | undefined): string =>
  value?.trim().toLowerCase() ?? "";

export async function recoverSubscriberGoalCreation({
  reddit,
  redis,
  operationId,
  actorUserId,
  subredditId,
  subredditName,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  operationId: string;
  actorUserId?: string;
  subredditId?: string;
  subredditName?: string;
}): Promise<SubscriberGoalCreationRecovery> {
  const operationKey = `subscriber_goal_creation_v1:${operationId}`;
  const raw = await redis.hGetAll(operationKey);
  if (
    !operationScopeMatches(raw, { actorUserId, subredditId, subredditName })
  ) {
    return { status: "missing" };
  }
  const terminal = recoverTerminalCreation(raw);
  if (terminal) {
    return {
      status: terminal.outcome as "superseded" | "retired",
      postId: terminal.post.id,
      ...(terminal.supersedingPostId
        ? { supersedingPostId: terminal.supersedingPostId }
        : {}),
    };
  }
  if (raw.status === "complete") {
    const completed = await recoverCompletedCreation(
      reddit,
      redis,
      raw,
      actorUserId ? { id: subredditId, name: subredditName } : undefined,
    );
    return completed.status === "retired"
      ? { status: "retired", postId: completed.postId }
      : completed;
  }
  if (
    raw.status === "submitting" ||
    raw.status === "submission_unknown" ||
    raw.status === "post_submitted"
  ) {
    return { status: "unknown" };
  }
  return { status: "missing" };
}
