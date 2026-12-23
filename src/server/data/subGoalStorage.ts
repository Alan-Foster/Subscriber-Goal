import { recoverPostView } from "./postViewRecovery";
import type { RedisClient } from "../types";
import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import { execWatchedTransaction } from "../utils/watchedTransaction";
import { updatesKey } from "./updaterData";
import {
  type SubGoalColorTheme,
  isSubGoalColorTheme,
  resolveSubGoalColorTheme,
} from "../../shared/subGoalColorTheme";
import {
  type SubGoalLanguage,
  resolveSubGoalLanguage,
} from "../../shared/subGoalPostI18n";
import {
  type SubGoalPostHeight,
  resolveSubGoalPostHeight,
} from "../../shared/subGoalPostHeight";
import {
  ctaOnlyPostKind,
  resolvePostKind,
  resolvePostKindFromPostData,
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
  type PostKind,
} from "../../shared/postKind";
import {
  createTopPostFallbackAction,
  defaultAfterSubscribeAction,
  resolveAfterSubscribePreset,
  resolveAfterSubscribeAction,
  type AfterSubscribeAction,
  type AfterSubscribePreset,
} from "../../shared/afterSubscribeAction";

export const subscriberGoalsKey = "subscriber_goals";

export const postGoalSuffix = "_goal";

export const postRecentSubscriberSuffix = "_recent_subscriber";

export const postRecentSubscriberOrderSuffix = "_recent_subscriber_order_v1";

export const postCompletedTimeSuffix = "_completed_time";

export const postSubredditDisplayNameSuffix = "_subreddit_display_name";

export const postHeaderTextSuffix = "_header_text";

export const postColorThemeSuffix = "_color_theme";

export const postAutoCreateNextGoalSuffix = "_auto_create_next_goal";

export const postAutomaticSuccessorSuppressionSuffix =
  "_automatic_successor_suppression";

export const postLanguageSuffix = "_language";

export const postHeightSuffix = "_post_height";

export const postKindSuffix = "_post_kind";

export const postAfterSubscribeActionSuffix = "_after_subscribe_action";

export const postAfterSubscribeButtonTextSuffix =
  "_after_subscribe_button_text";

export const postAfterSubscribeUrlSuffix = "_after_subscribe_url";

export const postAfterSubscribeColorThemeSuffix =
  "_after_subscribe_color_theme";

export const postAfterSubscribePresetSuffix = "_after_subscribe_preset";

export const subscriberGoalPostFieldSuffixes = [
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
  postKindSuffix,
  postAfterSubscribeActionSuffix,
  postAfterSubscribeButtonTextSuffix,
  postAfterSubscribeUrlSuffix,
  postAfterSubscribeColorThemeSuffix,
  postAfterSubscribePresetSuffix,
] as const;

export const parsePersistedSubscriberGoal = (
  value: string | null | undefined,
): number => {
  const numericGoal =
    value === null || value === undefined || value.trim() === ""
      ? 0
      : Number(value);
  return Number.isSafeInteger(numericGoal) && numericGoal > 0 ? numericGoal : 0;
};

export type SubGoalData = {
  fromSnapshot?: true;
  postKind: PostKind;
  goal: number;
  recentSubscriber: string | null;
  completedTime: number;
  subredditDisplayName: string | null;
  headerText?: string | null;
  colorTheme: SubGoalColorTheme;
  autoCreateNextGoal: boolean;
  /** Distinguishes an explicit opt-out from posts created before this setting existed. */
  autoCreateNextGoalConfigured: boolean;
  automaticSuccessorSuppression: PersistedAutomaticSuccessorSuppression | null;
  language: SubGoalLanguage;
  postHeight: SubGoalPostHeight;
  afterSubscribeAction: AfterSubscribeAction;
  afterSubscribePreset: AfterSubscribePreset | null;
};

export type AutomaticSuccessorSuppressionReason =
  "auto_goal_reconciliation" | "onboarding_reconciliation";

