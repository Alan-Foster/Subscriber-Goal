import {
  requireCurrentActorAuthority,
  resolveCurrentSubredditLanguage,
} from "./internalUi.common";
import type { Response } from "express";
import type { UiResponse } from "@devvit/web/shared";
import { context, reddit, redis } from "@devvit/web/server";
import type { SubGoalLanguage } from "../../shared/subGoalPostI18n";
import {
  CommunityGoalMutationInProgressError,
  moderatorFormLeaseRetry,
  withCommunityGoalMutationLease,
  type CommunityGoalMutationLease,
} from "../core/communityGoalMutation";
import {
  createSubscriberGoal,
  recoverSubscriberGoalCreation,
  SubscriberGoalCreationInProgressError,
  SubscriberGoalCreationOutcomeUnknownError,
  SubscriberGoalActorAuthorizationError,
  SubscriberGoalModeratorPermissionError,
} from "../core/createSubscriberGoal";
import {
  goalCreationRequestBudgetMs,
  submissionReconciliationDelayMs,
} from "../core/subscriberGoalCreationModel";
import {
  CreateGoalDraftLeaseInProgressError,
  createGoalDraftExpirationMs,
  deleteCreateGoalDraft,
  getCreateGoalDraft,
  saveCreateGoalDraft,
  withCreateGoalDraftLease,
  type CreateGoalDraft,
} from "../data/createGoalDraft";
import { getAppSettings } from "../settings";
import {
  describeHighlightResult,
  getPostUrl,
  notifyHighlightFailure,
} from "../utils/highlightFailureNotifications";
import { validateSubredditDisplayName } from "../utils/subredditDisplayName";
import { parseDeveloperCommands } from "../utils/developerCommands";
import { ProhibitedSubredditError } from "../utils/subredditBlacklist";
import { createOperationId, logDiagnostic } from "../../shared/diagnostics";
import { isCrosspostEligible, isNsfwOrUnknown } from "../utils/subredditSafety";
import { translate } from "../../shared/i18n/catalog";
import {
  defaultAfterSubscribeColorTheme,
  resolveAfterSubscribeAction,
  type AfterSubscribeActionType,
  type AfterSubscribePreset,
} from "../../shared/afterSubscribeAction";
import {
  clearManualCreationRecovery,
  clearManualCreationRecoveryIfNotSubmitted,
  enqueueManualCreationRecovery,
  findMatchingPendingManualCreation,
  getActivePendingManualCreation,
  type RecoverableManualCreationOptions,
} from "../jobs/manualCreationRecovery";
import {
  buildCreateGoalSetupForm,
  buildCreateGoalFollowUpForm,
  getAfterSubscribePresetDefaults,
  parsePendingAttemptResolution,
} from "./internalUi.createGoalForms";
import {
  readCreationAttemptCallback,
  type CreateGoalFollowUpValues,
} from "./internalUi.createGoalFields";

function manualCreationOperationId(
  subredditId: string,
  userId: string,
  creationAttemptId: string,
): string {
  return `manual-v2:${subredditId}:${userId}:${creationAttemptId}`;
}

export type CreateGoalPostKind =
  "subscriber-goal" | "subscribe-only" | "cta-only";

