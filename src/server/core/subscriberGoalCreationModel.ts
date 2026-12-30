import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import type { SubGoalColorTheme } from "../../shared/subGoalColorTheme";
import type { SubGoalLanguage } from "../../shared/subGoalPostI18n";
import type { SubGoalPostHeight } from "../../shared/subGoalPostHeight";
import type { createGoalPost } from "./post";
import type { CrosspostDispatchResult } from "../data/subGoalData";
import {
  createFailedHighlightResult,
  type HighlightResult,
  type HighlightVerificationOptions,
} from "../utils/communityHighlights";
import { translate } from "../../shared/i18n/catalog";
import { logDiagnostic } from "../../shared/diagnostics";
import type {
  AfterSubscribeAction,
  AfterSubscribePreset,
} from "../../shared/afterSubscribeAction";
import type { CommunityGoalMutationLease } from "./communityGoalMutation";
import type { HighlightReconciliationContext } from "../data/highlightManagement";
import { isRecord } from "../utils/runtimeValidation";

export type CreateSubscriberGoalOptions = {
  title: string;
  goal?: number;
  subredditDisplayName: string;
  crosspost: boolean;
  colorTheme: SubGoalColorTheme;
  postHeight: SubGoalPostHeight;
  autoCreateNextGoal: boolean;
  language: SubGoalLanguage;
  refresh?: {
    sourceId: string;
    flairId: string | undefined;
    auto: string | undefined;
  };
  cancelPendingAutoCreateGoals?: boolean;
  submitAsUser?: boolean;
  headerText?: string;
  afterSubscribeAction?: AfterSubscribeAction;
  afterSubscribePreset?: AfterSubscribePreset;
  operationId?: string;
  automaticPermissionCheck?: boolean;
  highlightVerification?: Partial<HighlightVerificationOptions>;
  reconciliationContext?: HighlightReconciliationContext;
  mutationLease?: CommunityGoalMutationLease;
  reconciliationNowMs?: number;
  canStartSubmissionReconciliation?: () => boolean;
  /**
   * #396: when this creation request must be finished (epoch ms). Set by the
   * route at the start of the request, or by `createSubscriberGoal` when no
   * caller set one.
   */
  requestDeadlineMs?: number;
  /** Trusted server-only identity for an interactive/manual invocation. */
  manualActorUserId?: string;
  /**
   * #208: true only when background recovery finishes an already-started
   * manual submission in a cron job without an interactive user session.
   */
  backgroundRecovery?: boolean;
};

/**
 * #396: one creation request's budget under Devvit's 30-second request limit.
 * The lease wait, the submission-marker scan and the display-name backfill
 * all share it instead of each timing itself from its own start.
 */
export const goalCreationRequestBudgetMs = 28_000;

/**
 * Time kept for the steps after the budgeted ones: approval, highlight
 * verification (8 s plus 1 s of cleanup), flair, recording the result and
 * releasing the lease.
 */
export const goalCreationFinishReserveMs = 12_000;

type BudgetedStepOptions = Pick<
  CreateSubscriberGoalOptions,
  "requestDeadlineMs" | "canStartSubmissionReconciliation"
>;

/**
 * Why a budgeted creation step (marker scan page, backfill post) may not
 * start, or undefined when it may. It must leave the finishing reserve
 * before the request deadline, and an automatic caller's job deadline
 * (`canStartSubmissionReconciliation`) must also allow it.
 */
export function budgetedCreationStepBlocker(
  options: BudgetedStepOptions,
  nowMs = Date.now(),
): "request_deadline" | "job_deadline" | undefined {
  if (
    options.requestDeadlineMs !== undefined &&
    nowMs >= options.requestDeadlineMs - goalCreationFinishReserveMs
  ) {
    return "request_deadline";
  }
  return options.canStartSubmissionReconciliation?.() === false
    ? "job_deadline"
    : undefined;
}

/**
 * Logs and returns why a budgeted creation step must not start, or returns
 * undefined when it may.
 */
export function deferBudgetedCreationStep(
  options: BudgetedStepOptions,
  event: string,
  context: Record<string, string | number>,
): "request_deadline" | "job_deadline" | undefined {
  const reason = budgetedCreationStepBlocker(options);
  if (reason) {
    logDiagnostic("info", event, {
      workflow: "create_subscriber_goal",
      ...context,
      reason,
    });
  }
  return reason;
}

export function canStartBudgetedCreationStep(
  options: BudgetedStepOptions,
  nowMs = Date.now(),
): boolean {
  return budgetedCreationStepBlocker(options, nowMs) === undefined;
}

