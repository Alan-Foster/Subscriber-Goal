import {
  appAccountRecoveryStateKey,
  isRemovalNoticeDelivered,
  updateRecoveryState,
  type RecoveryStatus,
} from "./appAccountRecoveryState";
import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import type { RedditClient, RedisClient } from "../types";
import {
  acceptModeratorInvite,
  ModeratorInviteRejectedError,
} from "../utils/moderatorInviteApi";
import {
  appAccountHealthRetryStateKey,
  checkAppAccountHealth,
} from "./appAccountHealth";
import { getJobRetry } from "../jobs/backoff";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { backgroundLockTtlMs, boundedLockTtlMs } from "../utils/lockTtl";
import {
  type SchedulerLike,
  appAccountInstallationStateKey,
  eventClaimTtlMs,
  normalizeUsername,
  inspectModeratorAccount,
  type ModeratorInspection,
  notificationRetentionMs,
  handleAppAccountModeratorAction as handleModeratorAction,
  type ModeratorActionOptions,
} from "./appAccountModeratorEvents";

export { appAccountRecoveryStateKey } from "./appAccountRecoveryState";

export {
  appAccountInstallationStateKey,
  appAccountRecoveryEventKeyPrefix,
} from "./appAccountModeratorEvents";

export function handleAppAccountModeratorAction(
  options: ModeratorActionOptions,
): Promise<AppAccountRecoveryResult | undefined> {
  return handleModeratorAction(options, {
    scheduleAppAccountRecovery,
    processAppAccountRecovery,
  });
}

export const appAccountRecoveryLockKey = "app_account_recovery_v1_lock";

export const appAccountRecoveryLockTtlMs = boundedLockTtlMs(
  "app_account_recovery",
  backgroundLockTtlMs,
);

export const appAccountRecoveryJobName = "app-account-recovery-job";

export const appAccountRecoveryDelayMs = 60_000;

export const appAccountRecoveryMaxAttempts = 2;

const activeRecoveryBackoff = {
  baseMs: appAccountRecoveryDelayMs,
  maxMs: appAccountRecoveryDelayMs,
  maxAttempts: appAccountRecoveryMaxAttempts,
};

const notificationKeyPrefix = "app_account_recovery_v1_notification";

export type AppAccountRecoveryReason =
  "install" | "upgrade" | "removal" | "reinvite";

export type AppAccountRecoveryJobData = {
  incidentToken: string;
};

export type AppAccountRecoveryResult = {
  status: RecoveryStatus | "not_due" | "stale" | "locked";
  incidentToken?: string;
};

export function buildModeratorRemovalMessage(
  moderatorName: string,
  subredditName: string,
): { subject: string; text: string } {
  const installationUrl = `https://developers.reddit.com/r/${subredditName}/apps/subscriber-goal`;
  return {
    subject: translate(undefined, "outbound.health.removalSubject"),
    text: translate(undefined, "outbound.health.removalBody", {
      moderatorName,
      subredditName,
      installationUrl,
    }),
  };
}

export async function recordLifecycleAndScheduleRecovery({
  redis,
  scheduler,
  lifecycleSource,
  subredditName,
  subredditId,
  language,
  installerUsername,
  nowMs = Date.now(),
}: {
  redis: RedisClient;
  scheduler: SchedulerLike;
  lifecycleSource: "install" | "upgrade";
  subredditName: string;
  subredditId?: string;
  language?: unknown;
  installerUsername?: string;
  nowMs?: number;
}): Promise<string> {
  const installation = await redis.hGetAll(appAccountInstallationStateKey);
  const activeRecovery = await redis.hGetAll(appAccountRecoveryStateKey);
  const latestLifecycleAt = Number(installation.latestLifecycleAt);
  const duplicateInstallDelivery =
    lifecycleSource === "install" &&
    activeRecovery.reason === "install" &&
    (activeRecovery.status === "pending" ||
      activeRecovery.status === "processing") &&
    activeRecovery.subredditName?.toLowerCase() ===
      subredditName.toLowerCase() &&
    Number.isFinite(latestLifecycleAt) &&
    nowMs - latestLifecycleAt <= eventClaimTtlMs;
  const installedAt =
    lifecycleSource === "install"
      ? duplicateInstallDelivery
        ? Number(installation.installedAt) || nowMs
        : nowMs
      : Number(installation.installedAt) || nowMs - appAccountRecoveryDelayMs;
  await redis.hSet(appAccountInstallationStateKey, {
    installedAt: String(installedAt),
    latestLifecycleAt: String(nowMs),
    latestLifecycleSource: lifecycleSource,
    ...(normalizeUsername(installerUsername)
      ? { installerUsername: normalizeUsername(installerUsername)! }
      : {}),
  });
  return scheduleAppAccountRecovery({
    redis,
    scheduler,
    reason: lifecycleSource,
    subredditName,
    ...(subredditId ? { subredditId } : {}),
    ...(typeof language === "string" ? { language } : {}),
    nowMs,
    dueAtMs: nowMs + appAccountRecoveryDelayMs,
    forceNewIncident:
      lifecycleSource === "install" && !duplicateInstallDelivery,
  });
}

