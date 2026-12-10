import {
  appAccountRecoveryStateKey,
  toRecoveryResultStatus,
} from "./appAccountRecoveryState";
import { logDiagnostic } from "../../shared/diagnostics";
import type { RedditClient, RedisClient } from "../types";
import { acceptModeratorInvite } from "../utils/moderatorInviteApi";
import { isPrivateSubredditAccessError } from "../utils/redditPermissionErrors";
import {
  checkAppAccountHealth,
  subscriberGoalAppUsername,
} from "./appAccountHealth";
import type {
  AppAccountRecoveryJobData,
  AppAccountRecoveryResult,
  scheduleAppAccountRecovery,
  processAppAccountRecovery,
} from "./appAccountRecovery";

type RecoveryActions = {
  scheduleAppAccountRecovery: typeof scheduleAppAccountRecovery;
  processAppAccountRecovery: typeof processAppAccountRecovery;
};

export const appAccountInstallationStateKey =
  "app_account_recovery_v1_installation";

export const appAccountRecoveryEventKeyPrefix = "app_account_recovery_v1_event";

export const notificationRetentionMs = 90 * 24 * 60 * 60 * 1000;

export const eventClaimTtlMs = 5 * 60 * 1000;

export type SchedulerLike = {
  runJob(options: {
    name: string;
    runAt: Date;
    data: AppAccountRecoveryJobData;
  }): Promise<string>;
};

export type ModeratorInspection = {
  status:
    | "healthy"
    | "missing"
    | "insufficient_permissions"
    | "inaccessible"
    | "unknown";
  permissions: string[];
  error?: string;
};