export async function submitCreateGoalFollowUp(
  rawValues: CreateGoalFollowUpValues,
  expectedKind: CreateGoalPostKind,
  res: Response<UiResponse>,
): Promise<void> {
  // #396: creation's budgeted steps share one deadline from the request start.
  const requestDeadlineMs = Date.now() + goalCreationRequestBudgetMs;
  const userId = context.userId;
  let requestLanguage: unknown = await resolveCurrentSubredditLanguage();
  let activeDraft: FollowUpDraft | undefined;
  let activeValues: CreateGoalFollowUpValues | undefined;
  let activePendingOperationId: string | undefined;
  if (!userId) {
    await respondWithCreateGoalRestart(
      res,
      translate(requestLanguage, "moderator.form.restartLogin"),
    );
    return;
  }
  try {
    const callback = readCreationAttemptCallback(
      rawValues as Record<string, unknown>,
      "afterSubscribeButtonText",
    );
    const values = callback?.values as CreateGoalFollowUpValues | undefined;
    if (!callback || !values) {
      res.json({
        showToast: translate(requestLanguage, "moderator.form.expired"),
      });
      return;
    }
    await withCreateGoalDraftLease(
      redis,
      userId,
      callback.creationAttemptId,
      async () => {
        const savedDraft = await getCreateGoalDraft(
          redis,
          userId,
          callback.creationAttemptId,
        );
        const draft =
          savedDraft?.stage === "follow-up" ? savedDraft : undefined;
        requestLanguage = draft?.language ?? requestLanguage;
        if (!draft || draft.details.kind !== expectedKind) {
          await respondToMissingFollowUpDraft(
            callback,
            userId,
            draft?.language,
            draft?.details.kind ?? expectedKind,
            savedDraft ? "draft_mismatch" : "draft_expired",
            res,
          );
          return;
        }
        activeDraft = draft;
        activeValues = values;

        const prepared = await prepareFollowUpCreation(
          values,
          draft,
          userId,
          res,
        );
        if (!prepared) return;
        await createFromFollowUpDraft(values, draft, userId, res, {
          ...prepared,
          requestDeadlineMs,
          onResumedPendingOperation: (resumedOperationId) => {
            activePendingOperationId = resumedOperationId;
          },
        });
      },
    );
  } catch (error) {
    if (error instanceof CreateGoalDraftLeaseInProgressError) {
      logCreateGoalBusy("post_creation", "draft_lease_busy");
      res.json({
        showToast: translate(requestLanguage, "errors.create.inProgress"),
      });
      return;
    }
    if (error instanceof SubscriberGoalCreationInProgressError) {
      logCreateGoalBusy("post_creation", "lock_busy");
    } else if (error instanceof SubscriberGoalCreationOutcomeUnknownError) {
      logUnresolvedCreateGoalSubmission(error);
      if (
        error.reconciliationStatus === "pending" &&
        activeDraft &&
        activeValues
      ) {
        res.json({
          showToast: error.message,
          showForm: buildCreateGoalFollowUpForm(
            activeDraft,
            activeValues,
            activePendingOperationId
              ? { operationId: activePendingOperationId }
              : undefined,
          ),
        });
        return;
      }
    } else {
      logDiagnostic(
        "error",
        "create_goal_failed",
        {
          workflow: "create_goal",
          phase: "post_creation",
          postId: context.postId,
        },
        error,
      );
    }
    res.json({
      showToast:
        error instanceof ProhibitedSubredditError ||
        error instanceof SubscriberGoalActorAuthorizationError ||
        error instanceof SubscriberGoalModeratorPermissionError ||
        error instanceof SubscriberGoalCreationInProgressError ||
        error instanceof SubscriberGoalCreationOutcomeUnknownError
          ? error.message
          : translate(requestLanguage, "moderator.form.creationFailed"),
    });
  }
}

// #445: a submit whose outcome is still unknown is expected while reconciliation
// runs, so it is a warning with the schedule, the same fields AutoGoal and
// onboarding log, not a generic creation failure.
function logUnresolvedCreateGoalSubmission(
  error: SubscriberGoalCreationOutcomeUnknownError,
): void {
  logDiagnostic("warn", "create_goal_submission_unresolved", {
    workflow: "create_goal",
    phase: "post_creation",
    postId: context.postId,
    reconciliationStatus: error.reconciliationStatus,
    reconciliationAttempts: error.reconciliationAttempts,
    reconciliationNextAt:
      error.reconciliationNextAt === undefined
        ? "none"
        : (new Date(error.reconciliationNextAt).toJSON() ?? "invalid"),
  });
}

// Another submission of the same form (or another goal change) holds the lock;
// the moderator is told to try again, so this is contention, not a failure.
export function logCreateGoalBusy(
  phase: "details_form" | "follow_up_form" | "post_creation",
  reason: "draft_lease_busy" | "lock_busy",
): void {
  logDiagnostic("info", "create_goal_busy", {
    workflow: "create_goal",
    phase,
    postId: context.postId,
    reason,
  });
}

function resolvePresetActionInput(
  preset: AfterSubscribePreset,
  subredditName: string,
  submittedUrl: string | undefined,
): { type: AfterSubscribeActionType; url?: string } {
  if (preset === "top-post-day" || preset === "newest-post") {
    return { type: preset };
  }
  if (preset === "create-post" || preset === "share-picture") {
    return {
      type: "link",
      url: `https://www.reddit.com/r/${subredditName}/submit/`,
    };
  }
  return {
    type: "link",
    ...(submittedUrl !== undefined ? { url: submittedUrl } : {}),
  };
}