export async function scheduleAppAccountRecovery({
  redis,
  scheduler,
  reason,
  subredditName,
  subredditId,
  language,
  removedBy,
  actionedAt,
  forceNewIncident = false,
  nowMs = Date.now(),
  dueAtMs = nowMs + appAccountRecoveryDelayMs,
}: {
  redis: RedisClient;
  scheduler: SchedulerLike;
  reason: AppAccountRecoveryReason;
  subredditName: string;
  subredditId?: string;
  language?: unknown;
  removedBy?: string;
  actionedAt?: string;
  forceNewIncident?: boolean;
  nowMs?: number;
  dueAtMs?: number;
}): Promise<string> {
  const normalizedRemovedBy = normalizeUsername(removedBy);
  const current = await redis.hGetAll(appAccountRecoveryStateKey);
  const preserveRemoval =
    reason === "upgrade" &&
    current.reason === "removal" &&
    (current.status === "pending" || current.status === "processing");
  if (
    current.incidentToken &&
    (preserveRemoval ||
      isDuplicateRecovery(current, {
        reason,
        subredditName,
        normalizedRemovedBy,
        actionedAt,
        forceNewIncident,
      }))
  ) {
    if (!current.schedulerJobId && current.status === "pending") {
      const jobId = await scheduler.runJob({
        name: appAccountRecoveryJobName,
        runAt: new Date(Number(current.dueAt) || dueAtMs),
        data: { incidentToken: current.incidentToken },
      });
      await redis.hSet(appAccountRecoveryStateKey, { schedulerJobId: jobId });
    }
    return current.incidentToken;
  }

  const incidentToken = crypto.randomUUID();
  await redis.del(appAccountHealthRetryStateKey);
  await redis.hSet(appAccountRecoveryStateKey, {
    status: "pending",
    incidentToken,
    reason,
    subredditName,
    subredditId: subredditId ?? "",
    language: typeof language === "string" ? language : "",
    removedBy: normalizedRemovedBy ?? "",
    actionedAt: actionedAt ?? "",
    createdAt: String(nowMs),
    dueAt: String(dueAtMs),
    attempts: "0",
    schedulerJobId: "",
    lastError: "",
    invitationAcceptedAt: "",
    verificationToken: "",
    verificationAttempts: "0",
    nextVerificationAt: "",
    notification: normalizedRemovedBy ? "pending" : "unavailable",
    removalNotice:
      (reason === "upgrade" || reason === "reinvite") &&
      isRemovalNoticeDelivered(current)
        ? "sent"
        : "",
  });
  const jobId = await scheduler.runJob({
    name: appAccountRecoveryJobName,
    runAt: new Date(dueAtMs),
    data: { incidentToken },
  });
  await redis.hSet(appAccountRecoveryStateKey, { schedulerJobId: jobId });
  return incidentToken;
}

function isDuplicateRecovery(
  current: Record<string, string>,
  {
    reason,
    subredditName,
    normalizedRemovedBy,
    actionedAt,
    forceNewIncident,
  }: {
    reason: AppAccountRecoveryReason;
    subredditName: string;
    normalizedRemovedBy: string | undefined;
    actionedAt: string | undefined;
    forceNewIncident: boolean;
  },
): boolean {
  return (
    !forceNewIncident &&
    (current.status === "pending" || current.status === "processing") &&
    current.reason === reason &&
    current.subredditName?.toLowerCase() === subredditName.toLowerCase() &&
    (reason !== "removal" ||
      current.removedBy?.toLowerCase() ===
        normalizedRemovedBy?.toLowerCase()) &&
    (!actionedAt || !current.actionedAt || current.actionedAt === actionedAt)
  );
}

type ActiveRecoveryState = Record<string, string> & {
  incidentToken: string;
  subredditName: string;
  reason: string;
};

