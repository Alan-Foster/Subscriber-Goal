import type { Response, Router } from "express";
import {
  SubscriberErasureTimeoutError,
  subscriberErasureBudgetMs,
} from "../data/subscriberErasureDeadline";
import type { UiResponse } from "@devvit/web/shared";
import { context, reddit, redis } from "@devvit/web/server";
import { formNames, internalRoutes } from "../../shared/routes";
import { translate } from "../../shared/i18n/catalog";
import type { SubGoalLanguage } from "../../shared/subGoalPostI18n";
import { createOperationId, logDiagnostic } from "../../shared/diagnostics";
import {
  requireCurrentActorAuthority,
  resolveCurrentSubredditLanguage,
} from "./internalUi.common";
import type {
  EraseDataFormValues,
  EraseMyDataFormValues,
} from "../../shared/types/api";
import { eraseFromRecentSubscribers } from "../data/subGoalData";
import {
  untrackSubscriberById,
  untrackSubscriberByUsername,
} from "../data/subscriberStats";
import { queuePendingLegacyErasure } from "../data/subscriberLegacyErasureRetry";
import { findPendingSubscriberUserIdByUsername } from "../data/subscriberTracking";

export function registerEraseDataRoutes(router: Router): void {
  registerEraseDataMenuRoute(router);
  registerEraseMyDataMenuRoute(router);
  registerEraseDataFormRoute(router);
  registerEraseMyDataFormRoute(router);
}

function registerEraseDataMenuRoute(router: Router): void {
  router.post(
    internalRoutes.menu.eraseData,
    async (_req, res: Response<UiResponse>) => {
      const language = await resolveCurrentSubredditLanguage();
      res.json({
        showForm: {
          name: formNames.eraseData,
          form: {
            title: translate(language, "moderator.data.eraseTitle"),
            description: translate(language, "moderator.data.eraseDescription"),
            fields: [
              {
                name: "username",
                label: translate(language, "moderator.data.username"),
                type: "string",
                helpText: translate(language, "moderator.data.usernameHelp"),
                required: false,
              },
              {
                name: "userId",
                label: translate(language, "moderator.data.userId"),
                type: "string",
                helpText: translate(language, "moderator.data.userIdHelp"),
                required: false,
              },
              {
                name: "confirm",
                label: translate(language, "moderator.delete.confirm"),
                type: "boolean",
                defaultValue: false,
                helpText: translate(language, "moderator.delete.irreversible"),
              },
            ],
            acceptLabel: translate(language, "moderator.data.eraseAccept"),
            cancelLabel: translate(language, "moderator.common.cancel"),
          },
        },
      });
    },
  );
}

function registerEraseMyDataMenuRoute(router: Router): void {
  router.post(
    internalRoutes.menu.eraseMyData,
    async (_req, res: Response<UiResponse>) => {
      const language = await resolveCurrentSubredditLanguage();
      res.json({
        showForm: {
          name: formNames.eraseMyData,
          form: {
            title: translate(language, "moderator.data.selfTitle"),
            description: translate(language, "moderator.data.selfDescription"),
            fields: [
              {
                name: "confirm",
                label: translate(language, "moderator.data.selfConfirm"),
                type: "boolean",
                defaultValue: false,
                helpText: translate(language, "moderator.delete.irreversible"),
              },
            ],
            acceptLabel: translate(language, "moderator.data.selfAccept"),
            cancelLabel: translate(language, "moderator.common.cancel"),
          },
        },
      });
    },
  );
}

