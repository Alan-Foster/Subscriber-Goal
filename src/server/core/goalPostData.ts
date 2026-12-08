import type { Post } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import { resolvePostKind } from "../../shared/postKind";
import {
  postGoalSuffix,
  postHeightSuffix,
  postKindSuffix,
  subscriberGoalsKey,
} from "../data/subGoalData";
import type { RedisClient } from "../types";

export type GoalPostDataSource = Partial<Pick<Post, "getPostData">> & {
  postData?: unknown;
  customPostData?: unknown;
};

export type GoalPostData = {
  status: "available";
  postData: unknown;
  persistedKind: string | null | undefined;
  persistedHeight: string | null | undefined;
  hasPersistedGoal: boolean;
};

export async function readGoalPostData(
  redis: RedisClient,
  postId: string,
  post: GoalPostDataSource,
): Promise<GoalPostData | { status: "unknown" }> {
  const [persistedKind, goal, persistedHeight] = await redis
    .hMGet(subscriberGoalsKey, [
      `${postId}${postKindSuffix}`,
      `${postId}${postGoalSuffix}`,
      `${postId}${postHeightSuffix}`,
    ])
    .catch((error: unknown) => {
      logDiagnostic(
        "warn",
        "subscriber_goal_persisted_data_read_failed",
        {
          workflow: "onboarding_highlight_ensurance",
          phase: "read_persisted_post_data",
          postId,
        },
        error,
      );
      throw error;
    });
  const hasPersistedGoal =
    resolvePostKind(persistedKind) !== undefined ||
    (Number.isFinite(Number(goal)) && Number(goal) > 0) ||
    persistedHeight === "tiny" ||
    persistedHeight === "cta";
  const persisted = { persistedKind, persistedHeight, hasPersistedGoal };
  if (!post.getPostData) {
    // Retain the existing discovery fakes until their migration.
    return {
      status: "available",
      postData: post.postData ?? post.customPostData,
      ...persisted,
    };
  }
  if (hasPersistedGoal) {
    return { status: "available", postData: undefined, ...persisted };
  }
  try {
    return {
      status: "available",
      postData: await post.getPostData(),
      ...persisted,
    };
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_goal_post_data_read_failed",
      {
        workflow: "onboarding_highlight_ensurance",
        phase: "get_post_data",
        postId,
      },
      error,
    );
    return { status: "unknown" };
  }
}