type ActiveRecovery = {
  reddit: RedditClient;
  redis: RedisClient;
  scheduler: SchedulerLike;
  activeState: ActiveRecoveryState;
  nowMs: number;
  acceptInvite: (subredditName: string) => Promise<void>;
};

export async function processAppAccountRecovery({
  reddit,
  redis,
  scheduler,
  incidentToken,
  nowMs = Date.now(),
  acceptInvite = acceptModeratorInvite,
  canStart,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  scheduler: SchedulerLike;
  incidentToken: string;
  nowMs?: number;
  acceptInvite?: (subredditName: string) => Promise<void>;
  canStart?: () => boolean;
}): Promise<AppAccountRecoveryResult> {
  const state = await redis.hGetAll(appAccountRecoveryStateKey);
  if (
    state.incidentToken !== incidentToken ||
    !state.subredditName ||
    !state.reason
  ) {
    return { status: "stale" };
  }
  const activeState = state as ActiveRecoveryState;
  if (activeState.status !== "pending" && activeState.status !== "processing") {
    return { status: activeState.status as RecoveryStatus, incidentToken };
  }
  if (nowMs < Number(activeState.dueAt)) {
    return { status: "not_due", incidentToken };
  }

  const lockToken = await acquireRedisLock(
    redis,
    appAccountRecoveryLockKey,
    appAccountRecoveryLockTtlMs,
    { nowMs, token: `${incidentToken}:${crypto.randomUUID()}` },
  );
  if (!lockToken) {
    // #348 (R-S7-02): contention is normal; the incident stays due.
    logAppAccountRecoveryDeferred(incidentToken, "lock_busy");
    return { status: "locked", incidentToken };
  }

  try {
    if (canStart && !canStart()) {
      logAppAccountRecoveryDeferred(incidentToken, "budget_exhausted");
      return { status: "not_due", incidentToken };
    }
    return await recoverAppAccount({
      reddit,
      redis,
      scheduler,
      activeState,
      nowMs,
      acceptInvite,
    });
  } finally {
    await releaseRedisLock(redis, appAccountRecoveryLockKey, lockToken);
  }
}

function logAppAccountRecoveryDeferred(
  incidentToken: string,
  reason: "lock_busy" | "budget_exhausted",
): void {
  logDiagnostic("info", "app_account_recovery_deferred", {
    workflow: "app_account_recovery",
    phase: "claim",
    incidentToken,
    reason,
  });
}

async function exhaustInterruptedRecovery(
  recovery: ActiveRecovery,
  attempts: number,
): Promise<AppAccountRecoveryResult> {
  const { reddit, redis, activeState, nowMs } = recovery;
  const { incidentToken } = activeState;
  // #206 (F-12-3): persist exhausted BEFORE calling checkAppAccountHealth so a
  // timeout or kill inside the health check cannot leave status=processing and
  // restart the endless loop.
  const ended = await updateRecoveryState(redis, activeState, {
    status: "exhausted",
    outcome: "exhausted",
    attempts: String(attempts),
    completedAt: String(nowMs),
    lastError: "Previous recovery run interrupted before completion",
  });
  if (!ended) {
    logRecoveryTransition(
      "info",
      "app_account_recovery_superseded",
      activeState,
      { phase: "exhaust", reason: "state_changed" },
    );
    return { status: "stale", incidentToken };
  }
  const removalNotificationDelivered =
    activeState.notification === "sent" ||
    (activeState.reason === "removal" &&
      Boolean(activeState.removedBy) &&
      (await redis.get(`${notificationKeyPrefix}:${incidentToken}`)) !==
        undefined);
  try {
    if (removalNotificationDelivered)
      await updateRecoveryState(
        redis,
        { ...activeState, status: "exhausted" },
        { notification: "sent" },
      );
    const health = await checkAppAccountHealth({
      reddit,
      redis,
      subredditName: activeState.subredditName,
      ...(activeState.subredditId
        ? { subredditId: activeState.subredditId }
        : {}),
      ...(activeState.language ? { language: activeState.language } : {}),
      notify: !removalNotificationDelivered,
      scheduleUnknownRetry: false,
      nowMs,
    });
    if (health.healthy) {
      logRecoveryTransition(
        "info",
        "app_account_recovery_claim_interrupted",
        activeState,
        { attempts, outcome: "healthy" },
      );
      return { status: "healthy", incidentToken };
    }
  } catch (error) {
    logDiagnostic(
      "warn",
      "app_account_recovery_exhaustion_health_failed",
      {
        workflow: "app_account_recovery",
        incidentToken,
        subredditName: activeState.subredditName,
        attempts,
      },
      error,
    );
  }
  logRecoveryTransition(
    "error",
    "app_account_recovery_exhausted",
    activeState,
    { outcome: "exhausted", attempts, reason: "claim_interrupted" },
  );
  return { status: "exhausted", incidentToken };
}

