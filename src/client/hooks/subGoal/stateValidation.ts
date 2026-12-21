import type {
  CtaOnlyState,
  InitResponse,
  SubscribeOnlyState,
  RefreshResponse,
  SubGoalState,
  SubscribeResponse,
} from "../../../shared/types/api";

import { isAfterSubscribePreset } from "../../../shared/afterSubscribeAction";
import {
  resolvePostKindFromPostData,
  subscriberGoalPostKind,
  ctaOnlyPostKind,
  subscribeOnlyPostKind,
} from "../../../shared/postKind";
import { resolveSubGoalPostHeight } from "../../../shared/subGoalPostHeight";
import {
  isSubGoalColorTheme,
  resolveSubGoalColorTheme,
} from "../../../shared/subGoalColorTheme";
import {
  resolveSubGoalLanguage,
  subGoalLanguages,
} from "../../../shared/subGoalPostI18n";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNullableFiniteNumber = (value: unknown): boolean =>
  value === null || isFiniteNumber(value);

const isNullableString = (value: unknown): boolean =>
  value === null || typeof value === "string";

const isHttpUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.hostname.length > 0
    );
  } catch {
    // diagnostic-allow-silent: URL parsing is an expected validation probe.
    return false;
  }
};

const isAfterSubscribeAction = (value: unknown): boolean => {
  if (!isObject(value) || typeof value.type !== "string") return false;
  if (value.type === "disabled") return true;
  if (
    value.type !== "link" &&
    value.type !== "top-post-day" &&
    value.type !== "newest-post"
  ) {
    return false;
  }
  if (
    typeof value.buttonText !== "string" ||
    value.buttonText.length === 0 ||
    !isSubGoalColorTheme(value.colorTheme)
  ) {
    return false;
  }
  return value.type !== "link" || isHttpUrl(value.url);
};

const isCtaActivity = (value: unknown): boolean =>
  isObject(value) &&
  (value.kind === "posts" || value.kind === "clicks") &&
  isFiniteNumber(value.count) &&
  value.count >= 0 &&
  (value.period === "today" || value.period === "week");

const isCompactSubreddit = (value: unknown): boolean =>
  isObject(value) &&
  typeof value.name === "string" &&
  value.name.length > 0 &&
  isFiniteNumber(value.subscribers) &&
  value.subscribers >= 0 &&
  isObject(value.growth) &&
  isFiniteNumber(value.growth.count) &&
  (value.growth.period === "today" || value.growth.period === "week");

const hasValidSharedState = (value: Record<string, unknown>): boolean =>
  isSubGoalColorTheme(value.colorTheme) &&
  subGoalLanguages.includes(
    value.language as (typeof subGoalLanguages)[number],
  ) &&
  isAfterSubscribeAction(value.afterSubscribeAction) &&
  (value.trackCtaClicks === undefined ||
    typeof value.trackCtaClicks === "boolean");

function isSnapshotHeader(value: unknown): value is string | null {
  // Match the maximum custom header accepted by developerCommands.
  return (
    value === null ||
    (typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= 120)
  );
}

// Only return presentation fields. A snapshot cannot stand in for live state.
export function getGoalPreview(data: unknown, compact: boolean) {
  if (!isObject(data) || !isObject(data.goal)) return;
  const goal = data.goal;
  if (
    goal.v !== 1 ||
    !hasValidSharedState(goal) ||
    (goal.afterSubscribePreset !== null &&
      !isAfterSubscribePreset(goal.afterSubscribePreset))
  )
    return;

  const kind = resolvePostKindFromPostData(data);
  const postHeight = resolveSubGoalPostHeight(goal.postHeight);
  if (postHeight !== goal.postHeight) return;
  const colorTheme = resolveSubGoalColorTheme(goal.colorTheme);
  const language = resolveSubGoalLanguage(goal.language);

  if (postHeight === "tiny" || postHeight === "cta") {
    const cta = postHeight === "cta";
    if (
      !compact ||
      kind !== (cta ? ctaOnlyPostKind : subscribeOnlyPostKind) ||
      goal.target !== null ||
      goal.headerText !== null ||
      (cta &&
        isObject(goal.afterSubscribeAction) &&
        goal.afterSubscribeAction.type === "disabled")
    )
      return;
    return { postHeight, colorTheme, language, target: null, headerText: null };
  }

  if (
    compact ||
    kind !== subscriberGoalPostKind ||
    !isFiniteNumber(goal.target) ||
    !Number.isSafeInteger(goal.target) ||
    goal.target <= 0 ||
    !isSnapshotHeader(goal.headerText)
  )
    return;
  return {
    postHeight,
    colorTheme,
    language,
    target: goal.target,
    headerText: goal.headerText,
  };
}

function hasValidCompactState(value: Record<string, unknown>): boolean {
  return (
    typeof value.promoSubreddit === "string" &&
    value.promoSubreddit.length > 0 &&
    isCompactSubreddit(value.subreddit) &&
    (value.ctaActivity === undefined || isCtaActivity(value.ctaActivity)) &&
    (value.postHeight === "cta" ||
      (typeof value.subscribed === "boolean" &&
        typeof value.authenticated === "boolean"))
  );
}