export async function respondWithCreateGoalRestart(
  res: Response<UiResponse>,
  showToast: string,
): Promise<void> {
  try {
    const creationAttemptId = createOperationId("create-goal");
    if (context.userId) {
      await saveCreateGoalDraft(redis, context.userId, {
        stage: "setup",
        creationAttemptId,
      });
    }
    res.json({
      showToast,
      showForm: await buildCreateGoalSetupForm("regular", creationAttemptId),
    });
  } catch (error) {
    logDiagnostic(
      "error",
      "internal_ui_failed",
      { workflow: "create_goal", phase: "restart_form" },
      error,
    );
    res.json({ showToast });
  }
}

async function safelyDeleteCreateGoalDraft(
  userId: string,
  creationAttemptId: string,
): Promise<void> {
  try {
    await deleteCreateGoalDraft(redis, userId, creationAttemptId);
  } catch (error) {
    logDiagnostic(
      "warn",
      "create_goal_draft_cleanup_failed",
      { workflow: "create_goal", phase: "completed_draft_cleanup" },
      error,
    );
  }
}

async function resolveCurrentUsername(): Promise<string | undefined> {
  try {
    const username = await reddit.getCurrentUsername();
    if (username) {
      return username;
    }
  } catch (error) {
    logDiagnostic(
      "warn",
      "username_resolution_failed",
      { workflow: "highlight_notification", phase: "username_lookup" },
      error,
    );
  }

  return undefined;
}

async function submitExperimentalSelfPost(
  subreddit: {
    name: string;
    numberOfSubscribers: number;
    language?: unknown;
  },
  res: Response<UiResponse>,
): Promise<boolean> {
  let username: string | undefined;
  try {
    username = await reddit.getCurrentUsername();
  } catch (error) {
    logDiagnostic(
      "warn",
      "developer_command_failed",
      { workflow: "self_post", phase: "username_lookup" },
      error,
    );
  }

  if (!username) {
    res.json({
      showToast: translate(
        subreddit.language,
        "moderator.developer.loginRequired",
      ),
    });
    return false;
  }

  const targetSubreddit = `u_${username}`;
  const title = translate(subreddit.language, "moderator.developer.title", {
    subredditName: subreddit.name,
  });
  const text = translate(subreddit.language, "moderator.developer.body", {
    subredditName: subreddit.name,
    subscriberCount: subreddit.numberOfSubscribers,
    username,
    targetSubreddit,
  });

  try {
    const post = await reddit.submitPost({
      subredditName: targetSubreddit,
      title,
      text,
      runAs: "USER",
    });
    const postUrl =
      getPostUrl(post) ??
      (post.id
        ? `https://reddit.com/r/${targetSubreddit}/comments/${post.id}`
        : undefined);

    res.json({
      showToast: translate(subreddit.language, "moderator.developer.success", {
        targetSubreddit,
      }),
      ...(postUrl ? { navigateTo: postUrl } : {}),
    });
    return true;
  } catch (error) {
    logDiagnostic(
      "error",
      "developer_command_failed",
      { workflow: "self_post", phase: "submission" },
      error,
    );
    res.json({
      showToast: translate(subreddit.language, "moderator.developer.failed"),
    });
    return false;
  }
}

type FollowUpDraft = Extract<CreateGoalDraft, { stage: "follow-up" }>;

// The normal and recovered success toasts name the post the same way.
function createdPostLabel(
  language: SubGoalLanguage | undefined,
  kind: CreateGoalPostKind,
): string {
  return kind === "cta-only"
    ? translate(language, "moderator.create.ctaLabel")
    : translate(language, "moderator.create.goalLabel");
}