async function claimRecoveryAttempt(
  recovery: ActiveRecovery,
): Promise<AppAccountRecoveryResult | undefined> {
  const { redis, activeState, nowMs } = recovery;
  const { incidentToken } = activeState;
  if (activeState.status === "processing") {
    // #206 (F-12-3): a prior run was killed after setting status=processing.
    // Count the interrupted claim toward the retry cap so recovery cannot loop.
    const attempts = (parseInt(activeState.attempts || "0", 10) || 0) + 1;
    const retry = getJobRetry(activeRecoveryBackoff, attempts);
    if (retry.exhausted) {
      return exhaustInterruptedRecovery(recovery, attempts);
    }
    if (
      !(await updateRecoveryState(redis, activeState, {
        status: "processing",
        startedAt: String(nowMs),
        attempts: String(attempts),
      }))
    ) {
      return { status: "stale", incidentToken };
    }
    logRecoveryTransition(
      "warn",
      "app_account_recovery_claim_interrupted",
      activeState,
      { attempts },
    );
    activeState.status = "processing";
    activeState.attempts = String(attempts);
    return undefined;
  }
  if (
    !(await updateRecoveryState(redis, activeState, {
      status: "processing",
      startedAt: String(nowMs),
    }))
  ) {
    return { status: "stale", incidentToken };
  }
  activeState.status = "processing";
  return undefined;
}

async function recoverAppAccount(
  recovery: ActiveRecovery,
): Promise<AppAccountRecoveryResult> {
  const { reddit, redis, scheduler, activeState, nowMs } = recovery;
  const earlyResult = await claimRecoveryAttempt(recovery);
  if (earlyResult) return earlyResult;
  const removalNotificationDelivered = await sendRemovalNotificationOnce(
    reddit,
    redis,
    activeState,
    nowMs,
  );

  const inspection = await inspectModeratorAccount(
    reddit,
    activeState.subredditName,
  );
  const outcome = await recordRecoveryInspection(
    recovery,
    inspection,
    removalNotificationDelivered,
  );
  if (outcome) return outcome;
  if (inspection.status === "unknown") {
    return retryOrExhaust({
      reddit,
      redis,
      scheduler,
      state: activeState,
      nowMs,
      error: inspection.error ?? "Moderator membership could not be verified.",
      terminalStatus: "verification_failed",
      suppressHealthNotification: removalNotificationDelivered,
    });
  }
  if (activeState.invitationAcceptedAt) {
    return retryOrExhaust({
      reddit,
      redis,
      scheduler,
      state: activeState,
      nowMs,
      error: inspection.error ?? "Invitation acceptance could not be verified.",
      terminalStatus: "verification_failed",
      suppressHealthNotification: removalNotificationDelivered,
    });
  }

  return acceptAndVerifyRecoveryInvite(recovery, removalNotificationDelivered);
}