export type PersistedAutomaticSuccessorSuppression =
  AutomaticSuccessorSuppressionReason | "unknown";

export async function getSubGoalData(
  redis: RedisClient,
  postId: string,
  customPostData?: unknown,
  mode?: "post_view",
): Promise<SubGoalData> {
  const stored = await readStoredSubGoalFields(redis, postId);
  // A join can save a recent subscriber and display name independently of
  // the goal. Preserve both, and never overlay even partial configuration.
  const recovered =
    mode === "post_view" &&
    stored.goal === null &&
    lacksStoredConfiguration(stored)
      ? recoverPostView(customPostData, postId)
      : undefined;
  const parsedGoal = parsePersistedSubscriberGoal(stored.goal);
  // Tiny and CTA posts store "0"; anything else that doesn't parse is corrupt.
  // Detection only: the parsed value (0) is still returned (R-W5-17).
  if (parsedGoal === 0 && stored.goal?.trim() && stored.goal.trim() !== "0") {
    logDiagnosticOnce(`${postId}:goal`, "warn", "stored_state_conflict", {
      workflow: "sub_goal_data",
      phase: "goal_parse",
      postId,
      record: "R-W5-17",
    });
  }
  const resolvedAutomaticSuccessorSuppression =
    stored.automaticSuccessorSuppression === "auto_goal_reconciliation" ||
    stored.automaticSuccessorSuppression === "onboarding_reconciliation"
      ? stored.automaticSuccessorSuppression
      : stored.automaticSuccessorSuppression?.trim()
        ? "unknown"
        : null;
  if (resolvedAutomaticSuccessorSuppression === "unknown") {
    logDiagnostic("warn", "stored_state_conflict", {
      workflow: "sub_goal_data",
      phase: "automatic_successor_suppression_resolution",
      postId,
    });
  }
  const { postKind, resolvedHeight } = resolveStoredPostFormat(
    stored,
    postId,
    parsedGoal,
    customPostData,
  );
  const resolvedColorTheme = resolveSubGoalColorTheme(stored.colorTheme);
  const resolvedLanguage = resolveSubGoalLanguage(stored.language);
  const afterSubscribeAction =
    postKind === subscribeOnlyPostKind &&
    isActionlessLegacyTiny(stored, customPostData)
      ? createTopPostFallbackAction({
          language: resolvedLanguage,
          colorTheme: resolvedColorTheme,
        })
      : resolveStoredAfterSubscribeAction(
          stored,
          postKind,
          parsedGoal,
          resolvedLanguage,
          resolvedColorTheme,
        );
  const completedTime = stored.completedTime
    ? parseInt(stored.completedTime)
    : 0;
  if (stored.completedTime && !Number.isFinite(completedTime)) {
    // Detection only: the parsed value is still returned unchanged.
    logDiagnosticOnce(postId, "warn", "stored_state_conflict", {
      workflow: "sub_goal_data",
      phase: "completed_time_parse",
      postId,
      record: "R-S9-15",
    });
  }
  return {
    postKind,
    goal: parsedGoal,
    recentSubscriber: stored.recentSubscriber ?? null,
    completedTime,
    subredditDisplayName:
      stored.subredditDisplayName && stored.subredditDisplayName.length > 0
        ? stored.subredditDisplayName
        : null,
    headerText:
      stored.headerText && stored.headerText.length > 0
        ? stored.headerText
        : null,
    colorTheme: resolvedColorTheme,
    // Successors are mandatory for classic numeric goals. Legacy false and
    // missing values remain detectable below but can no longer opt out.
    autoCreateNextGoal: parsedGoal > 0,
    autoCreateNextGoalConfigured:
      stored.autoCreateNextGoal === "true" ||
      stored.autoCreateNextGoal === "false",
    automaticSuccessorSuppression: resolvedAutomaticSuccessorSuppression,
    language: resolvedLanguage,
    postHeight: resolvedHeight,
    afterSubscribeAction,
    afterSubscribePreset: resolveAfterSubscribePreset(
      stored.afterSubscribePreset,
      afterSubscribeAction,
    ),
    ...recovered,
  };
}

