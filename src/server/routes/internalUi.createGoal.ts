import { resolveCurrentSubredditLanguage } from "./internalUi.common";
import type { Response, Router, Request } from "express";
import type { UiResponse } from "@devvit/web/shared";
import { context, reddit, redis } from "@devvit/web/server";
import type {
  CreateGoalSetupFormValues,
  CreateCtaOnlyFollowUpFormValues,
  CreateCtaOnlyFormValues,
  CreateSubscribeOnlyFollowUpFormValues,
  CreateSubscribeOnlyFormValues,
  CreateSubscriberGoalFollowUpFormValues,
  CreateSubscriberGoalFormValues,
} from "../../shared/types/api";
import { resolveSubGoalColorTheme } from "../../shared/subGoalColorTheme";
import { subGoalPostHeights } from "../../shared/subGoalPostHeight";
import {
  resolveSubGoalLanguage,
  subGoalLanguages,
} from "../../shared/subGoalPostI18n";
import { internalRoutes } from "../../shared/routes";
import {
  CreateGoalDraftLeaseInProgressError,
  getCreateGoalDraft,
  saveCreateGoalDraft,
  withCreateGoalDraftLease,
  type CreateGoalDraft,
  type CreateGoalDraftDetails,
} from "../data/createGoalDraft";
import { getAppSettings } from "../settings";
import { validateSubredditDisplayName } from "../utils/subredditDisplayName";
import { createOperationId, logDiagnostic } from "../../shared/diagnostics";
import { isCrosspostEligible, isNsfwOrUnknown } from "../utils/subredditSafety";
import { translate } from "../../shared/i18n/catalog";
import {
  getDefaultAfterSubscribePreset,
  isAfterSubscribePreset,
} from "../../shared/afterSubscribeAction";
import {
  buildCreateGoalSetupForm,
  buildCreateGoalDetailsForm,
  buildCreateGoalFollowUpForm,
} from "./internalUi.createGoalForms";
import { readCreationAttemptCallback } from "./internalUi.createGoalFields";
import {
  hasActivePendingManualCreation,
  manualGoalCreationPendingByUserKey,
  manualGoalCreationRecoveryDueKey,
} from "../jobs/manualCreationRecovery";
import {
  submitCreateGoalFollowUp,
  logCreateGoalBusy,
  type CreateGoalPostKind,
  respondWithCreateGoalRestart,
} from "./internalUi.createGoalFollowUp";

export function registerCreateGoalRoutes(router: Router): void {
  registerCreateGoalMenuRoute(
    router,
    internalRoutes.menu.createGoal,
    "regular",
  );
  registerCreateGoalMenuRoute(router, internalRoutes.menu.createCta, "cta");
  router.post(internalRoutes.forms.createGoalSetup, submitCreateGoalSetup);
  registerCreateGoalDetailsRoutes(router);
  registerCreateGoalFollowUpRoutes(router);
}

function registerCreateGoalDetailsRoutes(router: Router): void {
  router.post(
    internalRoutes.forms.createSubscriberGoal,
    async (req, res: Response<UiResponse>) => {
      await submitCreateGoalStepTwo(
        req.body as CreateSubscriberGoalFormValues,
        "subscriber-goal",
        res,
      );
    },
  );
  router.post(
    internalRoutes.forms.createSubscribeOnly,
    async (req, res: Response<UiResponse>) => {
      await submitCreateGoalStepTwo(
        req.body as CreateSubscribeOnlyFormValues,
        "subscribe-only",
        res,
      );
    },
  );
  router.post(
    internalRoutes.forms.createCtaOnly,
    async (req, res: Response<UiResponse>) => {
      await submitCreateGoalStepTwo(
        req.body as CreateCtaOnlyFormValues,
        "cta-only",
        res,
      );
    },
  );
}

