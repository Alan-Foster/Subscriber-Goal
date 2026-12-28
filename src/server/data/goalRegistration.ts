import { getUnretiredGoalSuccessor } from "./postRetirementState";
import type { RedditClient, RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import type { ServerAppSettings } from "../settings";
import {
  type SubGoalColorTheme,
  defaultSubGoalColorTheme,
  resolveSubGoalColorTheme,
} from "../../shared/subGoalColorTheme";
import {
  type SubGoalLanguage,
  defaultSubGoalLanguage,
  resolveSubGoalLanguage,
} from "../../shared/subGoalPostI18n";
import {
  type SubGoalPostHeight,
  resolveSubGoalPostHeight,
} from "../../shared/subGoalPostHeight";
import {
  ctaOnlyPostKind,
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
} from "../../shared/postKind";
import { dispatchNewPost } from "./crosspostData";
import { ensureUpdateQueued, trackPost } from "./updaterData";
import { logCrosspostEvent, toErrorMessage } from "../utils/crosspostLogs";
import { getCurrentSubredditNsfw } from "../utils/subredditSafety";
import {
  defaultAfterSubscribeAction,
  resolveAfterSubscribePreset,
  type AfterSubscribeAction,
  type AfterSubscribePreset,
} from "../../shared/afterSubscribeAction";
import { registerSubscriberGoalPost } from "./subscriberGoalPostRegistry";
import {
  postKindSuffix,
  postGoalSuffix,
  postRecentSubscriberSuffix,
  postRecentSubscriberOrderSuffix,
  postCompletedTimeSuffix,
  postSubredditDisplayNameSuffix,
  postHeaderTextSuffix,
  postColorThemeSuffix,
  postAutoCreateNextGoalSuffix,
  postAutomaticSuccessorSuppressionSuffix,
  postLanguageSuffix,
  postHeightSuffix,
  subscriberGoalsKey,
  postAfterSubscribeActionSuffix,
  postAfterSubscribeButtonTextSuffix,
  postAfterSubscribeUrlSuffix,
  postAfterSubscribeColorThemeSuffix,
  postAfterSubscribePresetSuffix,
} from "./subGoalStorage";

type RedditPost = Awaited<ReturnType<RedditClient["submitCustomPost"]>>;

export type CrosspostDispatchResult = {
  status: "success" | "skipped" | "failed";
  errorMessage?: string;
};

export async function registerNewSubGoalPost(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  post: RedditPost,
  goal: number,
  crosspost: boolean,
  subredditDisplayName: string,
  colorTheme: SubGoalColorTheme = defaultSubGoalColorTheme,
  autoCreateNextGoal: boolean | { refreshAuto: string | undefined } = true,
  language: SubGoalLanguage = defaultSubGoalLanguage,
  headerText?: string,
  postHeight: Exclude<SubGoalPostHeight, "tiny" | "cta"> = "regular",
  afterSubscribeAction: AfterSubscribeAction = defaultAfterSubscribeAction,
  afterSubscribePreset?: AfterSubscribePreset,
): Promise<CrosspostDispatchResult> {
  if (await isRetiredRegistration(redis, post.id)) {
    return { status: "skipped" };
  }
  const resolvedPreset =
    afterSubscribePreset ??
    resolveAfterSubscribePreset(undefined, afterSubscribeAction);
  await initializePostFields(redis, post.id, {
    [`${post.id}${postKindSuffix}`]: subscriberGoalPostKind,
    [`${post.id}${postGoalSuffix}`]: goal.toString(),
    [`${post.id}${postRecentSubscriberSuffix}`]: "",
    [`${post.id}${postRecentSubscriberOrderSuffix}`]: "",
    [`${post.id}${postCompletedTimeSuffix}`]: "0",
    [`${post.id}${postSubredditDisplayNameSuffix}`]: subredditDisplayName,
    [`${post.id}${postHeaderTextSuffix}`]: headerText ?? "",
    [`${post.id}${postColorThemeSuffix}`]: resolveSubGoalColorTheme(colorTheme),
    [`${post.id}${postAutoCreateNextGoalSuffix}`]:
      typeof autoCreateNextGoal === "boolean"
        ? "true"
        : (autoCreateNextGoal.refreshAuto ?? "true"),
    [`${post.id}${postAutomaticSuccessorSuppressionSuffix}`]: "",
    [`${post.id}${postLanguageSuffix}`]: resolveSubGoalLanguage(language),
    [`${post.id}${postHeightSuffix}`]: resolveSubGoalPostHeight(postHeight),
    ...serializeInitialAfterSubscribeAction(
      post.id,
      afterSubscribeAction,
      colorTheme,
      resolvedPreset,
    ),
  });
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  const [completedTime, successor, retired] = await Promise.all([
    redis.hGet(subscriberGoalsKey, `${post.id}${postCompletedTimeSuffix}`),
    getUnretiredGoalSuccessor(redis, post.id),
    redis.get(`retired_subscriber_goal_v1:${post.id}`),
  ]);
  if (!(Number(completedTime) > 0) && !successor && !retired) {
    await trackPost(redis, post.id, post.createdAt);
    await ensureUpdateQueued(redis, post.id, post.createdAt);
  }
  if (!crosspost) {
    logCrosspostEvent({
      event: "crosspost_attempt_skipped",
      sourcePostId: post.id,
      targetSubreddit: appSettings.promoSubreddit,
      reason: "crosspost_disabled",
    });
    return { status: "skipped" };
  }

  const sourceSubreddit = await reddit.getCurrentSubreddit();
  const sourceSubredditNsfw = getCurrentSubredditNsfw(sourceSubreddit);
  if (sourceSubredditNsfw !== false) {
    logCrosspostEvent({
      event: "crosspost_attempt_skipped",
      sourcePostId: post.id,
      targetSubreddit: appSettings.promoSubreddit,
      reason:
        sourceSubredditNsfw === true
          ? "source_subreddit_nsfw"
          : "source_subreddit_safety_unknown",
    });
    return { status: "skipped" };
  }

  if (
    appSettings.promoSubreddit.toLowerCase() ===
    post.subredditName.toLowerCase()
  ) {
    logCrosspostEvent({
      event: "crosspost_attempt_skipped",
      sourcePostId: post.id,
      targetSubreddit: appSettings.promoSubreddit,
      reason: "source_is_promo_subreddit",
    });
    return { status: "skipped" };
  }

  try {
    await dispatchNewPost(reddit, appSettings, post.id, goal);
    return { status: "success" };
  } catch (error) {
    const errorMessage = toErrorMessage(error);
    logCrosspostEvent(
      {
        event: "crosspost_attempt_failed",
        sourcePostId: post.id,
        targetSubreddit: appSettings.promoSubreddit,
        reason: "dispatch_new_post_failed",
        errorMessage,
      },
      "error",
    );
    return {
      status: "failed",
      errorMessage,
    };
  }
}

export async function registerNewSubscribeOnlyPost(
  redis: RedisClient,
  appSettings: ServerAppSettings,
  post: RedditPost,
  subredditDisplayName: string,
  colorTheme: SubGoalColorTheme = defaultSubGoalColorTheme,
  language: SubGoalLanguage = defaultSubGoalLanguage,
  afterSubscribeAction: AfterSubscribeAction = defaultAfterSubscribeAction,
  afterSubscribePreset?: AfterSubscribePreset,
): Promise<CrosspostDispatchResult> {
  if (await isRetiredRegistration(redis, post.id)) {
    return { status: "skipped" };
  }
  await initializePostFields(redis, post.id, {
    [`${post.id}${postKindSuffix}`]: subscribeOnlyPostKind,
    [`${post.id}${postSubredditDisplayNameSuffix}`]: subredditDisplayName,
    [`${post.id}${postColorThemeSuffix}`]: resolveSubGoalColorTheme(colorTheme),
    [`${post.id}${postLanguageSuffix}`]: resolveSubGoalLanguage(language),
    [`${post.id}${postHeightSuffix}`]: "tiny",
    ...serializeInitialAfterSubscribeAction(
      post.id,
      afterSubscribeAction,
      colorTheme,
      afterSubscribePreset ??
        resolveAfterSubscribePreset(undefined, afterSubscribeAction),
    ),
  });
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  logCrosspostEvent({
    event: "crosspost_attempt_skipped",
    sourcePostId: post.id,
    targetSubreddit: appSettings.promoSubreddit,
    reason: "tiny_post_height",
  });
  return { status: "skipped" };
}

export async function registerNewCtaOnlyPost(
  redis: RedisClient,
  appSettings: ServerAppSettings,
  post: RedditPost,
  subredditDisplayName: string,
  colorTheme: SubGoalColorTheme,
  language: SubGoalLanguage,
  action: Exclude<AfterSubscribeAction, { type: "disabled" }>,
  afterSubscribePreset?: AfterSubscribePreset,
): Promise<CrosspostDispatchResult> {
  if (await isRetiredRegistration(redis, post.id)) {
    return { status: "skipped" };
  }
  await initializePostFields(redis, post.id, {
    [`${post.id}${postKindSuffix}`]: ctaOnlyPostKind,
    [`${post.id}${postSubredditDisplayNameSuffix}`]: subredditDisplayName,
    [`${post.id}${postColorThemeSuffix}`]: resolveSubGoalColorTheme(colorTheme),
    [`${post.id}${postLanguageSuffix}`]: resolveSubGoalLanguage(language),
    [`${post.id}${postHeightSuffix}`]: "cta",
    ...serializeInitialAfterSubscribeAction(
      post.id,
      action,
      colorTheme,
      afterSubscribePreset ?? resolveAfterSubscribePreset(undefined, action),
    ),
  });
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  logCrosspostEvent({
    event: "crosspost_attempt_skipped",
    sourcePostId: post.id,
    targetSubreddit: appSettings.promoSubreddit,
    reason: "cta_only_post",
  });
  return { status: "skipped" };
}

async function isRetiredRegistration(
  redis: RedisClient,
  postId: string,
): Promise<boolean> {
  return (
    (await redis.get(`retired_subscriber_goal_v1:${postId}`)) !== undefined
  );
}

async function initializePostFields(
  redis: RedisClient,
  postId: string,
  fields: Record<string, string>,
): Promise<void> {
  for (const [field, value] of Object.entries(fields)) {
    const client = redis as RedisClient & {
      hSetNX?: (key: string, field: string, value: string) => Promise<number>;
    };
    if (typeof client.hSetNX === "function") {
      await client.hSetNX(subscriberGoalsKey, field, value);
    } else if ((await redis.hGet(subscriberGoalsKey, field)) === undefined) {
      // Compatibility for older test and development clients. The production
      // client always takes the atomic HSETNX branch above.
      await redis.hSet(subscriberGoalsKey, { [field]: value });
    }
  }
  logDiagnostic("info", "subscriber_goal_initialization_reconciled", {
    workflow: "sub_goal_registration",
    phase: "initialize_missing_fields",
    postId,
  });
}

function serializeInitialAfterSubscribeAction(
  postId: string,
  action: AfterSubscribeAction,
  fallbackColorTheme: SubGoalColorTheme,
  preset: AfterSubscribePreset | null | undefined,
): Record<string, string> {
  return {
    [`${postId}${postAfterSubscribeActionSuffix}`]: action.type,
    [`${postId}${postAfterSubscribeButtonTextSuffix}`]:
      action.type !== "disabled" ? action.buttonText : "",
    [`${postId}${postAfterSubscribeUrlSuffix}`]:
      action.type === "link" ? action.url : "",
    [`${postId}${postAfterSubscribeColorThemeSuffix}`]:
      action.type !== "disabled" ? action.colorTheme : fallbackColorTheme,
    [`${postId}${postAfterSubscribePresetSuffix}`]: preset ?? "",
  };
}
