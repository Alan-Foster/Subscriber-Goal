import { deferMilestoneNotificationPage } from "../core/milestoneNotificationDefer";
import { hasUnreadableStoredGoal } from "../data/storedGoalReadability";
import type { Response, Router } from "express";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import type { LinkId } from "../types";
import { internalRoutes } from "../../shared/routes";
import { onAppChanged } from "../triggers/appChanged";
import { onModAction } from "../triggers/modAction";
import {
  isModActionEvent,
  normalizeModActionEvent,
} from "../triggers/modActionEvent";
import { onPostsUpdaterJob } from "../triggers/scheduler";
import { recordCommunityPostCreated } from "../data/ctaActivity";
import { reddit, redis, scheduler } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import { getSubGoalData } from "../data/subGoalData";
import {
  MILESTONE_NOTIFICATION_DELIVERY_ENABLED,
  isMilestoneNotificationJob,
  milestoneNotificationDeadline,
  processMilestoneNotificationBatch,
} from "../core/milestoneNotifications";
import {
  processAppAccountRecovery,
  type AppAccountRecoveryResult,
} from "../core/appAccountRecovery";
import { isRecord } from "../utils/runtimeValidation";

export function registerInternalSystemRoutes(router: Router): void {
  registerAppInstallRoute(router);
  registerAppUpgradeRoute(router);
  registerModActionRoute(router);
  registerPostCreateRoute(router);
  registerAppAccountRecoveryJobRoute(router);
  registerPostsUpdaterJobRoute(router);
  registerMilestoneNotificationJobRoute(router);
}

function registerAppInstallRoute(router: Router): void {
  router.post(
    internalRoutes.triggers.onAppInstall,
    async (req, res): Promise<void> => {
      const body: unknown = req.body;
      try {
        const installerUsername = getInstallerUsername(body);
        await onAppChanged({
          lifecycleSource: "install",
          ...(installerUsername ? { installerUsername } : {}),
        });
        res.json({ status: "ok" });
      } catch (error) {
        logDiagnostic(
          "error",
          "internal_trigger_failed",
          {
            route: internalRoutes.triggers.onAppInstall,
            workflow: "app_install",
          },
          error,
        );
        res
          .status(503)
          .json({ status: "error", message: "Failed to run install trigger" });
      }
    },
  );
}

function registerAppUpgradeRoute(router: Router): void {
  router.post(
    internalRoutes.triggers.onAppUpgrade,
    async (req, res): Promise<void> => {
      const body: unknown = req.body;
      try {
        const installerUsername = getInstallerUsername(body);
        await onAppChanged({
          lifecycleSource: "upgrade",
          ...(installerUsername ? { installerUsername } : {}),
        });
        res.json({ status: "ok" });
      } catch (error) {
        logDiagnostic(
          "error",
          "internal_trigger_failed",
          {
            route: internalRoutes.triggers.onAppUpgrade,
            workflow: "app_upgrade",
          },
          error,
        );
        res
          .status(503)
          .json({ status: "error", message: "Failed to run upgrade trigger" });
      }
    },
  );
}

function registerModActionRoute(router: Router): void {
  router.post(
    internalRoutes.triggers.onModAction,
    async (req, res): Promise<void> => {
      const body: unknown = req.body;
      const modAction = normalizeModActionEvent(
        isRecord(body) && "modAction" in body ? body.modAction : body,
      );
      if (!isModActionEvent(modAction)) {
        logDiagnostic("error", "internal_trigger_failed", {
          route: internalRoutes.triggers.onModAction,
          workflow: "mod_action",
          phase: "validation",
          status: 400,
        });
        res.status(400).json({
          status: "error",
          message: "Invalid mod action event.",
        });
        return;
      }
      try {
        await onModAction(modAction);
        res.json({ status: "ok" });
      } catch (error) {
        logDiagnostic(
          "error",
          "internal_trigger_failed",
          {
            route: internalRoutes.triggers.onModAction,
            workflow: "mod_action",
          },
          error,
        );
        res
          .status(503)
          .json({ status: "error", message: "Failed to handle mod action" });
      }
    },
  );
}