function registerCreateGoalFollowUpRoutes(router: Router): void {
  router.post(
    internalRoutes.forms.createSubscriberGoalFollowUp,
    async (req, res: Response<UiResponse>) => {
      await submitCreateGoalFollowUp(
        req.body as CreateSubscriberGoalFollowUpFormValues,
        "subscriber-goal",
        res,
      );
    },
  );
  router.post(
    internalRoutes.forms.createSubscribeOnlyFollowUp,
    async (req, res: Response<UiResponse>) => {
      await submitCreateGoalFollowUp(
        req.body as CreateSubscribeOnlyFollowUpFormValues,
        "subscribe-only",
        res,
      );
    },
  );
  router.post(
    internalRoutes.forms.createCtaOnlyFollowUp,
    async (req, res: Response<UiResponse>) => {
      await submitCreateGoalFollowUp(
        req.body as CreateCtaOnlyFollowUpFormValues,
        "cta-only",
        res,
      );
    },
  );
}

function registerCreateGoalMenuRoute(
  router: Router,
  route: string,
  defaultPostHeight: "regular" | "cta",
): void {
  router.post(route, async (_req, res: Response<UiResponse>) => {
    try {
      const creationAttemptId = createOperationId("create-goal");
      if (!context.userId) {
        // Every later step needs a user-scoped draft, so a form opened now
        // could only fail as "expired" on submit.
        logDiagnostic("info", "create_goal_setup_skipped", {
          workflow: "create_goal",
          phase: "setup_form",
          reason: "missing_user",
        });
        res.json({
          showToast: translate(
            await resolveCurrentSubredditLanguage(),
            "moderator.form.restartLogin",
          ),
        });
        return;
      }
      await saveCreateGoalDraft(redis, context.userId, {
        stage: "setup",
        creationAttemptId,
      });
      res.json(
        await buildCreateGoalMenuResponse(
          defaultPostHeight,
          creationAttemptId,
          context.userId,
        ),
      );
    } catch (error) {
      logDiagnostic(
        "error",
        "internal_ui_failed",
        { workflow: "create_goal", phase: "setup_form" },
        error,
      );
      res.json({
        showToast: translate(
          await resolveCurrentSubredditLanguage(),
          "moderator.form.prepareSetupFailed",
        ),
      });
    }
  });
}

async function submitCreateGoalSetup(
  req: Request,
  res: Response<UiResponse>,
): Promise<void> {
  const callback = readCreationAttemptCallback(
    req.body as Record<string, unknown>,
    "postHeight",
  );
  const values = callback?.values as CreateGoalSetupFormValues | undefined;
  const creationAttemptId = callback?.creationAttemptId;
  const language = values?.language?.[0];
  const postHeight = values?.postHeight?.[0];
  const subredditDisplayName = values?.subredditDisplayName?.trim();
  const userId = context.userId;
  if (
    !values ||
    !language ||
    !subGoalLanguages.includes(language as (typeof subGoalLanguages)[number]) ||
    !postHeight ||
    !subGoalPostHeights.includes(
      postHeight as (typeof subGoalPostHeights)[number],
    )
  ) {
    res.json({
      showToast: translate(
        await resolveCurrentSubredditLanguage(),
        "moderator.form.invalidLanguageHeight",
      ),
    });
    return;
  }
  if (!userId) {
    res.json({
      showToast: translate(language, "moderator.form.loginRequired"),
    });
    return;
  }
  try {
    if (!creationAttemptId) {
      res.json({
        showToast: translate(language, "moderator.form.expired"),
      });
      return;
    }
    await withCreateGoalDraftLease(
      redis,
      userId,
      creationAttemptId,
      async () => {
        const existingDraft = await getCreateGoalDraft(
          redis,
          userId,
          creationAttemptId,
        );
        if (!existingDraft) {
          res.json({
            showToast: translate(language, "moderator.form.expired"),
          });
          return;
        }
        const subreddit = await reddit.getCurrentSubreddit();
        if (existingDraft.stage === "details") {
          res.json({
            showForm: buildCreateGoalDetailsForm(existingDraft, subreddit),
          });
          return;
        }
        if (existingDraft.stage === "follow-up") {
          res.json({
            showForm: buildCreateGoalFollowUpForm(existingDraft),
          });
          return;
        }
        const displayNameError = validateSubredditDisplayName(
          subredditDisplayName,
          subreddit.name,
          language,
        );
        if (displayNameError) {
          res.json({ showToast: displayNameError });
          return;
        }
        const draft = {
          stage: "details" as const,
          creationAttemptId,
          language: language as (typeof subGoalLanguages)[number],
          postHeight: postHeight as (typeof subGoalPostHeights)[number],
          subredditDisplayName: subredditDisplayName ?? subreddit.name,
          customDeveloperField: "",
        };
        await saveCreateGoalDraft(redis, userId, draft);
        res.json({
          showForm: buildCreateGoalDetailsForm(draft, subreddit),
        });
      },
    );
  } catch (error) {
    if (error instanceof CreateGoalDraftLeaseInProgressError) {
      logCreateGoalBusy("details_form", "draft_lease_busy");
      res.json({
        showToast: translate(language, "errors.create.inProgress"),
      });
      return;
    }
    logDiagnostic(
      "error",
      "internal_ui_failed",
      { workflow: "create_goal", phase: "details_form" },
      error,
    );
    res.json({
      showToast: translate(language, "moderator.form.prepareDetailsFailed"),
    });
  }
}

