import {
  nextAutomaticGoalPrerequisiteRetry,
  resetAutomaticGoalPrerequisiteRetry,
  isAutomaticGoalPrerequisiteError,
  notifyAutomaticGoalExhausted,
} from "./automaticGoalRetry";
import {
  markAutoCreateNextGoalExhausted,
  markAutoCreateNextGoalReconciliationExhausted,
  recordAutoCreateNextGoalFailure,
  scheduleAutoCreateNextGoalReconciliation,
} from "../data/subGoalData";
import { SubscriberGoalCreationOutcomeUnknownError } from "./createSubscriberGoal";
import {
  PostTemporarilyUnavailableError,
  temporarilyRemovedPostRecheckDelayMs,
} from "../utils/postStatus";
import { logDiagnostic } from "../../shared/diagnostics";
import { type AutoGoalAttempt } from "./autoCreateNextGoalContext";

export async function pauseRemovedSource(
  attempt: AutoGoalAttempt,
  error: PostTemporarilyUnavailableError,
): Promise<void> {
  const { sourcePostId, summary } = attempt;
  await rescheduleExpectedWait(attempt, temporarilyRemovedPostRecheckDelayMs);
  summary.skipped += 1;
  logDiagnostic("info", "auto_create_goal_post_paused", {
    workflow: "auto_create_next_goal",
    phase: "post_availability",
    postId: error.postId,
    sourcePostId,
    category: error.category ?? "unknown",
  });
}

export async function rescheduleExpectedWait(
  { redis, operationId, sourcePostId, nowMs, summary }: AutoGoalAttempt,
  delayMs: number,
): Promise<void> {
  await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
  await scheduleAutoCreateNextGoalReconciliation(
    redis,
    sourcePostId,
    nowMs + delayMs,
  );
  summary.rescheduled += 1;
}

export async function retryAfterAutoGoalFailure(
  attempt: AutoGoalAttempt,
  error: unknown,
): Promise<void> {
  const {
    reddit,
    redis,
    nowMs,
    sourcePostId,
    operationId,
    summary,
    language,
    creationAttempted,
    creationFinished,
  } = attempt;
  summary.failed += 1;
  if (
    !creationAttempted ||
    creationFinished ||
    isAutomaticGoalPrerequisiteError(error)
  ) {
    await deferPrerequisite(attempt);
    return;
  }
  // A submission failure follows successful prerequisite checks.
  await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
  const retry = await recordAutoCreateNextGoalFailure(
    redis,
    sourcePostId,
    nowMs,
  );
  if (retry.retryAt !== null) {
    summary.rescheduled += 1;
    logDiagnostic(
      "warn",
      "auto_create_goal_retry_scheduled",
      {
        workflow: "auto_create_next_goal",
        phase: "retry",
        postId: sourcePostId,
        failureCount: retry.failureCount,
      },
      error,
    );
  } else {
    summary.exhausted += 1;
    await markAutoCreateNextGoalExhausted(
      redis,
      sourcePostId,
      retry.failureCount,
    );
    await notifyAutomaticGoalExhausted({
      reddit,
      redis,
      operationId,
      unresolved: false,
      language,
    });
    logDiagnostic(
      "error",
      "auto_create_goal_retries_exhausted",
      {
        workflow: "auto_create_next_goal",
        phase: "terminal",
        postId: sourcePostId,
        failureCount: retry.failureCount,
      },
      error,
    );
  }
}

export async function recordUnresolvedSubmission(
  attempt: AutoGoalAttempt,
  error: SubscriberGoalCreationOutcomeUnknownError,
): Promise<void> {
  const { reddit, redis, sourcePostId, operationId, summary, language } =
    attempt;
  await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
  summary.unresolved = (summary.unresolved ?? 0) + 1;
  if (
    error.reconciliationStatus === "pending" &&
    error.reconciliationNextAt !== undefined
  ) {
    await scheduleAutoCreateNextGoalReconciliation(
      redis,
      sourcePostId,
      error.reconciliationNextAt,
    );
    summary.reconciliationRescheduled =
      (summary.reconciliationRescheduled ?? 0) + 1;
  } else {
    await markAutoCreateNextGoalReconciliationExhausted(
      redis,
      sourcePostId,
      operationId,
    );
    await notifyAutomaticGoalExhausted({
      reddit,
      redis,
      operationId,
      unresolved: true,
      language,
    });
    summary.reconciliationExhausted =
      (summary.reconciliationExhausted ?? 0) + 1;
  }
  logDiagnostic("warn", "auto_create_goal_submission_unresolved", {
    workflow: "auto_create_next_goal",
    phase: "submission_reconciliation",
    postId: sourcePostId,
    operationId,
    reconciliationStatus: error.reconciliationStatus,
    reconciliationAttempts: error.reconciliationAttempts,
    reconciliationNextAt: error.reconciliationNextAt ?? "none",
  });
}

export async function deferPrerequisite(
  attempt: AutoGoalAttempt,
): Promise<"rescheduled" | "exhausted"> {
  const { reddit, redis, nowMs, sourcePostId, operationId, summary, language } =
    attempt;
  const retry = await nextAutomaticGoalPrerequisiteRetry(
    redis,
    operationId,
    nowMs,
    attempt.scheduledAt,
  );
  if (retry.retryAt === null) {
    await markAutoCreateNextGoalExhausted(redis, sourcePostId, retry.attempts);
    summary.exhausted += 1;
    logDiagnostic("error", "auto_create_goal_prerequisites_exhausted", {
      workflow: "auto_create_next_goal",
      phase: "terminal",
      operationId,
      postId: sourcePostId,
      attempts: retry.attempts,
    });
    await notifyAutomaticGoalExhausted({
      reddit,
      redis,
      operationId,
      unresolved: false,
      language,
    });
    await resetAutomaticGoalPrerequisiteRetry(redis, operationId);
    return "exhausted";
  }
  await scheduleAutoCreateNextGoalReconciliation(
    redis,
    sourcePostId,
    retry.retryAt,
  );
  summary.rescheduled += 1;
  return "rescheduled";
}