async function readStoredSubGoalFields(redis: RedisClient, postId: string) {
  const [
    goal,
    recentSubscriber,
    completedTime,
    subredditDisplayName,
    headerText,
    colorTheme,
    autoCreateNextGoal,
    automaticSuccessorSuppression,
    language,
    postHeight,
    storedPostKind,
    afterSubscribeActionType,
    afterSubscribeButtonText,
    afterSubscribeUrl,
    afterSubscribeColorTheme,
    afterSubscribePreset,
  ] = (await redis.hMGet(subscriberGoalsKey, [
    `${postId}${postGoalSuffix}`,
    `${postId}${postRecentSubscriberSuffix}`,
    `${postId}${postCompletedTimeSuffix}`,
    `${postId}${postSubredditDisplayNameSuffix}`,
    `${postId}${postHeaderTextSuffix}`,
    `${postId}${postColorThemeSuffix}`,
    `${postId}${postAutoCreateNextGoalSuffix}`,
    `${postId}${postAutomaticSuccessorSuppressionSuffix}`,
    `${postId}${postLanguageSuffix}`,
    `${postId}${postHeightSuffix}`,
    `${postId}${postKindSuffix}`,
    `${postId}${postAfterSubscribeActionSuffix}`,
    `${postId}${postAfterSubscribeButtonTextSuffix}`,
    `${postId}${postAfterSubscribeUrlSuffix}`,
    `${postId}${postAfterSubscribeColorThemeSuffix}`,
    `${postId}${postAfterSubscribePresetSuffix}`,
  ])) as [
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
  ];
  return {
    goal,
    recentSubscriber,
    completedTime,
    subredditDisplayName,
    headerText,
    colorTheme,
    autoCreateNextGoal,
    automaticSuccessorSuppression,
    language,
    postHeight,
    storedPostKind,
    afterSubscribeActionType,
    afterSubscribeButtonText,
    afterSubscribeUrl,
    afterSubscribeColorTheme,
    afterSubscribePreset,
  };
}

type StoredSubGoalFields = Awaited<ReturnType<typeof readStoredSubGoalFields>>;

function lacksStoredConfiguration(stored: StoredSubGoalFields) {
  return Object.entries(stored).every(
    ([field, value]) =>
      field === "recentSubscriber" ||
      field === "subredditDisplayName" ||
      value === null,
  );
}

function resolveStoredPostFormat(
  { goal, storedPostKind, postHeight }: StoredSubGoalFields,
  postId: string,
  parsedGoal: number,
  customPostData: unknown,
) {
  const postDataKind = resolvePostKindFromPostData(customPostData);
  const persistedKind = resolvePostKind(storedPostKind);
  const rawHeight = resolveSubGoalPostHeight(postHeight);
  const hasPositiveGoal = parsedGoal > 0;
  const hasGoalField = goal !== null && goal !== undefined && goal !== "";
  const conflictingTinyGoal =
    hasPositiveGoal &&
    (postDataKind === subscribeOnlyPostKind ||
      postDataKind === ctaOnlyPostKind ||
      persistedKind === subscribeOnlyPostKind ||
      persistedKind === ctaOnlyPostKind ||
      rawHeight === "tiny" ||
      rawHeight === "cta");
  if (conflictingTinyGoal) {
    logDiagnostic("warn", "stored_state_conflict", {
      workflow: "sub_goal_data",
      phase: "post_kind_resolution",
      postId,
    });
  }
  const postKind: PostKind = hasPositiveGoal
    ? subscriberGoalPostKind
    : postDataKind === ctaOnlyPostKind || persistedKind === ctaOnlyPostKind
      ? ctaOnlyPostKind
      : postDataKind === subscriberGoalPostKind ||
          persistedKind === subscriberGoalPostKind
        ? subscriberGoalPostKind
        : postDataKind === subscribeOnlyPostKind ||
            persistedKind === subscribeOnlyPostKind ||
            (rawHeight === "tiny" && !hasGoalField)
          ? subscribeOnlyPostKind
          : subscriberGoalPostKind;
  const resolvedHeight: SubGoalPostHeight =
    postKind === ctaOnlyPostKind
      ? "cta"
      : postKind === subscribeOnlyPostKind
        ? "tiny"
        : rawHeight === "short"
          ? "short"
          : "regular";
  return { postKind, resolvedHeight };
}