type CreateGoalDetailsValues =
  | CreateSubscriberGoalFormValues
  | CreateSubscribeOnlyFormValues
  | CreateCtaOnlyFormValues;

async function submitCreateGoalStepTwo(
  rawValues: CreateGoalDetailsValues,
  expectedKind: CreateGoalPostKind,
  res: Response<UiResponse>,
): Promise<void> {
  const userId = context.userId;
  let requestLanguage: unknown = await resolveCurrentSubredditLanguage();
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
      "postTitle",
    );
    const values = callback?.values as CreateGoalDetailsValues | undefined;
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
        const draft = savedDraft?.stage === "details" ? savedDraft : undefined;
        requestLanguage = draft?.language ?? requestLanguage;
        const draftKind =
          draft?.postHeight === "tiny"
            ? "subscribe-only"
            : draft?.postHeight === "cta"
              ? "cta-only"
              : "subscriber-goal";
        if (!draft || draftKind !== expectedKind) {
          res.json({
            showToast: translate(draft?.language, "moderator.form.expired"),
          });
          return;
        }

        const postTitle = values.postTitle?.trim();
        if (!postTitle) {
          res.json({
            showToast: translate(
              draft.language,
              "moderator.form.postTitleRequired",
            ),
          });
          return;
        }
        const maxPostTitleCharacters = 300;
        if (Array.from(postTitle).length > maxPostTitleCharacters) {
          res.json({
            showToast: translate(
              draft.language,
              "moderator.form.postTitleTooLong",
              {
                max: maxPostTitleCharacters,
              },
            ),
          });
          return;
        }
        const subreddit = await reddit.getCurrentSubreddit();
        const details = resolveDraftDetails(
          values,
          expectedKind,
          draft,
          subreddit,
          postTitle,
          res,
        );
        if (!details) return;

        const nextDraft = {
          stage: "follow-up" as const,
          creationAttemptId: draft.creationAttemptId,
          language: draft.language,
          postHeight: draft.postHeight,
          subredditDisplayName: draft.subredditDisplayName,
          customDeveloperField: draft.customDeveloperField,
          details,
        };
        await saveCreateGoalDraft(redis, userId, nextDraft);
        res.json({
          showForm: buildCreateGoalFollowUpForm({ version: 5, ...nextDraft }),
        });
      },
    );
  } catch (error) {
    if (error instanceof CreateGoalDraftLeaseInProgressError) {
      logCreateGoalBusy("follow_up_form", "draft_lease_busy");
      res.json({
        showToast: translate(requestLanguage, "errors.create.inProgress"),
      });
      return;
    }
    logDiagnostic(
      "error",
      "internal_ui_failed",
      { workflow: "create_goal", phase: "follow_up_form" },
      error,
    );
    res.json({
      showToast: translate(
        requestLanguage,
        "moderator.form.prepareFollowUpFailed",
      ),
    });
  }
}