async function acceptAndVerifyRecoveryInvite(
  recovery: ActiveRecovery,
  removalNotificationDelivered: boolean,
): Promise<AppAccountRecoveryResult> {
  const { reddit, redis, scheduler, activeState, nowMs, acceptInvite } =
    recovery;
  const { incidentToken } = activeState;
  try {
    await acceptInvite(activeState.subredditName);
    await redis.hSet(appAccountRecoveryStateKey, {
      invitationAcceptedAt: String(nowMs),
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "app_account_invitation_acceptance_failed",
      {
        workflow: "app_account_recovery",
        phase: "scheduled_acceptance",
        subredditName: activeState.subredditName,
      },
      error,
    );
    if (error instanceof ModeratorInviteRejectedError) {
      await recordUnhealthy(
        reddit,
        redis,
        activeState,
        "missing",
        [],
        nowMs,
        error.message,
        removalNotificationDelivered,
      );
      return { status: "missing", incidentToken };
    }
    return retryOrExhaust({
      reddit,
      redis,
      scheduler,
      state: activeState,
      nowMs,
      error: error instanceof Error ? error.message : String(error),
      terminalStatus: "acceptance_failed",
      suppressHealthNotification: removalNotificationDelivered,
    });
  }

  const verified = await inspectModeratorAccount(
    reddit,
    activeState.subredditName,
  );
  const outcome = await recordRecoveryInspection(
    recovery,
    verified,
    removalNotificationDelivered,
  );
  if (outcome) return outcome;
  return retryOrExhaust({
    reddit,
    redis,
    scheduler,
    state: activeState,
    nowMs,
    error: verified.error ?? "Invitation acceptance could not be verified.",
    terminalStatus: "verification_failed",
    suppressHealthNotification: removalNotificationDelivered,
  });
}

async function recordRecoveryInspection(
  { reddit, redis, scheduler, activeState, nowMs }: ActiveRecovery,
  inspection: ModeratorInspection,
  removalNotificationDelivered: boolean,
): Promise<AppAccountRecoveryResult | undefined> {
  const { incidentToken } = activeState;
  if (inspection.status === "healthy") {
    const recorded = await recordHealthy(
      reddit,
      redis,
      activeState,
      inspection.permissions,
      nowMs,
    );
    if (recorded === "stale") return { status: "stale", incidentToken };
    if (recorded === "unverified")
      return retryOrExhaust({
        reddit,
        redis,
        scheduler,
        state: activeState,
        nowMs,
        error: "Permissions could not be verified.",
        terminalStatus: "verification_failed",
        suppressHealthNotification: removalNotificationDelivered,
      });
    return { status: "healthy", incidentToken };
  }
  if (inspection.status === "insufficient_permissions") {
    await recordUnhealthy(
      reddit,
      redis,
      activeState,
      "insufficient_permissions",
      inspection.permissions,
      nowMs,
      "",
      removalNotificationDelivered,
    );
    return { status: "insufficient_permissions", incidentToken };
  }
  return undefined;
}

async function sendRemovalNotificationOnce(
  reddit: RedditClient,
  redis: RedisClient,
  state: Record<string, string> & {
    incidentToken: string;
    subredditName: string;
    reason: string;
  },
  nowMs: number,
): Promise<boolean> {
  if (state.reason !== "removal" || !state.removedBy) return false;
  const key = `${notificationKeyPrefix}:${state.incidentToken}`;
  const notificationClaimToken = crypto.randomUUID();
  await redis.set(key, notificationClaimToken, {
    nx: true,
    expiration: new Date(nowMs + notificationRetentionMs),
  });
  const notificationState = await redis.get(key);
  if (notificationState !== notificationClaimToken) {
    // Treat an existing claim as delivered: the prior worker may have sent the
    // PM before losing execution, and avoiding duplicates is the safer outcome.
    if (notificationState === undefined) return false;
    await updateRecoveryState(redis, state, { notification: "sent" });
    return true;
  }
  try {
    await reddit.sendPrivateMessage({
      to: state.removedBy,
      ...buildModeratorRemovalMessage(state.removedBy, state.subredditName),
    });
    await redis.set(key, "sent", {
      expiration: new Date(nowMs + notificationRetentionMs),
    });
    // Only this removal's record, not one that replaced it meanwhile.
    await updateRecoveryState(redis, state, { notification: "sent" });
    return true;
  } catch (error) {
    await redis.del(key);
    await redis.hSet(appAccountRecoveryStateKey, {
      notification: "failed",
      notificationError: error instanceof Error ? error.message : String(error),
    });
    logDiagnostic(
      "warn",
      "app_account_removal_notification_failed",
      { workflow: "app_account_recovery", subredditName: state.subredditName },
      error,
    );
    return false;
  }
}

async function recordHealthy(
  reddit: RedditClient,
  redis: RedisClient,
  state: Record<string, string> & { subredditName: string },
  permissions: string[],
  nowMs: number,
): Promise<"healthy" | "stale" | "unverified"> {
  const health = await checkAppAccountHealth({
    reddit,
    redis,
    subredditName: state.subredditName,
    ...(state.subredditId ? { subredditId: state.subredditId } : {}),
    ...(state.language ? { language: state.language } : {}),
    notify: false,
    scheduleUnknownRetry: false,
    nowMs,
  });
  if (!health.healthy) return "unverified";
  const updated = await updateRecoveryState(redis, state, {
    status: "healthy",
    completedAt: String(nowMs),
    permissions: permissions.join(","),
    lastError: "",
  });
  return updated ? "healthy" : "stale";
}

async function recordUnhealthy(
  reddit: RedditClient,
  redis: RedisClient,
  state: Record<string, string> & { subredditName: string },
  status: Extract<RecoveryStatus, "missing" | "insufficient_permissions">,
  permissions: string[],
  nowMs: number,
  lastError = "",
  suppressHealthNotification = false,
): Promise<void> {
  const accountIsModerator = status === "insufficient_permissions";
  await checkAppAccountHealth({
    reddit,
    redis,
    subredditName: state.subredditName,
    ...(state.subredditId ? { subredditId: state.subredditId } : {}),
    ...(state.language ? { language: state.language } : {}),
    // A removal PM says nothing about an account that lacks Manage Posts.
    notify: accountIsModerator || !suppressHealthNotification,
    accountIsModerator,
    scheduleUnknownRetry: false,
    nowMs,
  });
  await updateRecoveryState(
    redis,
    { ...state, status: "processing" },
    {
      status,
      completedAt: String(nowMs),
      permissions: permissions.join(","),
      lastError,
    },
  );
}

async function retryOrExhaust({
  reddit,
  redis,
  scheduler,
  state,
  nowMs,
  error,
  terminalStatus,
  suppressHealthNotification = false,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  scheduler: SchedulerLike;
  state: Record<string, string> & {
    incidentToken: string;
    subredditName: string;
  };
  nowMs: number;
  error: string;
  terminalStatus: "acceptance_failed" | "verification_failed";
  suppressHealthNotification?: boolean;
}): Promise<AppAccountRecoveryResult> {
  const attempts = (parseInt(state.attempts || "0", 10) || 0) + 1;
  const retry = getJobRetry(activeRecoveryBackoff, attempts);
  if (!retry.exhausted) {
    const dueAt = nowMs + retry.delayMs;
    const updated = await updateRecoveryState(
      redis,
      { ...state, status: "processing" },
      {
        status: "pending",
        attempts: String(attempts),
        dueAt: String(dueAt),
        lastError: error,
        schedulerJobId: "",
      },
    );
    if (!updated) {
      logRecoveryTransition("info", "app_account_recovery_superseded", state, {
        phase: "retry",
        reason: "state_changed",
      });
      return { status: "stale", incidentToken: state.incidentToken };
    }
    // Sweep 08A (R-W6-06): the saved retry is logged before delivery, so a
    // failed runJob still leaves this line and the pending incident.
    logRecoveryTransition(
      "info",
      "app_account_recovery_retry_scheduled",
      state,
      {
        attempts,
        dueAt,
        pendingOutcome: terminalStatus,
        lastError: error,
      },
    );
    const jobId = await scheduler.runJob({
      name: appAccountRecoveryJobName,
      runAt: new Date(dueAt),
      data: { incidentToken: state.incidentToken },
    });
    await redis.hSet(appAccountRecoveryStateKey, { schedulerJobId: jobId });
    return { status: "pending", incidentToken: state.incidentToken };
  }
  await checkAppAccountHealth({
    reddit,
    redis,
    subredditName: state.subredditName,
    ...(state.subredditId ? { subredditId: state.subredditId } : {}),
    ...(state.language ? { language: state.language } : {}),
    notify: !suppressHealthNotification,
    scheduleUnknownRetry: false,
    nowMs,
  });
  const ended = await updateRecoveryState(
    redis,
    { ...state, status: "processing" },
    {
      status: terminalStatus,
      outcome: terminalStatus,
      attempts: String(attempts),
      completedAt: String(nowMs),
      lastError: error,
    },
  );
  if (!ended) {
    // Nothing was committed: a newer incident owns the state now.
    logRecoveryTransition("info", "app_account_recovery_superseded", state, {
      phase: "exhaust",
      reason: "state_changed",
    });
    return { status: "stale", incidentToken: state.incidentToken };
  }
  logRecoveryTransition("warn", "app_account_recovery_exhausted", state, {
    outcome: terminalStatus,
    attempts,
    lastError: error,
  });
  return { status: terminalStatus, incidentToken: state.incidentToken };
}

function logRecoveryTransition(
  level: "info" | "warn" | "error",
  event: string,
  state: { incidentToken: string; subredditName: string },
  fields: Record<string, string | number>,
): void {
  logDiagnostic(level, event, {
    workflow: "app_account_recovery",
    incidentToken: state.incidentToken,
    subredditName: state.subredditName,
    ...fields,
  });
}
