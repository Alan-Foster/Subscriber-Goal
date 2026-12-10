import { logDiagnostic } from "../../shared/diagnostics";
import type { OnboardingHighlightEnsuranceResult } from "./goalDiscovery";

export async function deferOnUnknownGoalIdentity(
  { status, unknownPostIds }: OnboardingHighlightEnsuranceResult,
  operationId: string,
  defer: (reason: "goal_identity_unknown") => Promise<boolean>,
  workflow:
    | "onboarding_subscriber_goal"
    | "onboarding_reminder" = "onboarding_subscriber_goal",
): Promise<boolean | undefined> {
  if (status !== "missing" || !unknownPostIds?.length) return undefined;

  const reason = "goal_identity_unknown";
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
      postIds: unknownPostIds.join(","),
      unknownCount: unknownPostIds.length,
    },
  );
  return defer(reason);
}