async function respondToMissingFollowUpDraft(
  callback: { creationAttemptId: string } | undefined,
  userId: NonNullable<typeof context.userId>,
  language: SubGoalLanguage | undefined,
  kind: CreateGoalPostKind,
  draftState: "draft_expired" | "draft_mismatch",
  res: Response<UiResponse>,
): Promise<void> {
  if (callback) {
    const subreddit = await reddit.getCurrentSubreddit();
    const recovery = await recoverSubscriberGoalCreation({
      reddit,
      redis,
      operationId: manualCreationOperationId(
        subreddit.id,
        userId,
        callback.creationAttemptId,
      ),
      actorUserId: userId,
      subredditId: subreddit.id,
      subredditName: subreddit.name,
    });
    if (recovery.status === "complete") {
      res.json({
        showToast: translate(language, "moderator.create.success", {
          postType: createdPostLabel(language, kind),
        }),
        navigateTo: `https://reddit.com/r/${subreddit.name}/comments/${recovery.result.post.id}`,
      });
      return;
    }
    if (recovery.status === "unknown") {
      // R-W4-04: without the draft the submitted post can't be registered.
      logDiagnostic("warn", "create_goal_unresolved_after_draft_expired", {
        workflow: "create_goal",
        phase: "follow_up_form",
        reason: draftState,
      });
      res.json({
        showToast: translate(language, "errors.create.outcomeUnknownExpired"),
      });
      return;
    }
    if (recovery.status === "superseded" || recovery.status === "retired") {
      res.json({
        showToast: translate(language, "moderator.form.expired"),
      });
      return;
    }
  }
  res.json({
    showToast: translate(language, "moderator.form.expired"),
  });
  return;
}

async function prepareFollowUpCreation(
  values: CreateGoalFollowUpValues,
  draft: FollowUpDraft,
  userId: NonNullable<typeof context.userId>,
  res: Response<UiResponse>,
) {
  const developerCommands = parseDeveloperCommands(
    values.customDeveloperField ?? "",
  );
  for (const command of developerCommands.ignoredCommands) {
    console.info(
      `[developerField] ignored unknown create-goal command: command=${command}`,
    );
  }
  for (const warning of developerCommands.warnings) {
    logDiagnostic("warn", "developer_command_warning", {
      workflow: "developer_command",
      phase: "validation",
      category: warning,
    });
  }

  const subreddit = await reddit.getCurrentSubreddit();
  const displayNameError = validateSubredditDisplayName(
    draft.subredditDisplayName,
    subreddit.name,
    draft.language,
  );
  if (displayNameError) {
    res.json({ showToast: displayNameError });
    return;
  }
  if (
    draft.details.kind === "subscriber-goal" &&
    subreddit.numberOfSubscribers >= draft.details.subscriberGoal
  ) {
    res.json({
      showToast: translate(
        draft.language,
        "moderator.form.goalNotAboveCurrent",
      ),
    });
    return;
  }
  if (developerCommands.selfPost) {
    const actorAuthority = await requireCurrentActorAuthority({
      requirement: "manage-posts",
      language: draft.language,
    });
    if (!actorAuthority.authorized) {
      res.json({ showToast: actorAuthority.message });
      return;
    }
    const submitted = await submitExperimentalSelfPost(subreddit, res);
    if (submitted) {
      await safelyDeleteCreateGoalDraft(userId, draft.creationAttemptId);
    }
    return;
  }
  return { subreddit, developerCommands };
}

async function createFromFollowUpDraft(
  values: CreateGoalFollowUpValues,
  draft: FollowUpDraft,
  userId: NonNullable<typeof context.userId>,
  res: Response<UiResponse>,
  {
    subreddit,
    developerCommands,
    requestDeadlineMs,
    onResumedPendingOperation,
  }: NonNullable<Awaited<ReturnType<typeof prepareFollowUpCreation>>> & {
    requestDeadlineMs: number;
    onResumedPendingOperation: (operationId: string) => void;
  },
): Promise<void> {
  const presetChanged =
    draft.details.afterSubscribePreset === "top-post-day" &&
    isNsfwOrUnknown(subreddit.nsfw);
  const persistedAfterSubscribePreset = presetChanged
    ? "newest-post"
    : draft.details.afterSubscribePreset;
  const presetDefaults = getAfterSubscribePresetDefaults(
    persistedAfterSubscribePreset,
    draft.language,
  );
  const resolvedActionInput = resolvePresetActionInput(
    persistedAfterSubscribePreset,
    subreddit.name,
    values.afterSubscribeUrl,
  );
  const afterSubscribeResult = resolveAfterSubscribeAction({
    type: resolvedActionInput.type,
    buttonText: presetChanged
      ? presetDefaults.buttonText
      : (values.afterSubscribeButtonText ?? presetDefaults.buttonText),
    url: resolvedActionInput.url,
    colorTheme:
      values.afterSubscribeColorTheme?.[0] ?? presetDefaults.colorTheme,
    fallbackColorTheme:
      draft.details.kind === "cta-only"
        ? defaultAfterSubscribeColorTheme
        : draft.details.colorTheme,
  });
  if (afterSubscribeResult.invalidConfiguration) {
    res.json({
      showToast: translate(
        draft.language,
        "moderator.form.actionConfigurationInvalid",
      ),
      showForm: buildCreateGoalFollowUpForm(draft, values),
    });
    return;
  }
  const appSettings = getAppSettings();
  const crosspostEligible = isCrosspostEligible(
    subreddit,
    appSettings.promoSubreddit,
  );
  const crosspostBecameIneligible =
    draft.details.kind === "subscriber-goal" &&
    draft.details.crosspost &&
    !crosspostEligible;
  const crosspost =
    draft.details.kind === "subscriber-goal" &&
    draft.details.crosspost &&
    crosspostEligible;
  const operationId = manualCreationOperationId(
    subreddit.id,
    userId,
    draft.creationAttemptId,
  );
  const creationOptions = buildFollowUpCreationOptions({
    draft,
    userId,
    operationId,
    crosspost,
    afterSubscribeAction: afterSubscribeResult.action,
    persistedAfterSubscribePreset,
    developerCommands,
  });
  const creation = await runSerializedFollowUpCreation({
    values,
    draft,
    userId,
    subreddit,
    appSettings,
    operationId,
    creationOptions,
    requestDeadlineMs,
    onResumedPendingOperation,
    res,
  });
  if (!creation) return;
  await respondToCreatedGoal({
    creation,
    appSettings,
    subreddit,
    draft,
    userId,
    crosspost,
    crosspostBecameIneligible,
    res,
  });
}