// Before 39be7a0 Tiny posts stored their format but no action fields.
// Require affirmative Redis evidence. A snapshot or partial action is not a legacy default.
function isActionlessLegacyTiny(
  stored: StoredSubGoalFields,
  postData: unknown,
): boolean {
  return (
    stored.postHeight === "tiny" &&
    stored.storedPostKind === subscribeOnlyPostKind &&
    (stored.goal === null || stored.goal === "0") &&
    !(postData && typeof postData === "object" && "goal" in postData) &&
    stored.afterSubscribeActionType === null &&
    stored.afterSubscribeButtonText === null &&
    stored.afterSubscribeUrl === null &&
    stored.afterSubscribeColorTheme === null &&
    stored.afterSubscribePreset === null
  );
}

function resolveStoredAfterSubscribeAction(
  {
    afterSubscribeActionType,
    afterSubscribeButtonText,
    afterSubscribeUrl,
    afterSubscribeColorTheme,
  }: StoredSubGoalFields,
  postKind: PostKind,
  parsedGoal: number,
  resolvedLanguage: SubGoalLanguage,
  resolvedColorTheme: SubGoalColorTheme,
): AfterSubscribeAction {
  const hasActionMetadata =
    typeof afterSubscribeActionType === "string" &&
    afterSubscribeActionType.trim().length > 0;
  const isActionlessLegacySubscriberGoal =
    postKind === subscriberGoalPostKind && parsedGoal > 0 && !hasActionMetadata;
  const hasMalformedRecoverableAction =
    afterSubscribeActionType === "link" ||
    afterSubscribeActionType === "top-post-day" ||
    afterSubscribeActionType === "newest-post";
  const legacyFallbackAction = createTopPostFallbackAction({
    language: resolvedLanguage,
    colorTheme: isSubGoalColorTheme(afterSubscribeColorTheme)
      ? afterSubscribeColorTheme
      : resolvedColorTheme,
  });
  return isActionlessLegacySubscriberGoal
    ? defaultAfterSubscribeAction
    : resolveAfterSubscribeAction({
        type: afterSubscribeActionType,
        buttonText: afterSubscribeButtonText,
        url: afterSubscribeUrl,
        colorTheme: afterSubscribeColorTheme,
        fallbackColorTheme: resolvedColorTheme,
        ...(hasMalformedRecoverableAction
          ? { invalidConfigurationFallback: legacyFallbackAction }
          : {}),
      }).action;
}

