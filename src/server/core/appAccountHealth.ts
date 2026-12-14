import {
  appAccountHealthRetryStateKey,
  isActiveHealthRetry,
  readAppAccountHealthRetry,
  scheduleAppAccountHealthRetry,
} from "../data/appAccountHealthRetry";
import {
  appAccountRecoveryStateKey,
  isTerminalRecoveryStatus,
  updateRecoveryState,
} from "./appAccountRecoveryState";
import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import type { RedditClient, RedisClient } from "../types";
import { scheduleHighlightRepair } from "../data/highlightRepair";
import {
  highlightPermissionIncidentKey,
  notifyHighlightPermissionIncident,
} from "../utils/highlightFailureNotifications";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { boundedLockTtlMs, userFacingLockTtlMs } from "../utils/lockTtl";
import { runWatchedTransaction } from "../utils/watchedTransaction";

export const appAccountInstallerKey = "app_account_health_v1_installer";
export const appAccountHealthStateKey = "app_account_health_v1_state";
export const appAccountHealthNotificationLockKey =
  "app_account_health_v1_notification_lock";
const appAccountHealthNotificationLockTtlMs = boundedLockTtlMs(
  "app_account_health_notification",
  userFacingLockTtlMs,
);
export {
  appAccountHealthRetryStateKey,
  appAccountHealthMaxRetryAttempts,
} from "../data/appAccountHealthRetry";
export const subscriberGoalAppUsername = "subscriber-goal";

export type AppAccountHealthStatus = "healthy" | "unhealthy" | "unknown";

export type AppAccountHealthResult = {
  status: AppAccountHealthStatus;
  healthy: boolean;
  appUsername?: string;
  permissions: string[];
  notification:
    | "not_needed"
    | "deduplicated"
    | "modmail"
    | "installer_dm"
    | "failed"
    | "busy";
};