function registerPostCreateRoute(router: Router): void {
  router.post(
    internalRoutes.triggers.onPostCreate,
    async (req, res): Promise<void> => {
      const body: unknown = req.body;
      const post = isRecord(body) ? (body.post ?? body) : body;
      try {
        if (!isRecord(post) || typeof post.id !== "string") {
          logDiagnostic("warn", "internal_trigger_payload_invalid", {
            route: internalRoutes.triggers.onPostCreate,
            workflow: "post_create",
            phase: "validation",
            status: 400,
            payloadKeys: isRecord(body)
              ? Object.keys(body).slice(0, 10).join(",")
              : typeof body,
            record: "R-S9-09",
          });
          res.status(400).json({
            status: "error",
            message: "Post ID is required.",
          });
          return;
        }
        await recordCommunityPostCreated(redis, post.id, post.createdAt);
        res.json({ status: "ok" });
      } catch (error) {
        logDiagnostic(
          "error",
          "internal_trigger_failed",
          {
            route: internalRoutes.triggers.onPostCreate,
            workflow: "post_create",
          },
          error,
        );
        res.status(503).json({
          status: "error",
          message: "Failed to record post creation",
        });
      }
    },
  );
}

function registerAppAccountRecoveryJobRoute(router: Router): void {
  router.post(
    internalRoutes.scheduler.appAccountRecoveryJob,
    async (req, res): Promise<void> => {
      const payload = getSchedulerPayload(req.body);
      if (!isRecord(payload) || typeof payload.incidentToken !== "string") {
        logDiagnostic("warn", "scheduler_payload_invalid", {
          route: internalRoutes.scheduler.appAccountRecoveryJob,
          workflow: "app_account_recovery",
          phase: "validation",
          status: 400,
        });
        res.status(400).json({
          status: "error",
          message: "Recovery incident token is required.",
        });
        return;
      }
      try {
        const result = await processAppAccountRecovery({
          reddit,
          redis,
          scheduler,
          incidentToken: payload.incidentToken,
        });
        logRecoveryJobResult(result);
        res.json(result);
      } catch (error) {
        logDiagnostic(
          "error",
          "scheduler_route_failed",
          {
            route: internalRoutes.scheduler.appAccountRecoveryJob,
            workflow: "app_account_recovery",
          },
          error,
        );
        res.status(503).json({
          status: "error",
          message: "Failed to process app-account recovery",
        });
      }
    },
  );
}

// One line per recovery job run (R-W6-06). The statuses that end an incident
// without restoring the account are warnings; 08A owns the transitions.
const recoveryJobWarnStatuses = new Set<AppAccountRecoveryResult["status"]>([
  "missing",
  "acceptance_failed",
  "verification_failed",
  "exhausted",
]);

function logRecoveryJobResult(result: AppAccountRecoveryResult): void {
  logDiagnostic(
    recoveryJobWarnStatuses.has(result.status) ? "warn" : "info",
    "app_account_recovery_job_result",
    {
      route: internalRoutes.scheduler.appAccountRecoveryJob,
      workflow: "app_account_recovery",
      outcome: result.status,
    },
  );
}

function registerPostsUpdaterJobRoute(router: Router): void {
  router.post(
    internalRoutes.scheduler.postsUpdaterJob,
    async (_req, res): Promise<void> => {
      try {
        await onPostsUpdaterJob();
        res.json({ status: "ok" });
      } catch (error) {
        logDiagnostic(
          "error",
          "scheduler_route_failed",
          {
            route: internalRoutes.scheduler.postsUpdaterJob,
            workflow: "posts_updater",
          },
          error,
        );
        res
          .status(503)
          .json({ status: "error", message: "Failed to run scheduler job" });
      }
    },
  );
}