export async function setSubGoalData(
  redis: RedisClient,
  postId: string,
  data: Omit<
    SubGoalData,
    | "postKind"
    | "afterSubscribeAction"
    | "afterSubscribePreset"
    | "autoCreateNextGoalConfigured"
    | "automaticSuccessorSuppression"
  > & {
    postKind?: PostKind;
    afterSubscribeAction?: AfterSubscribeAction;
    afterSubscribePreset?: AfterSubscribePreset | null;
    automaticSuccessorSuppression?: PersistedAutomaticSuccessorSuppression | null;
  },
): Promise<void> {
  const afterSubscribeAction =
    data.afterSubscribeAction ?? defaultAfterSubscribeAction;
  await redis.hSet(subscriberGoalsKey, {
    [`${postId}${postKindSuffix}`]: subscriberGoalPostKind,
    [`${postId}${postGoalSuffix}`]: data.goal.toString(),
    [`${postId}${postCompletedTimeSuffix}`]: data.completedTime.toString(),
    [`${postId}${postSubredditDisplayNameSuffix}`]:
      data.subredditDisplayName ?? "",
    [`${postId}${postHeaderTextSuffix}`]: data.headerText ?? "",
    [`${postId}${postColorThemeSuffix}`]: resolveSubGoalColorTheme(
      data.colorTheme,
    ),
    [`${postId}${postAutoCreateNextGoalSuffix}`]:
      data.goal > 0 ? "true" : "false",
    [`${postId}${postAutomaticSuccessorSuppressionSuffix}`]:
      data.automaticSuccessorSuppression ?? "",
    [`${postId}${postLanguageSuffix}`]: resolveSubGoalLanguage(data.language),
    [`${postId}${postHeightSuffix}`]: resolveSubGoalPostHeight(data.postHeight),
    [`${postId}${postAfterSubscribeActionSuffix}`]: afterSubscribeAction.type,
    [`${postId}${postAfterSubscribeButtonTextSuffix}`]:
      afterSubscribeAction.type !== "disabled"
        ? afterSubscribeAction.buttonText
        : "",
    [`${postId}${postAfterSubscribeUrlSuffix}`]:
      afterSubscribeAction.type === "link" ? afterSubscribeAction.url : "",
    [`${postId}${postAfterSubscribeColorThemeSuffix}`]:
      afterSubscribeAction.type !== "disabled"
        ? afterSubscribeAction.colorTheme
        : data.colorTheme,
    [`${postId}${postAfterSubscribePresetSuffix}`]:
      data.afterSubscribePreset ??
      resolveAfterSubscribePreset(undefined, afterSubscribeAction) ??
      "",
  });
  if (data.recentSubscriber) {
    await redis.hSetNX(
      subscriberGoalsKey,
      `${postId}${postRecentSubscriberSuffix}`,
      data.recentSubscriber,
    );
  }
}

export async function setAfterSubscribeActionForPost(
  redis: RedisClient,
  postId: string,
  action: AfterSubscribeAction,
  fallbackColorTheme: SubGoalColorTheme,
  preset?: AfterSubscribePreset | null,
): Promise<void> {
  await redis.hSet(subscriberGoalsKey, {
    [`${postId}${postAfterSubscribeActionSuffix}`]: action.type,
    [`${postId}${postAfterSubscribeButtonTextSuffix}`]:
      action.type !== "disabled" ? action.buttonText : "",
    [`${postId}${postAfterSubscribeUrlSuffix}`]:
      action.type === "link" ? action.url : "",
    [`${postId}${postAfterSubscribeColorThemeSuffix}`]:
      action.type !== "disabled" ? action.colorTheme : fallbackColorTheme,
    [`${postId}${postAfterSubscribePresetSuffix}`]:
      preset ?? resolveAfterSubscribePreset(undefined, action) ?? "",
  });
}

export async function setSubredditDisplayNameForPost(
  redis: RedisClient,
  postId: string,
  subredditDisplayName: string,
  refreshAt?: Date,
): Promise<void> {
  const fields = {
    [`${postId}${postSubredditDisplayNameSuffix}`]: subredditDisplayName,
  };
  if (!refreshAt) {
    await redis.hSet(subscriberGoalsKey, fields);
    return;
  }
  // #357: the name and its refresh are written together. A saved name with
  // no queued refresh would be skipped by the next creation's backfill.
  const tx = await redis.watch();
  await tx.multi();
  await tx.hSet(subscriberGoalsKey, fields);
  await tx.zAdd(updatesKey, {
    member: postId,
    score: refreshAt.getTime(),
  });
  const results: unknown[] = await execWatchedTransaction(tx);
  if (results.length === 0)
    throw new Error("Display name and refresh were not written.");
}

export async function getSubredditDisplayNameForPost(
  redis: RedisClient,
  postId: string,
): Promise<string | undefined> {
  return redis.hGet(
    subscriberGoalsKey,
    `${postId}${postSubredditDisplayNameSuffix}`,
  );
}

export async function clearAutomaticSuccessorSuppression(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  await redis.hDel(subscriberGoalsKey, [
    `${postId}${postAutomaticSuccessorSuppressionSuffix}`,
  ]);
}
