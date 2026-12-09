import { logDiagnostic } from "../../shared/diagnostics";
import type { OnboardingHighlightEnsuranceResult } from "./goalDiscovery";

export async function deferOnUnknownGoalIdentity(
  { status, unknownPostIds }: OnboardingHighlightEnsuranceResult,
  operationId: string,
  defer: (reason: "goal_identity_unknown") => Promise<boolean>,
): Promise<boolean | undefined> {
  if (status !== "missing" || !unknownPostIds?.length) return undefined;

  const reason = "goal_identity_unknown";
  logDiagnostic("info", "onboarding_goal_creation_suppressed", {
    workflow: "onboarding_subscriber_goal",
    phase: "goal_discovery",
    operationId,
    reason,
    postIds: unknownPostIds.join(","),
    unknownCount: unknownPostIds.length,
  });
  return defer(reason);
}