// Background recovery (manualCreationRecovery.ts) reconciles an unresolved
// submission on the full schedule without requiring a moderator session, and
// Devvit's moderator form-submit grant expires after 10 minutes. The draft is
// still retained for the full schedule plus the normal draft lifetime so a
// moderator who checks or resumes before completion still has a valid draft,
// and renewed on each pending check until the schedule is exhausted.
export const unresolvedCreateGoalDraftLifetimeMs =
  submissionReconciliationDelayMs.reduce((total, delay) => total + delay, 0) +
  createGoalDraftExpirationMs;

async function keepDraftWhileOutcomeUnknown<T>(
  draft: FollowUpDraft,
  userId: NonNullable<typeof context.userId>,
  recoveryPayload: {
    operationId: string;
    userId: string;
    creationAttemptId: string;
    options: RecoverableManualCreationOptions;
  },
  create: () => Promise<T>,
): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if (
      error instanceof SubscriberGoalCreationOutcomeUnknownError &&
      error.reconciliationStatus === "pending"
    ) {
      await enqueueManualCreationRecovery(
        redis,
        recoveryPayload,
        error.reconciliationNextAt ??
          Date.now() + submissionReconciliationDelayMs[0],
      );
      try {
        await saveCreateGoalDraft(
          redis,
          userId,
          draft,
          unresolvedCreateGoalDraftLifetimeMs,
        );
        logDiagnostic("info", "create_goal_draft_kept_for_reconciliation", {
          workflow: "create_goal",
          phase: "post_creation",
          attempts: error.reconciliationAttempts,
          keptForMinutes: Math.round(
            unresolvedCreateGoalDraftLifetimeMs / 60_000,
          ),
        });
      } catch (extensionError) {
        logDiagnostic(
          "warn",
          "create_goal_draft_extension_failed",
          { workflow: "create_goal", phase: "post_creation" },
          extensionError,
        );
      }
    } else if (
      error instanceof SubscriberGoalCreationOutcomeUnknownError &&
      error.reconciliationStatus === "exhausted"
    ) {
      await clearManualCreationRecovery(
        redis,
        recoveryPayload.operationId,
        recoveryPayload.userId,
      );
    } else {
      await clearManualCreationRecoveryIfNotSubmitted(
        redis,
        recoveryPayload.operationId,
      );
    }
    throw error;
  }
}