function resolveDraftDetails(
  values: CreateGoalDetailsValues,
  expectedKind: CreateGoalPostKind,
  draft: Extract<CreateGoalDraft, { stage: "details" }>,
  subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>,
  postTitle: string,
  res: Response<UiResponse>,
): CreateGoalDraftDetails | undefined {
  const colorTheme = resolveSubGoalColorTheme(
    "colorTheme" in values ? values.colorTheme?.[0] : undefined,
  );
  const requestedPreset = values.afterSubscribePreset?.[0];
  const isNsfw = isNsfwOrUnknown(subreddit.nsfw);
  const afterSubscribePreset =
    isAfterSubscribePreset(requestedPreset) &&
    !(isNsfw && requestedPreset === "top-post-day")
      ? requestedPreset
      : getDefaultAfterSubscribePreset(subreddit.type, isNsfw);
  let details: CreateGoalDraftDetails;
  if (expectedKind === "subscribe-only") {
    details = {
      kind: "subscribe-only",
      postTitle,
      colorTheme,
      afterSubscribePreset,
    };
  } else if (expectedKind === "cta-only") {
    details = {
      kind: "cta-only",
      postTitle,
      afterSubscribePreset,
    };
  } else {
    const subscriberGoal =
      "subscriberGoal" in values ? values.subscriberGoal : undefined;
    if (
      typeof subscriberGoal !== "number" ||
      !Number.isFinite(subscriberGoal) ||
      subscriberGoal <= 0
    ) {
      res.json({
        showToast: translate(draft.language, "moderator.form.goalInvalid"),
      });
      return;
    }
    if (subreddit.numberOfSubscribers >= subscriberGoal) {
      res.json({
        showToast: translate(
          draft.language,
          "moderator.form.goalNotAboveCurrent",
        ),
      });
      return;
    }
    const appSettings = getAppSettings();
    const crosspostEligible = isCrosspostEligible(
      subreddit,
      appSettings.promoSubreddit,
    );
    details = {
      kind: "subscriber-goal",
      postTitle,
      subscriberGoal,
      colorTheme,
      crosspost:
        crosspostEligible && "crosspost" in values && values.crosspost === true,
      afterSubscribePreset,
    };
  }
  return details;
}

async function buildCreateGoalMenuResponse(
  defaultPostHeight: "regular" | "cta",
  creationAttemptId: string,
  userId: string,
): Promise<UiResponse> {
  const showForm = await buildCreateGoalSetupForm(
    defaultPostHeight,
    creationAttemptId,
  );
  const pendingWarning = await resolvePendingManualCreationWarning(userId);
  return pendingWarning
    ? { showToast: pendingWarning, showForm }
    : { showForm };
}

async function resolvePendingManualCreationWarning(
  userId: string,
): Promise<string | undefined> {
  try {
    const [userCandidates, dueCandidates] = await Promise.all([
      redis.zRange(manualGoalCreationPendingByUserKey(userId), 0, 0),
      redis.zRange(manualGoalCreationRecoveryDueKey, 0, 0),
    ]);
    if (userCandidates.length === 0 && dueCandidates.length === 0) {
      return undefined;
    }
    const subreddit = await reddit.getCurrentSubreddit();
    const hasPending = await hasActivePendingManualCreation(redis, {
      userId,
      subredditId: subreddit.id,
      subredditName: subreddit.name,
    });
    if (!hasPending) return undefined;
    return translate(
      resolveSubGoalLanguage(subreddit.language),
      "moderator.setup.pendingWarning",
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "create_goal_pending_lookup_failed",
      { workflow: "create_goal", phase: "setup_form" },
      error,
    );
    return undefined;
  }
}