function isRegularSubreddit(subreddit: unknown, pending = false): boolean {
  return (
    isObject(subreddit) &&
    typeof subreddit.id === "string" &&
    subreddit.id.length > 0 &&
    typeof subreddit.name === "string" &&
    subreddit.name.length > 0 &&
    typeof subreddit.icon === "string" &&
    ((isFiniteNumber(subreddit.subscribers) && subreddit.subscribers >= 0) ||
      (pending &&
        subreddit.subscribers === null &&
        subreddit.subscriberCountReadAtMs === undefined)) &&
    (subreddit.subscriberCountReadAtMs === undefined ||
      (isFiniteNumber(subreddit.subscriberCountReadAtMs) &&
        Number.isSafeInteger(subreddit.subscriberCountReadAtMs) &&
        subreddit.subscriberCountReadAtMs >= 0)) &&
    typeof subreddit.isNsfw === "boolean"
  );
}

function hasRegularGoalFields(value: Record<string, unknown>): boolean {
  return (
    (value.automaticAfterSubscribeAction === undefined ||
      value.automaticAfterSubscribeAction === null ||
      isAfterSubscribeAction(value.automaticAfterSubscribeAction)) &&
    typeof value.subscribed === "boolean" &&
    typeof value.moderatorInstallPromoEligible === "boolean" &&
    typeof value.canViewStatistics === "boolean" &&
    isNullableFiniteNumber(value.goal) &&
    (value.goal === null || (value.goal as number) > 0) &&
    isNullableString(value.recentSubscriber) &&
    isNullableFiniteNumber(value.completedTime) &&
    (value.completedTime === null || (value.completedTime as number) >= 0) &&
    isNullableString(value.headerText)
  );
}

function isRegularUser(user: unknown): boolean {
  return (
    user === null ||
    (isObject(user) &&
      typeof user.id === "string" &&
      user.id.length > 0 &&
      typeof user.username === "string" &&
      user.username.length > 0)
  );
}

function hasRegularAppSettings(appSettings: unknown): boolean {
  return (
    isObject(appSettings) &&
    typeof appSettings.promoSubreddit === "string" &&
    appSettings.promoSubreddit.length > 0
  );
}

export const isSubGoalState = (value: unknown): value is SubGoalState => {
  if (!isObject(value) || !hasValidSharedState(value)) return false;
  if (value.postHeight === "tiny" || value.postHeight === "cta") {
    return hasValidCompactState(value);
  }
  return (
    (value.postHeight === "short" || value.postHeight === "regular") &&
    value.detailsPending === undefined &&
    isRegularSubreddit(value.subreddit) &&
    hasRegularGoalFields(value) &&
    isRegularUser(value.user) &&
    (value.authenticated === undefined ||
      typeof value.authenticated === "boolean") &&
    hasRegularAppSettings(value.appSettings)
  );
};

export const isRefreshResponse = (value: unknown): value is RefreshResponse =>
  isObject(value) &&
  value.type === "refresh" &&
  typeof value.postId === "string" &&
  value.postId.length > 0 &&
  isSubGoalState(value.state) &&
  (value.subscriptionAttemptConfirmed === undefined ||
    typeof value.subscriptionAttemptConfirmed === "boolean");

// Only compact init can omit growth. Complete refresh and subscribe
// responses still require every field of the normal compact contract.
function isDeferredMetrics(value: Record<string, unknown>) {
  const sub = value.subreddit;
  if (
    !isObject(sub) ||
    typeof sub.name !== "string" ||
    !sub.name ||
    sub.growth !== null
  )
    return false;
  if (sub.display === "wide")
    return (
      (sub.subscribers === null ||
        (isFiniteNumber(sub.subscribers) && sub.subscribers > 0)) &&
      (value.ctaActivity === undefined || isCtaActivity(value.ctaActivity))
    );
  return (
    (value.postHeight === "tiny"
      ? sub.display === "button-only"
      : sub.display === undefined) &&
    sub.subscribers === null &&
    value.ctaActivity === undefined
  );
}

function isCompactInit(
  value: unknown,
): value is CtaOnlyState | SubscribeOnlyState {
  return (
    isObject(value) &&
    (value.postHeight === "cta" ||
      (value.postHeight === "tiny" &&
        typeof value.subscribed === "boolean" &&
        typeof value.authenticated === "boolean")) &&
    hasValidSharedState(value) &&
    typeof value.promoSubreddit === "string" &&
    value.promoSubreddit.length > 0 &&
    isDeferredMetrics(value)
  );
}

function isPendingGoal(value: unknown): value is SubGoalState {
  return (
    isObject(value) &&
    value.detailsPending === true &&
    (value.postHeight === "regular" || value.postHeight === "short") &&
    value.completedTime === null &&
    typeof value.authenticated === "boolean" &&
    hasValidSharedState(value) &&
    isRegularSubreddit(value.subreddit, true) &&
    hasRegularGoalFields(value) &&
    isRegularUser(value.user) &&
    hasRegularAppSettings(value.appSettings) &&
    (value.user !== null ||
      (!value.canViewStatistics && !value.moderatorInstallPromoEligible))
  );
}
export const isInitResponse = (value: unknown): value is InitResponse =>
  isObject(value) &&
  value.type === "init" &&
  typeof value.postId === "string" &&
  value.postId.length > 0 &&
  (isSubGoalState(value.state) ||
    isCompactInit(value.state) ||
    isPendingGoal(value.state));

export const isSubscribeResponse = (
  value: unknown,
): value is SubscribeResponse =>
  isObject(value) &&
  value.type === "subscribe" &&
  typeof value.postId === "string" &&
  value.postId.length > 0 &&
  isSubGoalState(value.state) &&
  (value.journeyTelemetryHandled === undefined ||
    typeof value.journeyTelemetryHandled === "boolean");