async function respondToCreatedGoal({
  creation,
  appSettings,
  subreddit,
  draft,
  userId,
  crosspost,
  crosspostBecameIneligible,
  res,
}: {
  creation: Awaited<ReturnType<typeof createSubscriberGoal>>;
  appSettings: ReturnType<typeof getAppSettings>;
  subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>;
  draft: FollowUpDraft;
  userId: NonNullable<typeof context.userId>;
  crosspost: boolean;
  crosspostBecameIneligible: boolean;
  res: Response<UiResponse>;
}): Promise<void> {
  if (creation.outcome === "superseded" || creation.outcome === "retired") {
    await safelyDeleteCreateGoalDraft(userId, draft.creationAttemptId);
    res.json({
      showToast: translate(draft.language, "moderator.form.expired"),
    });
    return;
  }
  const { post, crosspostDispatchResult, highlightResult, flairResult } =
    creation;

  await safelyDeleteCreateGoalDraft(userId, draft.creationAttemptId);
  console.info(
    `[crosspost] goal post created: postId=${post.id} subreddit=${subreddit.name} promoSubreddit=${appSettings.promoSubreddit} crosspost=${crosspost}`,
  );
  if (highlightResult.issues.length > 0) {
    logDiagnostic("warn", "manual_goal_highlight_degraded", {
      workflow: "internal_ui",
      phase: "highlight",
      postId: post.id,
      failureCategories: highlightResult.issues
        .map(({ category }) => category)
        .join(","),
      capacityOutcome: highlightResult.capacityOutcome,
      cleanupOutcome: highlightResult.cleanupOutcome,
      rollbackOutcome: highlightResult.rollbackOutcome,
    });
    const moderatorUsername = await resolveCurrentUsername();
    await notifyHighlightFailure({
      reddit,
      subredditId: subreddit.id,
      subredditName: subreddit.name,
      moderatorUsername,
      postTitle: post.title ?? draft.details.postTitle,
      postUrl: getPostUrl(post),
      errorMessage: highlightResult.errorMessage,
      highlightResult,
      language: draft.language,
    });
  }

  const postLabel = createdPostLabel(draft.language, draft.details.kind);
  const baseToast =
    highlightResult.issues.length > 0
      ? translate(draft.language, "moderator.create.degraded", {
          postType: postLabel,
          details: describeHighlightResult(highlightResult, draft.language),
        })
      : crosspostDispatchResult.status === "failed"
        ? translate(draft.language, "moderator.create.crosspostFailed", {
            postType: postLabel,
            subredditName: appSettings.promoSubreddit,
          })
        : translate(draft.language, "moderator.create.success", {
            postType: postLabel,
          });
  const flairWarning =
    flairResult.status === "omitted"
      ? ` ${translate(draft.language, "moderator.create.flairWarning")}`
      : "";
  const crosspostEligibilityWarning = crosspostBecameIneligible
    ? ` ${translate(draft.language, "moderator.create.crosspostIneligible")}`
    : "";
  res.json({
    showToast: `${baseToast}${flairWarning}${crosspostEligibilityWarning}`,
    navigateTo: `https://reddit.com/r/${subreddit.name}/comments/${post.id}`,
  });
}

async function runSerializedFollowUpCreation({
  values,
  draft,
  userId,
  subreddit,
  appSettings,
  operationId,
  creationOptions,
  requestDeadlineMs,
  onResumedPendingOperation,
  res,
}: {
  values: CreateGoalFollowUpValues;
  draft: FollowUpDraft;
  userId: NonNullable<typeof context.userId>;
  subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>;
  appSettings: ReturnType<typeof getAppSettings>;
  operationId: string;
  creationOptions: RecoverableManualCreationOptions;
  requestDeadlineMs: number;
  onResumedPendingOperation: (operationId: string) => void;
  res: Response<UiResponse>;
}): Promise<Awaited<ReturnType<typeof createSubscriberGoal>> | undefined> {
  try {
    return await withCommunityGoalMutationLease(
      redis,
      async (mutationLease) => {
        const handledPending = await maybeHandlePendingManualCreation({
          values,
          draft,
          userId,
          subreddit,
          appSettings,
          operationId,
          creationOptions,
          requestDeadlineMs,
          mutationLease,
          onResumedPendingOperation,
          res,
        });
        if (handledPending) return undefined;
        const recoveryPayload = {
          operationId,
          userId,
          creationAttemptId: draft.creationAttemptId,
          options: creationOptions,
        };
        await enqueueManualCreationRecovery(
          redis,
          recoveryPayload,
          Date.now() + submissionReconciliationDelayMs[0],
          undefined,
          { preserveExisting: true, strict: true },
        );
        const created = await keepDraftWhileOutcomeUnknown(
          draft,
          userId,
          recoveryPayload,
          () =>
            createSubscriberGoal({
              reddit,
              redis,
              appSettings,
              options: {
                ...creationOptions,
                requestDeadlineMs,
                mutationLease,
              },
            }),
        );
        await clearManualCreationRecovery(redis, operationId, userId);
        return created;
      },
      undefined,
      moderatorFormLeaseRetry,
      "goal_creation",
    );
  } catch (error) {
    if (error instanceof CommunityGoalMutationInProgressError) {
      throw new SubscriberGoalCreationInProgressError(draft.language);
    }
    throw error;
  }
}