function registerEraseDataFormRoute(router: Router): void {
  router.post(
    internalRoutes.forms.eraseData,
    async (req, res: Response<UiResponse>) => {
      const deadlineMs = Date.now() + subscriberErasureBudgetMs;
      const language = await resolveCurrentSubredditLanguage();
      const {
        username,
        userId: rawUserId,
        confirm,
      } = req.body as EraseDataFormValues;
      const normalizedUsername =
        typeof username === "string"
          ? username
              .trim()
              .replace(/^\/?u\//i, "")
              .trim()
          : undefined;

      if (!confirm) {
        res.json({
          showToast: translate(language, "moderator.data.eraseNotConfirmed"),
        });
        return;
      }

      const userId = normalizeEraseUserId(rawUserId);
      if (userId === false) {
        res.json({
          showToast: translate(language, "moderator.data.eraseFailed"),
        });
        return;
      }

      if (!normalizedUsername && !userId) {
        res.json({
          showToast: translate(language, "moderator.data.detailsRequired"),
        });
        return;
      }

      const actorAuthority = await requireCurrentActorAuthority({
        requirement: "moderator",
        language,
      });
      if (!actorAuthority.authorized) {
        res.json({ showToast: actorAuthority.message });
        return;
      }

      const identity = await resolveEraseDataIdentity(
        userId,
        normalizedUsername,
        language,
      );
      let { resolvedUserId } = identity;
      const { resolvedUsername, identityLookupWarning } = identity;

      try {
        if (!resolvedUserId && resolvedUsername) {
          resolvedUserId = await findPendingSubscriberUserIdByUsername(
            redis,
            resolvedUsername,
          );
        }
        let legacyLogPending = false;
        let usernameUnknown = false;
        let queueLegacyRetry = false;
        if (resolvedUserId) {
          const result = await untrackSubscriberById(
            redis,
            resolvedUserId,
            resolvedUsername,
            deadlineMs,
          );
          legacyLogPending = result.reason === "legacy_log_pending";
          usernameUnknown = result.reason === "username_unknown";
          queueLegacyRetry = usernameUnknown || result.usernameUnknown === true;
        } else if (resolvedUsername) {
          const result = await untrackSubscriberByUsername(
            redis,
            resolvedUsername,
            deadlineMs,
          );
          legacyLogPending = result.reason === "legacy_log_pending";
          if (result.status === "partial" && !legacyLogPending) {
            await eraseFromRecentSubscribers(
              redis,
              resolvedUsername,
              undefined,
              deadlineMs,
            );
            res.json({
              showToast: translate(language, "moderator.data.partial"),
            });
            return;
          }
        }

        if (queueLegacyRetry && resolvedUserId) {
          // #514: queue a bounded background retry whenever no username was
          // available, including older installs where legacyLogPending is set.
          await tryQueuePendingLegacyErasure(resolvedUserId, "erase_user_data");
        }

        if (legacyLogPending) {
          // #387: never report success while unindexed log entries may remain.
          res.json({
            showToast: translate(language, "moderator.data.legacyPending"),
          });
          return;
        }

        if (usernameUnknown) {
          // Sweep 09A (R-S9-04) / #514: ID erasure ran, but with no username
          // legacy recent-subscriber entries can't be confirmed gone.
          logDiagnostic("warn", "erase_user_data_incomplete", {
            workflow: "erase_user_data",
            phase: "erasure",
            reason: "username_unknown",
          });
          res.json({
            showToast: translate(language, "moderator.data.usernameUnknown"),
          });
          return;
        }

        if (identityLookupWarning) {
          res.json({
            showToast: translate(language, "moderator.data.availableErased", {
              warning: identityLookupWarning,
            }),
          });
          return;
        }

        res.json({
          showToast: translate(language, "moderator.data.eraseSuccess"),
        });
      } catch (error) {
        if (error instanceof SubscriberErasureTimeoutError) {
          logErasureTimeout("erase_user_data", error, deadlineMs);
        } else {
          logDiagnostic(
            "error",
            "erase_user_data_failed",
            { workflow: "erase_user_data", phase: "erasure" },
            error,
          );
        }
        res.json({
          showToast: translate(language, "moderator.data.eraseFailed"),
        });
      }
    },
  );
}

function registerEraseMyDataFormRoute(router: Router): void {
  router.post(
    internalRoutes.forms.eraseMyData,
    async (req, res: Response<UiResponse>) => {
      const operationId = createOperationId("erase-self");
      const deadlineMs = Date.now() + subscriberErasureBudgetMs;
      const language = await resolveCurrentSubredditLanguage();
      let phase = "request_validation";
      try {
        const { confirm } = (req.body ?? {}) as EraseMyDataFormValues;
        if (!confirm) {
          res.json({
            showToast: translate(language, "moderator.data.selfNotConfirmed"),
          });
          return;
        }

        const currentUserId = context.userId;
        if (!currentUserId) {
          res.json({
            showToast: translate(language, "moderator.data.selfLoginRequired"),
          });
          return;
        }

        let currentUsername: string | undefined;
        phase = "username_resolution";
        try {
          currentUsername = await reddit.getCurrentUsername();
        } catch (error) {
          logDiagnostic(
            "warn",
            "erase_self_username_resolution_failed",
            { operationId, workflow: "erase_self", phase },
            error,
          );
        }

        phase = "subscriber_untracking";
        const erasure = await untrackSubscriberById(
          redis,
          currentUserId,
          currentUsername,
          deadlineMs,
        );
        if (currentUsername) {
          phase = "recent_subscriber_cleanup";
          await eraseFromRecentSubscribers(
            redis,
            currentUsername,
            currentUserId,
            deadlineMs,
          );
        }

        phase = "response_completion";
        if (
          erasure.reason === "username_unknown" ||
          erasure.usernameUnknown === true
        ) {
          // #514: queue a bounded background retry whenever no username was
          // available, including older installs where legacy_log_pending is set.
          await tryQueuePendingLegacyErasure(currentUserId, "erase_self");
        }
        if (erasure.reason === "username_unknown") {
          // Sweep 09A (R-S9-05): neither the session nor stored stats gave a
          // username, so legacy entries can't be confirmed gone.
          logDiagnostic("warn", "erase_self_incomplete", {
            operationId,
            workflow: "erase_self",
            phase,
            reason: "username_unknown",
          });
        }
        res.json({
          showToast: translate(
            language,
            erasure.reason === "legacy_log_pending"
              ? "moderator.data.selfLegacyPending"
              : erasure.reason === "username_unknown"
                ? "moderator.data.selfUsernameUnknown"
                : "moderator.data.selfSuccess",
          ),
        });
      } catch (error) {
        if (error instanceof SubscriberErasureTimeoutError) {
          logErasureTimeout("erase_self", error, deadlineMs, operationId);
        } else {
          logDiagnostic(
            "error",
            "erase_self_failed",
            { operationId, workflow: "erase_self", phase },
            error,
          );
        }
        res.json({
          showToast: translate(language, "moderator.data.selfFailed", {
            operationId,
          }),
        });
      }
    },
  );
}

async function tryQueuePendingLegacyErasure(
  userId: string,
  source: "erase_user_data" | "erase_self",
): Promise<void> {
  try {
    await queuePendingLegacyErasure(redis, userId, source);
  } catch (error) {
    logDiagnostic(
      "warn",
      "legacy_erasure_retry_queue_failed",
      { workflow: source, phase: "erasure_retry_queue" },
      error,
    );
  }
}

// The erasure stopped at its 5 s budget before deleting the lookup indexes, so
// submitting again finishes it. Logged apart from real failures (#357).
function logErasureTimeout(
  workflow: "erase_user_data" | "erase_self",
  error: SubscriberErasureTimeoutError,
  deadlineMs: number,
  operationId?: string,
): void {
  logDiagnostic("warn", "erase_user_data_timed_out", {
    workflow,
    phase: error.phase,
    budgetMs: subscriberErasureBudgetMs,
    overrunMs: Date.now() - deadlineMs,
    reason: "budget_exhausted",
    ...(operationId ? { operationId } : {}),
  });
}

function normalizeEraseUserId(
  value: unknown,
): `t2_${string}` | undefined | false {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  const id = trimmed.startsWith("t2_") ? trimmed : `t2_${trimmed}`;
  return isEraseUserId(id) ? id : false;
}

function isEraseUserId(value: string): value is `t2_${string}` {
  return /^t2_[a-z0-9]+$/.test(value);
}

async function resolveEraseDataIdentity(
  userId: `t2_${string}` | undefined,
  normalizedUsername: string | undefined,
  language: SubGoalLanguage,
) {
  let resolvedUserId: string | undefined = userId;
  let resolvedUsername = userId ? undefined : normalizedUsername;
  let identityLookupWarning: string | null = null;

  try {
    if (userId) {
      const user = await reddit.getUserById(userId);
      if (user) {
        resolvedUsername = user.username;
      }
    } else if (resolvedUsername) {
      const user = await reddit.getUserByUsername(resolvedUsername);
      if (user) {
        resolvedUserId = user.id;
        resolvedUsername = user.username;
      }
    }
  } catch (error) {
    logDiagnostic(
      "warn",
      "erase_user_identity_lookup_failed",
      { workflow: "erase_user_data", phase: "identity_lookup" },
      error,
    );
    identityLookupWarning = translate(
      language,
      "moderator.data.identityWarning",
    );
  }
  return { resolvedUserId, resolvedUsername, identityLookupWarning };
}
