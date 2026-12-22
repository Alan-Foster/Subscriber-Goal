import { isAfterSubscribePreset } from "./afterSubscribeAction";
import {
  resolvePostKindFromPostData,
  subscriberGoalPostKind,
  ctaOnlyPostKind,
  subscribeOnlyPostKind,
} from "./postKind";
import { resolveSubGoalPostHeight } from "./subGoalPostHeight";
import {
  isSubGoalColorTheme,
  resolveSubGoalColorTheme,
} from "./subGoalColorTheme";
import { resolveSubGoalLanguage, subGoalLanguages } from "./subGoalPostI18n";

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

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

export const isAfterSubscribeAction = (value: unknown): boolean => {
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

export const hasValidSharedState = (value: Record<string, unknown>): boolean =>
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
