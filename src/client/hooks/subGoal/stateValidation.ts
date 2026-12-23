import type {
  CtaOnlyState,
  InitResponse,
  SubscribeOnlyState,
  RefreshResponse,
  SubGoalState,
  SubscribeResponse,
} from "../../../shared/types/api";

import {
  isAfterSubscribeAction,
  hasValidSharedState,
} from "../../../shared/goalPreview";
export { getGoalPreview } from "../../../shared/goalPreview";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNullableFiniteNumber = (value: unknown): boolean =>
  value === null || isFiniteNumber(value);

const isNullableString = (value: unknown): boolean =>
  value === null || typeof value === "string";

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