export const normalizeUsername = (
  value: string | undefined,
): string | undefined => {
  const normalized = value?.trim().replace(/^u\//i, "");
  return normalized || undefined;
};

export type ModeratorActionOptions = {
  reddit: RedditClient;
  redis: RedisClient;
  scheduler: SchedulerLike;
  action: string;
  moderatorName?: string;
  actionedAt?: string;
  subredditName: string;
  subredditId?: string;
  language?: unknown;
  nowMs?: number;
  acceptInvite?: (subredditName: string) => Promise<void>;
};

type ModeratorInviteEvent = {
  reddit: RedditClient;
  redis: RedisClient;
  scheduler: SchedulerLike;
  subredditName: string;
  subredditId: string | undefined;
  language: unknown;
  nowMs: number;
  acceptInvite: (subredditName: string) => Promise<void>;
  eventClaim: ModeratorEventClaim | undefined;
};

export async function handleAppAccountModeratorAction(
  {
    reddit,
    redis,
    scheduler,
    action,
    moderatorName,
    actionedAt,
    subredditName,
    subredditId,
    language,
    nowMs = Date.now(),
    acceptInvite = acceptModeratorInvite,
  }: ModeratorActionOptions,
  recovery: RecoveryActions,
): Promise<AppAccountRecoveryResult | undefined> {
  const eventClaim = actionedAt
    ? await claimModeratorEvent(
        redis,
        action,
        subredditName,
        moderatorName,
        actionedAt,
        nowMs,
      )
    : undefined;
  if (actionedAt && !eventClaim) {
    const state = await redis.hGetAll(appAccountRecoveryStateKey);
    return state.incidentToken
      ? {
          status: toRecoveryResultStatus(state.status),
          incidentToken: state.incidentToken,
        }
      : { status: "stale" };
  }

  if (action === "removemoderator") {
    const incidentToken = await recovery.scheduleAppAccountRecovery({
      redis,
      scheduler,
      reason: "removal",
      subredditName,
      ...(subredditId ? { subredditId } : {}),
      ...(typeof language === "string" ? { language } : {}),
      ...(moderatorName ? { removedBy: moderatorName } : {}),
      ...(actionedAt ? { actionedAt } : {}),
      nowMs,
    });
    await completeModeratorEvent(redis, eventClaim, incidentToken, nowMs);
    return { status: "pending", incidentToken };
  }

  if (action === "invitemoderator") {
    return handleModeratorInviteEvent(
      {
        reddit,
        redis,
        scheduler,
        subredditName,
        subredditId,
        language,
        nowMs,
        acceptInvite,
        eventClaim,
      },
      recovery,
    );
  }

  await checkAppAccountHealth({
    reddit,
    redis,
    subredditName,
    ...(subredditId ? { subredditId } : {}),
    ...(typeof language === "string" ? { language } : {}),
  });
  await completeModeratorEvent(redis, eventClaim, "handled", nowMs);
  return undefined;
}

async function handleModeratorInviteEvent(
  event: ModeratorInviteEvent,
  { scheduleAppAccountRecovery, processAppAccountRecovery }: RecoveryActions,
): Promise<AppAccountRecoveryResult> {
  const {
    reddit,
    redis,
    scheduler,
    subredditName,
    subredditId,
    language,
    nowMs,
    acceptInvite,
    eventClaim,
  } = event;
  const installation = await redis.hGetAll(appAccountInstallationStateKey);
  const installedAt = Number(installation.installedAt);
  if (Number.isFinite(installedAt) && nowMs < installedAt + 60_000) {
    await completeModeratorEvent(redis, eventClaim, "handled", nowMs);
    return { status: "not_due" };
  }
  const activeRecovery = await redis.hGetAll(appAccountRecoveryStateKey);
  if (
    activeRecovery.reason === "removal" &&
    activeRecovery.status === "pending" &&
    activeRecovery.incidentToken &&
    activeRecovery.subredditName
  ) {
    return handleInviteDuringRemoval(event, activeRecovery.incidentToken);
  }
  const incidentToken = await scheduleAppAccountRecovery({
    redis,
    scheduler,
    reason: "reinvite",
    subredditName,
    ...(subredditId ? { subredditId } : {}),
    ...(typeof language === "string" ? { language } : {}),
    nowMs,
    dueAtMs: nowMs,
  });
  const result = await processAppAccountRecovery({
    reddit,
    redis,
    scheduler,
    incidentToken,
    nowMs,
    acceptInvite,
  });
  await completeModeratorEvent(redis, eventClaim, incidentToken, nowMs);
  return result;
}

async function handleInviteDuringRemoval(
  {
    reddit,
    redis,
    subredditName,
    subredditId,
    language,
    nowMs,
    acceptInvite,
    eventClaim,
  }: ModeratorInviteEvent,
  incidentToken: string,
): Promise<AppAccountRecoveryResult> {
  const inspection = await inspectModeratorAccount(reddit, subredditName);
  if (inspection.status === "missing" || inspection.status === "inaccessible") {
    try {
      await acceptInvite(subredditName);
      await redis.hSet(appAccountRecoveryStateKey, {
        invitationAcceptedAt: String(nowMs),
      });
    } catch (error) {
      logDiagnostic(
        "warn",
        "app_account_invitation_acceptance_failed",
        {
          workflow: "app_account_recovery",
          phase: "reinvite_event",
          subredditName,
        },
        error,
      );
      await redis.hSet(appAccountRecoveryStateKey, {
        lastError: error instanceof Error ? error.message : String(error),
      });
      const result: AppAccountRecoveryResult = {
        status: "pending",
        incidentToken,
      };
      await completeModeratorEvent(redis, eventClaim, incidentToken, nowMs);
      return result;
    }
  }
  const verified =
    inspection.status === "missing" || inspection.status === "inaccessible"
      ? await inspectModeratorAccount(reddit, subredditName)
      : inspection;
  if (verified.status === "healthy") {
    await checkAppAccountHealth({
      reddit,
      redis,
      subredditName,
      ...(subredditId ? { subredditId } : {}),
      ...(typeof language === "string" ? { language } : {}),
      notify: false,
      scheduleUnknownRetry: false,
      nowMs,
    });
    await redis.hSet(appAccountRecoveryStateKey, {
      recoveredAt: String(nowMs),
      permissions: verified.permissions.join(","),
      lastError: "",
    });
    const result: AppAccountRecoveryResult = {
      status: "healthy",
      incidentToken,
    };
    await completeModeratorEvent(redis, eventClaim, incidentToken, nowMs);
    return result;
  }
  const result: AppAccountRecoveryResult = {
    status: "pending",
    incidentToken,
  };
  await completeModeratorEvent(redis, eventClaim, incidentToken, nowMs);
  return result;
}

type ModeratorEventClaim = { key: string; token: string };

async function claimModeratorEvent(
  redis: RedisClient,
  action: string,
  subredditName: string,
  moderatorName: string | undefined,
  actionedAt: string,
  nowMs: number,
): Promise<ModeratorEventClaim | undefined> {
  const fingerprint = [
    action.toLowerCase(),
    subredditName.toLowerCase(),
    normalizeUsername(moderatorName)?.toLowerCase() ?? "masked",
    actionedAt,
  ]
    .map(encodeURIComponent)
    .join(":");
  const key = `${appAccountRecoveryEventKeyPrefix}:${fingerprint}`;
  const token = crypto.randomUUID();
  await redis.set(key, token, {
    nx: true,
    expiration: new Date(nowMs + eventClaimTtlMs),
  });
  return (await redis.get(key)) === token ? { key, token } : undefined;
}

async function completeModeratorEvent(
  redis: RedisClient,
  claim: ModeratorEventClaim | undefined,
  outcome: string,
  nowMs: number,
): Promise<void> {
  if (!claim || (await redis.get(claim.key)) !== claim.token) return;
  await redis.set(claim.key, outcome, {
    expiration: new Date(nowMs + notificationRetentionMs),
  });
}

export async function inspectModeratorAccount(
  reddit: RedditClient,
  subredditName: string,
): Promise<ModeratorInspection> {
  try {
    const appUser = await reddit.getAppUser();
    if (!appUser) throw new Error("The app account could not be resolved.");
    const username =
      normalizeUsername(appUser.username) ?? subscriberGoalAppUsername;
    const moderators = await reddit
      .getModerators({ subredditName, username, limit: 1 })
      .get(1);
    const moderator = moderators.find(
      (candidate) =>
        candidate.username.toLowerCase() === username.toLowerCase(),
    );
    if (!moderator) return { status: "missing", permissions: [] };
    const permissions =
      await appUser.getModPermissionsForSubreddit(subredditName);
    return {
      status:
        permissions.includes("all") || permissions.includes("posts")
          ? "healthy"
          : "insufficient_permissions",
      permissions,
    };
  } catch (error) {
    logDiagnostic(
      "warn",
      "app_account_membership_inspection_failed",
      {
        workflow: "app_account_recovery",
        phase: "membership_inspection",
        subredditName,
      },
      error,
    );
    return {
      status: isPrivateSubredditAccessError(error) ? "inaccessible" : "unknown",
      permissions: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