async function maybeHandlePendingManualCreation({
  values,
  draft,
  userId,
  subreddit,
  appSettings,
  operationId,
  creationOptions,
  requestDeadlineMs,
  mutationLease,
  onResumedPendingOperation,
  res,
}: {
  values: CreateGoalFollowUpValues;
  draft: FollowUpDraft;
  userId: NonNullable<typeof context.userId>;
  subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>;
  appSettings: ReturnType<typeof getAppSettings>;
  operationId: string;
  creationOptions: RecoverableManualCreationOptions;
  requestDeadlineMs: number;
  mutationLease: CommunityGoalMutationLease;
  onResumedPendingOperation: (operationId: string) => void;
  res: Response<UiResponse>;
}): Promise<boolean> {
  const resolution = parsePendingAttemptResolution(values);
  if (resolution?.action === "new") {
    logDiagnostic("info", "create_goal_pending_attempt_overridden", {
      workflow: "create_goal",
      phase: "post_creation",
      existingOperationId: resolution.operationId,
    });
    return false;
  }
  if (resolution?.action === "resume") {
    await resumePendingManualCreation({
      existingOperationId: resolution.operationId,
      draft,
      userId,
      subreddit,
      appSettings,
      requestDeadlineMs,
      mutationLease,
      onResumedPendingOperation,
      res,
    });
    return true;
  }
  let matchResult: Awaited<
    ReturnType<typeof findMatchingPendingManualCreation>
  >;
  try {
    matchResult = await findMatchingPendingManualCreation(redis, {
      userId,
      subredditId: subreddit.id,
      subredditName: subreddit.name,
      options: creationOptions,
      excludeOperationId: operationId,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "create_goal_pending_lookup_failed",
      { workflow: "create_goal", phase: "post_creation" },
      error,
    );
    res.json({
      showToast: translate(draft.language, "moderator.form.creationFailed"),
    });
    return true;
  }
  if (matchResult.status === "uncertain") {
    logDiagnostic("warn", "create_goal_pending_lookup_uncertain", {
      workflow: "create_goal",
      phase: "post_creation",
      reason: matchResult.reason,
    });
    res.json({
      showToast: translate(draft.language, "moderator.form.creationFailed"),
    });
    return true;
  }
  if (matchResult.status === "none") {
    return false;
  }
  logDiagnostic("info", "create_goal_matching_pending_attempt_found", {
    workflow: "create_goal",
    phase: "post_creation",
    existingOperationId: matchResult.payload.operationId,
  });
  res.json({
    showToast: translate(
      draft.language,
      "moderator.followUp.pendingFoundToast",
    ),
    showForm: buildCreateGoalFollowUpForm(draft, values, {
      operationId: matchResult.payload.operationId,
    }),
  });
  return true;
}

async function resumePendingManualCreation({
  existingOperationId,
  draft,
  userId,
  subreddit,
  appSettings,
  requestDeadlineMs,
  mutationLease,
  onResumedPendingOperation,
  res,
}: {
  existingOperationId: string;
  draft: FollowUpDraft;
  userId: NonNullable<typeof context.userId>;
  subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>;
  appSettings: ReturnType<typeof getAppSettings>;
  requestDeadlineMs: number;
  mutationLease: CommunityGoalMutationLease;
  onResumedPendingOperation: (operationId: string) => void;
  res: Response<UiResponse>;
}): Promise<void> {
  const lookup = await getActivePendingManualCreation(redis, {
    operationId: existingOperationId,
    userId,
    subredditId: subreddit.id,
    subredditName: subreddit.name,
  });
  if (lookup.status === "complete") {
    const recovery = await recoverSubscriberGoalCreation({
      reddit,
      redis,
      operationId: existingOperationId,
      actorUserId: userId,
      subredditId: subreddit.id,
      subredditName: subreddit.name,
    });
    await clearManualCreationRecovery(redis, existingOperationId, userId);
    if (recovery.status === "complete") {
      await safelyDeleteCreateGoalDraft(userId, draft.creationAttemptId);
      res.json({
        showToast: translate(draft.language, "moderator.create.success", {
          postType: createdPostLabel(draft.language, draft.details.kind),
        }),
        navigateTo: `https://reddit.com/r/${subreddit.name}/comments/${recovery.result.post.id}`,
      });
      return;
    }
    if (recovery.status === "superseded" || recovery.status === "retired") {
      await safelyDeleteCreateGoalDraft(userId, draft.creationAttemptId);
      res.json({
        showToast: translate(draft.language, "moderator.form.expired"),
      });
      return;
    }
    logDiagnostic("warn", "create_goal_pending_resume_completion_uncertain", {
      workflow: "create_goal",
      phase: "post_creation",
      existingOperationId,
    });
    res.json({
      showToast: translate(
        draft.language,
        "errors.create.outcomeUnknownExpired",
      ),
    });
    return;
  }
  if (lookup.status === "superseded" || lookup.status === "retired") {
    await clearManualCreationRecovery(redis, existingOperationId, userId);
    logDiagnostic("info", "create_goal_pending_attempt_unavailable", {
      workflow: "create_goal",
      phase: "post_creation",
      existingOperationId,
      reason: lookup.status,
    });
    res.json({
      showToast: translate(draft.language, "moderator.form.expired"),
    });
    return;
  }
  if (lookup.status !== "pending") {
    if (lookup.status === "exhausted") {
      await clearManualCreationRecovery(redis, existingOperationId, userId);
    }
    logDiagnostic("info", "create_goal_pending_attempt_unavailable", {
      workflow: "create_goal",
      phase: "post_creation",
      existingOperationId,
      reason: lookup.status,
    });
    res.json({
      showToast: translate(
        draft.language,
        "moderator.followUp.pendingNoLongerActive",
      ),
    });
    return;
  }
  onResumedPendingOperation(lookup.payload.operationId);
  logDiagnostic("info", "create_goal_resuming_pending_attempt", {
    workflow: "create_goal",
    phase: "post_creation",
    existingOperationId: lookup.payload.operationId,
  });
  const creation = await keepDraftWhileOutcomeUnknown(
    draft,
    userId,
    lookup.payload,
    () =>
      createSubscriberGoal({
        reddit,
        redis,
        appSettings,
        options: {
          ...lookup.payload.options,
          operationId: lookup.payload.operationId,
          manualActorUserId: userId,
          requestDeadlineMs,
          mutationLease,
        },
      }),
  );
  await clearManualCreationRecovery(redis, lookup.payload.operationId, userId);
  if (lookup.payload.creationAttemptId !== draft.creationAttemptId) {
    await safelyDeleteCreateGoalDraft(userId, lookup.payload.creationAttemptId);
  }
  await respondToCreatedGoal({
    creation,
    appSettings,
    subreddit,
    draft,
    userId,
    crosspost: lookup.payload.options.crosspost,
    crosspostBecameIneligible: false,
    res,
  });
}

function buildFollowUpCreationOptions({
  draft,
  userId,
  operationId,
  crosspost,
  afterSubscribeAction,
  persistedAfterSubscribePreset,
  developerCommands,
}: {
  draft: FollowUpDraft;
  userId: NonNullable<typeof context.userId>;
  operationId: string;
  crosspost: boolean;
  afterSubscribeAction: ReturnType<
    typeof resolveAfterSubscribeAction
  >["action"];
  persistedAfterSubscribePreset: AfterSubscribePreset;
  developerCommands: ReturnType<typeof parseDeveloperCommands>;
}): RecoverableManualCreationOptions {
  return {
    title: draft.details.postTitle,
    ...(draft.details.kind === "subscriber-goal"
      ? { goal: draft.details.subscriberGoal }
      : {}),
    subredditDisplayName: draft.subredditDisplayName,
    crosspost,
    colorTheme:
      draft.details.kind === "cta-only" &&
      afterSubscribeAction.type !== "disabled"
        ? afterSubscribeAction.colorTheme
        : draft.details.kind === "cta-only"
          ? defaultAfterSubscribeColorTheme
          : draft.details.colorTheme,
    postHeight: draft.postHeight,
    autoCreateNextGoal: draft.details.kind === "subscriber-goal",
    language: draft.language,
    afterSubscribeAction,
    afterSubscribePreset: persistedAfterSubscribePreset,
    cancelPendingAutoCreateGoals: true,
    operationId,
    manualActorUserId: userId,
    submitAsUser: developerCommands.submitAsUser,
    ...(developerCommands.headerText
      ? { headerText: developerCommands.headerText }
      : {}),
  };
}