export type CreateSubscriberGoalResult = {
  outcome: "created" | "superseded" | "retired";
  post: GoalPost;
  crosspostDispatchResult: CrosspostDispatchResult;
  highlightResult: HighlightResult;
  flairResult: SubscriberGoalFlairResult | { status: "unknown" };
  supersedingPostId?: `t3_${string}`;
};

export type SubscriberGoalFlairResult =
  | { status: "applied"; flairId: string }
  | {
      status: "omitted";
      reason:
        "missing_permission" | "preparation_failed" | "source_without_flair";
    };

export function isSubscriberGoalFlairResult(
  value: unknown,
): value is CreateSubscriberGoalResult["flairResult"] {
  if (!isRecord(value)) return false;
  if (value.status === "applied") return typeof value.flairId === "string";
  if (value.status === "omitted") {
    return (
      value.reason === "source_without_flair" ||
      value.reason === "missing_permission" ||
      value.reason === "preparation_failed"
    );
  }
  return value.status === "unknown";
}

export class SubscriberGoalModeratorPermissionError extends Error {
  constructor(
    appUsername: string | undefined,
    subredditName: string,
    language?: SubGoalLanguage,
  ) {
    const appAccount = appUsername
      ? `u/${appUsername}`
      : "the Subscriber Goal app account";
    super(
      translate(language, "errors.create.moderatorPermission", {
        appAccount,
        subredditName,
      }),
    );
    this.name = "SubscriberGoalModeratorPermissionError";
  }
}

export class SubscriberGoalCreationInProgressError extends Error {
  constructor(language?: SubGoalLanguage) {
    super(translate(language, "errors.create.inProgress"));
    this.name = "SubscriberGoalCreationInProgressError";
  }
}

export type SubmissionReconciliationOutcome =
  "not_found_complete" | "incomplete" | "ambiguous";

export class SubscriberGoalCreationOutcomeUnknownError extends Error {
  readonly reconciliationStatus: "pending" | "exhausted";
  readonly reconciliationAttempts: number;
  readonly reconciliationNextAt?: number;
  readonly reconciliationOutcome?: SubmissionReconciliationOutcome;

  constructor(
    language?: SubGoalLanguage,
    reconciliation: {
      status: "pending" | "exhausted";
      attempts: number;
      nextAt?: number;
      outcome?: SubmissionReconciliationOutcome;
    } = { status: "pending", attempts: 0 },
  ) {
    super(translate(language, "errors.create.outcomeUnknown"));
    this.name = "SubscriberGoalCreationOutcomeUnknownError";
    this.reconciliationStatus = reconciliation.status;
    this.reconciliationAttempts = reconciliation.attempts;
    if (reconciliation.nextAt !== undefined) {
      this.reconciliationNextAt = reconciliation.nextAt;
    }
    if (reconciliation.outcome !== undefined) {
      this.reconciliationOutcome = reconciliation.outcome;
    }
  }
}

export const submissionReconciliationDelayMs = [
  1 * 60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
  120 * 60 * 1000,
] as const;

export class SubscriberGoalPermissionVerificationError extends Error {
  constructor(subredditName: string, language?: SubGoalLanguage) {
    super(
      translate(language, "errors.create.permissionVerification", {
        subredditName,
      }),
    );
    this.name = "SubscriberGoalPermissionVerificationError";
  }
}

export type GoalPost = Awaited<ReturnType<typeof createGoalPost>>;

export type CreationSubreddit = Awaited<
  ReturnType<RedditClient["getCurrentSubreddit"]>
>;

export type GoalCreationInput = {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  options: CreateSubscriberGoalOptions;
};

export type GoalCreationRecoveryHooks = {
  recoveredPost?: GoalPost;
  recoveredCrosspostDispatchResult?: CrosspostDispatchResult;
  submissionMarker: string;
  onSubmissionStarted: (
    subredditName: string,
    subredditId: string,
  ) => Promise<void>;
  onPostSubmitted: (postId: string) => Promise<void>;
  onSubmissionUnknown: () => Promise<void>;
  onRegistrationCompleted: (
    postId: GoalPost["id"],
    result: CrosspostDispatchResult,
  ) => Promise<void>;
};

export function createTerminalCreationResult(
  outcome: "superseded" | "retired",
  postId: `t3_${string}`,
  supersedingPostId?: `t3_${string}`,
): CreateSubscriberGoalResult {
  return {
    outcome,
    post: { id: postId } as GoalPost,
    crosspostDispatchResult: { status: "skipped" },
    highlightResult: createFailedHighlightResult(
      postId,
      "write",
      outcome === "retired"
        ? "The recovered post is retired."
        : "The recovered post was superseded by newer community state.",
    ),
    flairResult: { status: "omitted", reason: "preparation_failed" },
    ...(supersedingPostId ? { supersedingPostId } : {}),
  };
}