export async function rememberAppInstaller(
  redis: RedisClient,
  installerUsername: string | undefined,
): Promise<void> {
  const normalized = installerUsername?.trim().replace(/^u\//i, "");
  if (normalized) {
    await redis.set(appAccountInstallerKey, normalized);
  }
}

export function buildAppAccountRecoveryMessage(
  subredditName: string,
  language?: unknown,
): {
  subject: string;
  bodyMarkdown: string;
} {
  return {
    subject: translate(language, "outbound.health.subject", { subredditName }),
    bodyMarkdown: translate(language, "outbound.health.body", {
      subredditName,
      appUsername: subscriberGoalAppUsername,
      installationUrl: `https://developers.reddit.com/r/${subredditName}/apps/subscriber-goal`,
    }),
  };
}

type HealthCheck = {
  reddit: RedditClient;
  redis: RedisClient;
  subredditName: string;
  subredditId: string | undefined;
  language: unknown;
  nowMs: number;
};

type ModeratorPermissions = {
  appUsername: string | undefined;
  permissions: string[];
};

export async function checkAppAccountHealth({
  reddit,
  redis,
  subredditName,
  subredditId,
  notify = true,
  scheduleUnknownRetry = true,
  language,
  nowMs = Date.now(),
}: {
  reddit: RedditClient;
  redis: RedisClient;
  subredditName: string;
  subredditId?: string;
  notify?: boolean;
  scheduleUnknownRetry?: boolean;
  language?: unknown;
  nowMs?: number;
}): Promise<AppAccountHealthResult> {
  const recovery = await redis.hGetAll(appAccountRecoveryStateKey);
  const check = { reddit, redis, subredditName, subredditId, language, nowMs };
  const inspection = await inspectAppAccountPermissions(
    check,
    scheduleUnknownRetry,
  );
  if ("status" in inspection) return inspection;
  const { permissions } = inspection;

  const currentRecovery = await redis.hGetAll(appAccountRecoveryStateKey);
  if (
    ["incidentToken", "status", "verificationToken"].some(
      (key) => currentRecovery[key] !== recovery[key],
    )
  ) {
    return supersededHealthCheck(subredditName, "recovery_state_changed");
  }
  const healthy = permissions.includes("all") || permissions.includes("posts");
  if (healthy) return recordHealthyAppAccount(check, inspection, recovery);
  return recordUnhealthyAppAccount(check, inspection, notify);
}

async function inspectAppAccountPermissions(
  { reddit, redis, subredditName, subredditId, language, nowMs }: HealthCheck,
  scheduleUnknownRetry: boolean,
): Promise<ModeratorPermissions | AppAccountHealthResult> {
  let appUsername: string | undefined;
  let permissions: string[] = [];
  try {
    const appUser = await reddit.getAppUser();
    appUsername = appUser?.username;
    if (!appUser) throw new Error("The app account could not be resolved.");
    permissions = await appUser.getModPermissionsForSubreddit(subredditName);
  } catch (error) {
    if (scheduleUnknownRetry) {
      await scheduleHealthRetry(redis, nowMs, {
        subredditName,
        subredditId: subredditId ?? "",
        language: typeof language === "string" ? language : "",
        lastError: error instanceof Error ? error.message : String(error),
      });
    }
    logDiagnostic(
      "warn",
      "app_account_health_check_failed",
      {
        workflow: "app_account_health",
        phase: "permission_lookup",
        subredditName,
      },
      error,
    );
    return {
      status: "unknown",
      healthy: false,
      ...(appUsername ? { appUsername } : {}),
      permissions,
      notification: "not_needed",
    };
  }
  return { appUsername, permissions };
}

// Sweep 08A (R-W6-05): the short retry series ending is logged once, by the
// check whose watched write made the transition. Later failures keep their
// own warning with the attempt count.
async function scheduleHealthRetry(
  redis: RedisClient,
  nowMs: number,
  fields: Parameters<typeof scheduleAppAccountHealthRetry>[2],
): Promise<void> {
  const saved = await scheduleAppAccountHealthRetry(redis, nowMs, fields);
  if (saved.status === "exhausted" && saved.previousStatus !== "exhausted") {
    logDiagnostic("warn", "app_account_health_retry_exhausted", {
      workflow: "app_account_health",
      subredditName: fields.subredditName,
      attempts: saved.attempts,
      nextRunAt: saved.nextRunAt ?? undefined,
      lastError: fields.lastError,
    });
  }
}

function supersededHealthCheck(
  subredditName: string,
  reason: "recovery_state_changed" | "recovery_update_conflict",
): AppAccountHealthResult {
  logDiagnostic("info", "app_account_health_check_superseded", {
    workflow: "app_account_health",
    subredditName,
    reason,
  });
  return {
    status: "unknown",
    healthy: false,
    permissions: [],
    notification: "not_needed",
  };
}

async function recordHealthyAppAccount(
  check: HealthCheck,
  { appUsername, permissions }: ModeratorPermissions,
  recovery: Record<string, string>,
): Promise<AppAccountHealthResult> {
  const { redis, nowMs } = check;
  const restoredRecovery = isTerminalRecoveryStatus(recovery.status);
  if (
    restoredRecovery &&
    !(await updateRecoveryState(redis, recovery, {
      status: "healthy",
      completedAt: String(nowMs),
      permissions: permissions.join(","),
      lastError: "",
    }))
  ) {
    return supersededHealthCheck(
      check.subredditName,
      "recovery_update_conflict",
    );
  }

  const { previousHealth, previousRetry } = await saveHealthyState(
    redis,
    nowMs,
    { appUsername, permissions },
  );
  if (
    restoredRecovery ||
    previousHealth.status === "unhealthy" ||
    isActiveHealthRetry(previousRetry)
  ) {
    // Sweep 08A (R-W6-05): one line for the transition back to healthy.
    logDiagnostic("info", "app_account_health_restored", {
      workflow: "app_account_health",
      subredditName: check.subredditName,
      previousStatus: previousHealth.status || "none",
      previousRetryStatus: previousRetry.status ?? "none",
      previousRetryAttempts: previousRetry.attempts ?? 0,
      recoveryStatus: restoredRecovery ? recovery.status : "none",
    });
    await scheduleHighlightRepair(redis, {
      nowMs,
      delayMs: 0,
      force: true,
      reason: "permissions_restored",
    });
  }
  return {
    status: "healthy",
    healthy: true,
    ...(appUsername ? { appUsername } : {}),
    permissions,
    notification: "not_needed",
  };
}

/**
 * Writes the healthy state under WATCH and returns what it replaced, so of
 * two overlapping checks only the one that made the transition reports it.
 */
async function saveHealthyState(
  redis: RedisClient,
  nowMs: number,
  { appUsername, permissions }: ModeratorPermissions,
) {
  return runWatchedTransaction({
    redis,
    keys: [appAccountHealthStateKey, appAccountHealthRetryStateKey],
    attempts: 3,
    exhaustedError: () => new Error("app_account_health_state_conflict"),
    prepare: async () => {
      const [previousHealth, previousRetry] = await Promise.all([
        redis.hGetAll(appAccountHealthStateKey),
        readAppAccountHealthRetry(redis),
      ]);
      const clearIncident =
        previousHealth.status === "unhealthy" ||
        Boolean(previousRetry.lastError);
      return {
        result: { previousHealth, previousRetry },
        write: async (tx) => {
          await tx.del(appAccountHealthRetryStateKey);
          if (clearIncident) await tx.del(highlightPermissionIncidentKey);
          await tx.hSet(appAccountHealthStateKey, {
            status: "healthy",
            checkedAt: String(nowMs),
            appUsername: appUsername ?? "",
            permissions: permissions.join(","),
            incidentFingerprint: "",
            incidentToken: "",
            notification: "not_needed",
          });
        },
      };
    },
  });
}

async function recordUnhealthyAppAccount(
  check: HealthCheck,
  inspection: ModeratorPermissions,
  notify: boolean,
): Promise<AppAccountHealthResult> {
  const { redis, subredditName, subredditId, nowMs } = check;
  const { appUsername, permissions } = inspection;
  await scheduleHealthRetry(redis, nowMs, {
    subredditName,
    subredditId: subredditId ?? "",
    lastError: "missing_posts_permission",
  });

  let notificationLockToken: string | undefined;
  if (notify) {
    notificationLockToken = await acquireRedisLock(
      redis,
      appAccountHealthNotificationLockKey,
      appAccountHealthNotificationLockTtlMs,
      { nowMs },
    );
    if (!notificationLockToken) {
      logDiagnostic("info", "app_account_health_notification_deferred", {
        workflow: "app_account_health",
        phase: "notification_lock",
        subredditName,
        reason: "lock_busy",
      });
      return {
        status: "unhealthy",
        healthy: false,
        ...(appUsername ? { appUsername } : {}),
        permissions,
        notification: "busy",
      };
    }
  }
  try {
    return await recordHealthIncident(
      check,
      inspection,
      notify,
      notificationLockToken,
    );
  } finally {
    if (notificationLockToken) {
      await releaseRedisLock(
        redis,
        appAccountHealthNotificationLockKey,
        notificationLockToken,
      );
    }
  }
}

async function recordHealthIncident(
  check: HealthCheck,
  { appUsername, permissions }: ModeratorPermissions,
  notify: boolean,
  notificationLockToken: string | undefined,
): Promise<AppAccountHealthResult> {
  const { redis, subredditName, nowMs } = check;
  const fingerprint = "missing_posts";
  const previous = await redis.hGetAll(appAccountHealthStateKey);
  const existingIncident =
    previous.status === "unhealthy" && previous.notification !== "not_needed";
  const shouldNotify =
    notify && (!existingIncident || previous.notification === "notifying");
  let notification: AppAccountHealthResult["notification"] = notify
    ? "failed"
    : "not_needed";

  if (shouldNotify) {
    const incidentToken = notificationLockToken ?? String(nowMs);
    await redis.hSet(appAccountHealthStateKey, {
      status: "unhealthy",
      checkedAt: String(nowMs),
      appUsername: appUsername ?? "",
      permissions: permissions.join(","),
      incidentFingerprint: fingerprint,
      incidentToken,
      ...(existingIncident ? {} : { incidentStartedAt: String(nowMs) }),
      notification: "notifying",
    });
    notification = await sendHealthIncidentNotification(check);
  } else if (notify) {
    notification = "deduplicated";
  }

  const current = await redis.hGetAll(appAccountHealthStateKey);
  const mayFinalize =
    !shouldNotify || current.incidentToken === notificationLockToken;
  // Leave the existing notifying state for the next health retry on contention.
  if (mayFinalize && notification !== "busy")
    await redis.hSet(appAccountHealthStateKey, {
      status: "unhealthy",
      checkedAt: String(nowMs),
      appUsername: appUsername ?? "",
      permissions: permissions.join(","),
      incidentFingerprint: fingerprint,
      ...(notify || !existingIncident ? { notification } : {}),
      ...(existingIncident ? {} : { incidentStartedAt: String(nowMs) }),
    });
  logDiagnostic("warn", "app_account_unhealthy", {
    workflow: "app_account_health",
    phase: "permission_check",
    subredditName,
    username: appUsername,
    category: fingerprint,
    notification,
  });
  return {
    status: "unhealthy",
    healthy: false,
    ...(appUsername ? { appUsername } : {}),
    permissions,
    notification,
  };
}

async function sendHealthIncidentNotification({
  reddit,
  redis,
  subredditName,
  subredditId,
  language,
  nowMs,
}: HealthCheck): Promise<AppAccountHealthResult["notification"]> {
  let notification: AppAccountHealthResult["notification"] = "failed";
  const message = buildAppAccountRecoveryMessage(subredditName, language);
  if (subredditId) {
    try {
      const outcome = await notifyHighlightPermissionIncident(
        redis,
        async () => {
          await reddit.modMail.createModNotification({
            subredditId: subredditId as `t5_${string}`,
            subject: message.subject,
            bodyMarkdown: message.bodyMarkdown,
          });
          return "sent";
        },
        nowMs,
      );
      if (outcome === "busy") return "busy";
      if (outcome === "skipped_duplicate") return "deduplicated";
      if (outcome === "sent") return "modmail";
    } catch (error) {
      logDiagnostic(
        "warn",
        "app_account_health_notification_failed",
        { workflow: "app_account_health", phase: "modmail", subredditName },
        error,
      );
    }
  }
  if (notification === "failed") {
    const installerUsername = await redis.get(appAccountInstallerKey);
    if (installerUsername) {
      try {
        await reddit.sendPrivateMessage({
          to: installerUsername,
          subject: message.subject,
          text: message.bodyMarkdown,
        });
        notification = "installer_dm";
      } catch (error) {
        logDiagnostic(
          "warn",
          "app_account_health_notification_failed",
          {
            workflow: "app_account_health",
            phase: "installer_dm",
            subredditName,
          },
          error,
        );
      }
    }
  }
  return notification;
}
