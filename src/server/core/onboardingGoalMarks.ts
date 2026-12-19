import type { OnboardingIneligibilityReason } from "./onboardingEligibility";
import type { RedisClient } from "../types";
import type { CompletedGoalReconciliationOutcome } from "./completedGoalReconciliation";
import { onboardingMinimumSubscriberCount } from "./onboardingConfig";
import type { OnboardingExistingSource } from "./goalDiscovery";
import { mutateGoalTerminalOrSchedule } from "./onboardingGoalFailure";
import type { OnboardingSubscriberGoalState } from "./onboardingGoalState";

export async function markOnboardingSubscriberGoalExisting(
  redis: RedisClient,
  postId: string,
  existingSource: OnboardingExistingSource,
  nowMs = Date.now(),
  workflowLockHeld = false,
  warning?: Record<string, string>,
): Promise<void> {
  await mutateGoalTerminalOrSchedule(
    redis,
    nowMs,
    (state) => ({
      ...state,
      status: "complete",
      completedAt: nowMs,
      postId,
      existingSource,
      resultStatus: "existing",
    }),
    workflowLockHeld,
    warning,
  );
}

export async function markOnboardingSubscriberGoalExistingNotHighlighted(
  redis: RedisClient,
  postId: string,
  existingSource: OnboardingExistingSource,
  nowMs = Date.now(),
  errorMessage?: string,
  workflowLockHeld = false,
  warning?: Record<string, string>,
): Promise<void> {
  await mutateGoalTerminalOrSchedule(
    redis,
    nowMs,
    (state) => ({
      ...state,
      status: "complete",
      completedAt: nowMs,
      postId,
      existingSource,
      resultStatus: "existing_not_highlighted",
      ...(errorMessage ? { errorMessage } : {}),
    }),
    workflowLockHeld,
    warning,
  );
}

export async function markOnboardingSubscriberGoalCompleted(
  redis: RedisClient,
  postId: string,
  existingSource: OnboardingExistingSource,
  resultStatus: CompletedGoalReconciliationOutcome,
  nowMs = Date.now(),
  workflowLockHeld = false,
  warning?: Record<string, string>,
): Promise<void> {
  await mutateGoalTerminalOrSchedule(
    redis,
    nowMs,
    (state) => ({
      ...state,
      status: "complete",
      completedAt: nowMs,
      postId,
      existingSource,
      resultStatus,
    }),
    workflowLockHeld,
    warning,
  );
}

export async function markOnboardingSubscriberGoalIneligible(
  redis: RedisClient,
  subscriberCount: number,
  nowMs = Date.now(),
  reason?: OnboardingIneligibilityReason,
  workflowLockHeld = false,
  warning?: Record<string, string>,
): Promise<void> {
  let completedState: OnboardingSubscriberGoalState | undefined;
  await mutateGoalTerminalOrSchedule(
    redis,
    nowMs,
    (state) => {
      completedState = state;
      return {
        ...state,
        status: "complete",
        completedAt: nowMs,
        resultStatus: "ineligible",
        eligibilitySubscriberCount: subscriberCount,
        ...(reason ? { ineligibilityReason: reason } : {}),
      };
    },
    workflowLockHeld,
    warning,
  );
  if (!completedState) return;
  console.info(
    `[onboardingSubscriberGoal] complete: status=ineligible subscriberCount=${subscriberCount} minimumSubscriberCount=${onboardingMinimumSubscriberCount} source=${completedState.lifecycleSource} creationStaggerMinutes=${completedState.creationStaggerMinutes}`,
  );
}

export async function markOnboardingSubscriberGoalCancelled(
  redis: RedisClient,
  resultStatus:
    "cancelled_permission" | "delivery_unknown" | "inconsistent_state",
  nowMs = Date.now(),
  errorMessage?: string,
  workflowLockHeld = false,
  warning?: Record<string, string>,
): Promise<void> {
  await mutateGoalTerminalOrSchedule(
    redis,
    nowMs,
    (state) => ({
      ...state,
      status: "complete",
      completedAt: nowMs,
      resultStatus,
      ...(errorMessage ? { errorMessage } : {}),
    }),
    workflowLockHeld,
    warning,
  );
}
