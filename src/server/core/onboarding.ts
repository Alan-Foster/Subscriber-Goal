import { logDiagnostic } from "../../shared/diagnostics";
import type { ServerAppSettings } from "../settings";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";
import type { RedditClient, RedisClient } from "../types";
import { processDueOnboardingSubscriberGoal } from "./onboardingSubscriberGoal";
import { processDueOnboardingReminder } from "./onboardingWarning";

export async function processDueOnboarding({
  reddit,
  redis,
  appSettings,
  permissionWorkAllowed,
  fail = ignoreCronFailure,
  nowMs = Date.now(),
  canStart = () => true,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  permissionWorkAllowed: boolean;
  fail?: CronFailureReporter;
  nowMs?: number;
  canStart?: () => boolean;
}): Promise<void> {
  if (!canStart()) return;
  try {
    await processDueOnboardingReminder({ reddit, redis, nowMs, canStart });
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "onboarding_reminder" },
      error,
    );
    fail("onboarding_reminder:execution");
  }
  if (!permissionWorkAllowed || !canStart()) return;
  try {
    const goal = await processDueOnboardingSubscriberGoal({
      reddit,
      redis,
      appSettings,
      nowMs,
      canStart,
    });
    if (goal.stateFailureReason)
      fail(`onboarding_subscriber_goal:${goal.stateFailureReason}`);
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_task_failed",
      { workflow: "onboarding_subscriber_goal" },
      error,
    );
    fail("onboarding_subscriber_goal:execution");
  }
}