function registerMilestoneNotificationJobRoute(router: Router): void {
  router.post(
    internalRoutes.scheduler.milestoneNotificationJob,
    async (req, res): Promise<void> => {
      const payload = getSchedulerPayload(req.body);
      if (!isMilestoneNotificationJob(payload)) {
        logDiagnostic("warn", "scheduler_payload_invalid", {
          route: internalRoutes.scheduler.milestoneNotificationJob,
          workflow: "milestone_notification",
          phase: "validation",
          reason: "invalid_payload",
          status: 400,
        });
        res.status(400).json({
          status: "error",
          message: "Invalid milestone notification job payload.",
        });
        return;
      }
      try {
        if (!MILESTONE_NOTIFICATION_DELIVERY_ENABLED) {
          const result = await processMilestoneNotificationBatch(
            payload,
            {
              postId: payload.postId,
              completedTime: payload.completedTime,
              subredditName: "suppressed",
              goal: 1,
            },
            { deliveryEnabled: false },
          );
          res.json(result);
          return;
        }

        if (
          Date.now() >= milestoneNotificationDeadline(payload.completedTime)
        ) {
          logMilestoneRouteOutcome(payload.postId, "rejected", "expired");
          res.status(410).json({
            status: "error",
            message: "Milestone notification campaign has expired.",
          });
          return;
        }

        const campaign = await readMilestoneCampaign(payload.postId);
        if (campaign.status === "unknown") {
          await deferMilestoneRoute(payload, campaign.reason, res);
          return;
        }
        const { subGoalData, subreddit } = campaign;
        if (
          !subGoalData.completedTime ||
          subGoalData.completedTime !== payload.completedTime ||
          subGoalData.goal <= 0
        ) {
          logMilestoneRouteOutcome(payload.postId, "rejected", "goal_mismatch");
          res.status(409).json({
            status: "error",
            message: "Milestone campaign no longer matches goal state.",
          });
          return;
        }
        logMilestoneRouteOutcome(payload.postId, "acted", "campaign_confirmed");
        const result = await processMilestoneNotificationBatch(payload, {
          postId: payload.postId,
          completedTime: payload.completedTime,
          subredditName: subGoalData.subredditDisplayName ?? subreddit.name,
          goal: subGoalData.goal,
          language: subGoalData.language,
        });
        res.json(result);
      } catch (error) {
        logDiagnostic(
          "error",
          "scheduler_route_failed",
          {
            route: internalRoutes.scheduler.milestoneNotificationJob,
            workflow: "milestone_notification",
          },
          error,
        );
        res.status(503).json({
          status: "error",
          message: "Failed to process milestone notification batch",
        });
      }
    },
  );
}

// A failed or unparseable goal read is unknown, not "campaign gone" (03B,
// R-W7-11). Only a readable mismatch or expiry rejects the page.
async function readMilestoneCampaign(postId: LinkId): Promise<
  | {
      status: "known";
      subGoalData: Awaited<ReturnType<typeof getSubGoalData>>;
      subreddit: Awaited<ReturnType<typeof reddit.getCurrentSubreddit>>;
    }
  | { status: "unknown"; reason: string }
> {
  try {
    const [subGoalData, subreddit] = await Promise.all([
      getSubGoalData(redis, postId),
      reddit.getCurrentSubreddit(),
    ]);
    if (await hasUnreadableStoredGoal(redis, postId, subGoalData))
      return { status: "unknown", reason: "goal_unreadable" };
    return { status: "known", subGoalData, subreddit };
  } catch (error) {
    logDiagnostic(
      "warn",
      "milestone_notification_campaign_read_failed",
      { workflow: "milestone_notification", phase: "campaign_read", postId },
      error,
    );
    return { status: "unknown", reason: "campaign_read_failed" };
  }
}

async function deferMilestoneRoute(
  payload: MilestoneNotificationJob,
  reason: string,
  res: Response,
): Promise<void> {
  const deferral = await deferMilestoneNotificationPage(payload, reason, {
    redis,
    schedulerClient: scheduler,
    now: Date.now(),
  });
  logMilestoneRouteOutcome(payload.postId, "deferred", reason, deferral.status);
  res.status(503).json({
    status: "error",
    message: `Milestone notification page deferred: ${reason} (${deferral.status}).`,
  });
}

function logMilestoneRouteOutcome(
  postId: string,
  outcome: "acted" | "deferred" | "rejected",
  reason: string,
  deferral?: string,
): void {
  logDiagnostic(
    outcome === "acted" ? "info" : "warn",
    "milestone_notification_route_outcome",
    {
      workflow: "milestone_notification",
      route: internalRoutes.scheduler.milestoneNotificationJob,
      postId,
      outcome,
      reason,
      ...(deferral ? { deferral } : {}),
    },
  );
}

function getSchedulerPayload(body: unknown): unknown {
  return isRecord(body) ? (body.data ?? body) : body;
}

function getInstallerUsername(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const candidates = [
    body,
    body.event,
    body.data,
    body.appInstall,
    body.appUpgrade,
  ];
  for (const candidate of candidates) {
    if (
      !candidate ||
      typeof candidate !== "object" ||
      !("installer" in candidate)
    ) {
      continue;
    }
    const installer = candidate.installer;
    if (installer && typeof installer === "object" && "name" in installer) {
      return typeof installer.name === "string" ? installer.name : undefined;
    }
  }
  return undefined;
}
