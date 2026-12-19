import { logDiagnostic } from "../../shared/diagnostics";
import type { OnboardingHighlightEnsuranceResult } from "./goalDiscovery";

export async function deferOnUnknownGoalIdentity(
  {
    status,
    unknownPostIds,
    discoveryIncomplete,
  }: OnboardingHighlightEnsuranceResult,
  operationId: string,
  defer: (
    reason: "goal_identity_unknown" | "goal_discovery_incomplete",
  ) => Promise<boolean>,
  workflow:
    | "onboarding_subscriber_goal"
    | "onboarding_reminder" = "onboarding_subscriber_goal",
): Promise<boolean | undefined> {
  const hasUnknownPostIds = Boolean(unknownPostIds?.length);
  if (status !== "missing" || (!hasUnknownPostIds && !discoveryIncomplete)) {
    return undefined;
  }

  const reason = hasUnknownPostIds
    ? "goal_identity_unknown"
    : "goal_discovery_incomplete";
  logDiagnostic(
    "info",
    workflow === "onboarding_reminder"
      ? "onboarding_warning_suppressed"
      : "onboarding_goal_creation_suppressed",
    {
      workflow,
      phase: "goal_discovery",
      operationId,
      reason,
      postIds: unknownPostIds?.join(",") ?? "",
      unknownCount: unknownPostIds?.length ?? 0,
    },
  );
  return defer(reason);
}
