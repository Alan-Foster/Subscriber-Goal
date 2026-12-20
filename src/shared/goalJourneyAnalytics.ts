import type { AfterSubscribeActionType } from "./afterSubscribeAction";
import type { SubGoalPostHeight } from "./subGoalPostHeight";

export const journeyIdHeader = "x-devvit-journey-id";

export type GoalJourneyEntryState =
  "unsubscribed" | "subscribed" | "completed" | "cta";

export type GoalJourneyContext = {
  goalSize: SubGoalPostHeight;
  entryState: GoalJourneyEntryState;
  hasFollowupCta: boolean;
};

export type GoalJourneyActionType =
  Exclude<AfterSubscribeActionType, "disabled"> | "promo" | "install_promo";

export type GoalJourneyFailureResult =
  | "login_required"
  | "api_error"
  | "missing_result"
  | "target_unavailable"
  | "target_error";

/** How a follow-up button opened. The fallback sends the viewer to create a post. */
export type GoalJourneyOpenResult = "success" | "fallback_create_post";

type GoalJourneyResult = GoalJourneyOpenResult | GoalJourneyFailureResult;

type GoalJourneyDetails = {
  goal_size: SubGoalPostHeight;
  entry_state: GoalJourneyEntryState;
  has_followup_cta: boolean;
  action_type?: GoalJourneyActionType;
  result?: GoalJourneyResult;
};

export function createGoalJourneyDetails(
  context: GoalJourneyContext,
  options: {
    actionType?: GoalJourneyActionType;
    result?: GoalJourneyResult;
  } = {},
): string {
  const details: GoalJourneyDetails = {
    goal_size: context.goalSize,
    entry_state: context.entryState,
    has_followup_cta: context.hasFollowupCta,
    ...(options.actionType ? { action_type: options.actionType } : {}),
    ...(options.result ? { result: options.result } : {}),
  };
  return JSON.stringify(details);
}
