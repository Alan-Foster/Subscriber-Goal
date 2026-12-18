import { notifications, type EnqueueResponse } from "@devvit/notifications";
import { redis, scheduler } from "@devvit/web/server";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { formatSubscriberCount } from "../../shared/numberFormat";
import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import {
  milestoneNotificationBatchSize,
  milestoneNotificationDailyLimit,
  parseState,
  type MilestoneNotificationPageState,
  type Recipient,
  type StateRedis,
  claimPage,
  saveDecision,
  milestoneNotificationPageKey,
  ownedTransition,
  markContinuationScheduled,
} from "./milestoneNotificationState";
import { milestoneFirstPageJob } from "./milestoneCampaignStart";
import { deferMilestoneNotificationPage } from "./milestoneNotificationDefer";
import {
  type SchedulerClient,
  MILESTONE_NOTIFICATION_DELIVERY_ENABLED,
  milestoneNotificationJobName,
  type MilestoneNotificationCampaignData,
  isMilestoneCampaignEligible,
  milestoneNotificationDeadline,
  milestoneNotificationBatchDelayMs,
} from "./milestoneNotificationCampaign";

export {
  isMilestoneNotificationJob,
  milestoneNotificationBatchSize,
  milestoneNotificationDailyLimit,
  type MilestoneNotificationPageState,
} from "./milestoneNotificationState";

export {
  milestoneNotificationStateRetentionMs,
  milestoneNotificationClaimMs,
  milestoneNotificationRecoveryKey,
  milestoneNotificationPageKey,
} from "./milestoneNotificationState";

export {
  MILESTONE_NOTIFICATION_DELIVERY_ENABLED,
  milestoneNotificationBatchDelayMs,
  milestoneNotificationJobName,
  milestoneNotificationCampaignLifetimeMs,
  type MilestoneNotificationCampaignData,
  milestoneNotificationDeadline,
  isMilestoneCampaignEligible,
} from "./milestoneNotificationCampaign";

export {
  milestoneNotificationRecoveryBatchSize,
  recoverMilestoneNotificationContinuations,
  milestoneRecoveryBackoff,
} from "./milestoneNotificationRecovery";

export const milestoneNotificationDailyBudgetKeyPrefix =
  "milestone_notification_daily_budget_v1";

export const milestoneNotificationDailyBudgetExpirationSeconds =
  3 * 24 * 60 * 60;

export const milestoneNotificationTitle = translate(
  "en",
  "outbound.milestone.title",
);

export const milestoneNotificationBody = translate(
  "en",
  "outbound.milestone.body",
  {
    subredditName: "{{subredditName}}",
    goalText: "{{goalText}}",
  },
);

type NotificationClient = Pick<
  typeof notifications,
  "listOptedInUsers" | "enqueue"
>;

type DailyBudgetClient = Pick<typeof redis.global, "incrBy" | "expire">;

export type MilestoneNotificationBatchResult =
  | { status: "suppressed"; done: true; cursor: "" }
  | {
      status: "duplicate" | "unresolved" | "expired" | "ineligible";
      done: true;
      cursor: string;
    }
  | {
      status: "processed";
      done: boolean;
      cursor: string;
      recipients: number;
      successCount: number;
      failureCount: number;
    };

export const renderMilestoneNotificationCopy = (input: {
  subredditName: string;
  goal: number;
  language?: string;
}): { title: string; body: string; data: Record<string, string> } => {
  const data = {
    subredditName: input.subredditName,
    goalText: formatSubscriberCount(input.goal),
  };
  const title = translate(input.language, "outbound.milestone.title");
  const body = translate(input.language, "outbound.milestone.body", data);
  if (title.length > 60 || body.length > 100)
    throw new Error("Rendered milestone notification copy exceeds limits.");
  return { title, body, data };
};

export async function maybeScheduleMilestoneNotification(
  input: Omit<
    MilestoneNotificationJob,
    "campaign" | "cursor" | "attemptedRecipients"
  >,
  options: {
    deliveryEnabled?: boolean;
    schedulerClient?: SchedulerClient;
  } = {},
): Promise<"scheduled" | "suppressed"> {
  if (!(options.deliveryEnabled ?? MILESTONE_NOTIFICATION_DELIVERY_ENABLED)) {
    logDiagnostic("info", "milestone_notification_suppressed", {
      workflow: "milestone_notification",
      phase: "schedule",
      postId: input.postId,
      reason: "delivery_disabled",
    });
    return "suppressed";
  }
  await (options.schedulerClient ?? scheduler).runJob({
    name: milestoneNotificationJobName,
    data: milestoneFirstPageJob(input.postId, input.completedTime),
    runAt: new Date(),
  });
  logDiagnostic("info", "milestone_notification_scheduled", {
    workflow: "milestone_notification",
    phase: "schedule",
    postId: input.postId,
    completedTime: input.completedTime,
  });
  return "scheduled";
}

type OwnedMilestonePage = {
  stateClient: StateRedis;
  key: string;
  owner: string;
  clock: () => number;
  report: MilestoneBatchReport;
};

/** What a page did, collected as it runs so every way out can be logged. */
type MilestoneBatchReport = {
  reason?: string;
  /** Set while an external or stored result isn't confirmed yet. */
  uncertain?: string | undefined;
  recipients?: number;
  successCount?: number;
  failureCount?: number;
  invalidRecipients?: number;
  omittedRecipients?: number;
  morePages?: boolean;
  errors?: string;
};

type PreparedMilestonePage = {
  state: MilestoneNotificationPageState;
  eligible: Recipient[];
  cursor: string;
};

type FundedMilestonePage = {
  state: MilestoneNotificationPageState;
  recipients: Recipient[];
};

type EnqueuedMilestonePage = {
  state: MilestoneNotificationPageState;
  successCount: number;
  failureCount: number;
};

type MilestoneBatchOptions = {
  deliveryEnabled?: boolean;
  notificationClient?: NotificationClient;
  schedulerClient?: SchedulerClient;
  dailyBudgetClient?: DailyBudgetClient;
  stateClient?: StateRedis;
  now?: () => number;
};

/** Delivers one page and logs one line for it, however it ends (R-W7-09). */
export async function processMilestoneNotificationBatch(
  job: MilestoneNotificationJob,
  campaign: MilestoneNotificationCampaignData,
  options: MilestoneBatchOptions = {},
): Promise<MilestoneNotificationBatchResult> {
  if (!(options.deliveryEnabled ?? MILESTONE_NOTIFICATION_DELIVERY_ENABLED)) {
    logDiagnostic("info", "milestone_notification_suppressed", {
      workflow: "milestone_notification",
      phase: "delivery",
      postId: job.postId,
      reason: "delivery_disabled",
    });
    return { status: "suppressed", done: true, cursor: "" };
  }
  const report: MilestoneBatchReport = {};
  let result: MilestoneNotificationBatchResult;
  try {
    result = await deliverMilestonePage(job, campaign, options, report);
  } catch (error) {
    // The route logs the error itself.
    logMilestoneBatch(job, report.uncertain ? "unresolved" : "failed", report);
    throw error;
  }
  logMilestoneBatch(job, result.status, report, result.done);
  return result;
}

function logMilestoneBatch(
  job: MilestoneNotificationJob,
  status: MilestoneNotificationBatchResult["status"] | "failed",
  { uncertain, reason, ...counts }: MilestoneBatchReport,
  done?: boolean,
): void {
  const stopped = status === "unresolved" || status === "failed";
  const problem =
    stopped ||
    counts.failureCount ||
    counts.errors ||
    reason === "state_invalid";
  const why =
    reason ??
    (stopped ? uncertain : undefined) ??
    (status === "processed"
      ? counts.omittedRecipients
        ? "daily_limit"
        : undefined
      : status === "duplicate" || status === "unresolved"
        ? "claim_lost"
        : undefined);
  logDiagnostic(problem ? "warn" : "info", "milestone_notification_batch", {
    workflow: "milestone_notification",
    phase: "delivery",
    postId: job.postId,
    outcome: status,
    ...(why ? { reason: why } : {}),
    ...(done === undefined ? {} : { done }),
    ...counts,
  });
}

async function deliverMilestonePage(
  job: MilestoneNotificationJob,
  campaign: MilestoneNotificationCampaignData,
  options: MilestoneBatchOptions,
  report: MilestoneBatchReport,
): Promise<MilestoneNotificationBatchResult> {
  const clock = options.now ?? Date.now;
  const now = clock();
  if (!isMilestoneCampaignEligible(job, campaign, now)) {
    return {
      status:
        now >= milestoneNotificationDeadline(job.completedTime)
          ? "expired"
          : "ineligible",
      done: true,
      cursor: job.cursor,
    };
  }
  const stateClient = options.stateClient ?? redis;
  let claimed: Awaited<ReturnType<typeof claimPage>>;
  try {
    claimed = await claimPage(stateClient, job, now);
  } catch (error) {
    await deferPreDeliveryFailure(stateClient, job, options, clock);
    throw error;
  }
  if (claimed === "invalid") {
    report.reason = "state_invalid";
    return stoppedPage("duplicate", job.cursor);
  }
  if (!claimed) {
    return describeUnclaimedPage(stateClient, job, report);
  }
  const owner = claimed.state.owner!;
  const remaining = milestoneNotificationDailyLimit - job.attemptedRecipients;
  if (remaining <= 0) {
    const saved = await saveDecision(stateClient, claimed.key, owner, now, {
      ...claimed.state,
      phase: "terminal",
      continuation: "terminal",
      outcome: "campaign_cap",
      updatedAt: now,
    });
    if (!saved) {
      report.reason = "decision_not_saved";
      return stoppedPage("unresolved", job.cursor);
    }
    report.reason = "campaign_cap";
    return processed(true, job.cursor, report, 0, 0, 0);
  }
  const notificationClient = options.notificationClient ?? notifications;
  const copy = renderMilestoneNotificationCopy(campaign);
  const page = { stateClient, key: claimed.key, owner, clock, report };
  let prepared: PreparedMilestonePage | undefined;
  try {
    prepared = await prepareMilestonePage(
      page,
      notificationClient,
      claimed.state,
      job,
      campaign,
      copy,
      remaining,
    );
  } catch (error) {
    await deferPreDeliveryFailure(stateClient, job, options, clock, {
      key: claimed.key,
      owner,
    });
    throw error;
  }
  if (!prepared) return stoppedPage("duplicate", job.cursor);

  const budget = options.dailyBudgetClient ?? redis.global;
  const funded = await fundMilestonePage(page, budget, prepared);
  if (typeof funded === "string") return stoppedPage(funded, job.cursor);
  report.omittedRecipients =
    (funded.state.reserved ?? funded.recipients.length) -
    funded.recipients.length;
  const refunded = await refundUnusedMilestoneBudget(page, budget, funded);
  if (!refunded) return stoppedPage("unresolved", job.cursor);

  const enqueued = await enqueueMilestonePage(
    page,
    notificationClient,
    refunded,
    funded.recipients,
    copy,
  );
  if (!enqueued) return stoppedPage("duplicate", job.cursor);
  return saveMilestonePageDecision(
    page,
    job,
    prepared,
    funded.recipients,
    enqueued,
    options,
  );
}

async function describeUnclaimedPage(
  stateClient: StateRedis,
  job: MilestoneNotificationJob,
  report: MilestoneBatchReport,
): Promise<MilestoneNotificationBatchResult> {
  const phase = parseState(
    await stateClient.get(milestoneNotificationPageKey(job)),
  )?.phase;
  if (phase) report.reason = `page_${phase}`;
  return {
    status:
      phase === "debit_started" ||
      phase === "refund_started" ||
      phase === "enqueue_started" ||
      phase === "unresolved"
        ? "unresolved"
        : "duplicate",
    done: true,
    cursor: job.cursor,
  };
}

function stoppedPage(
  status: "duplicate" | "unresolved",
  cursor: string,
): MilestoneNotificationBatchResult {
  return { status, done: true, cursor };
}

/**
 * R-W7-12: when a page fails before any debit or send, release our claim (so
 * the deferred retry can re-claim immediately) and defer via the capped path.
 */
async function deferPreDeliveryFailure(
  stateClient: StateRedis,
  job: MilestoneNotificationJob,
  options: MilestoneBatchOptions,
  clock: () => number,
  claim?: { key: string; owner: string },
): Promise<void> {
  const now = clock();
  if (claim) {
    try {
      await ownedTransition(
        stateClient,
        claim.key,
        claim.owner,
        now,
        (old) => ({ ...old, claimUntil: 0, updatedAt: now }),
      );
    } catch (error) {
      logDiagnostic(
        "warn",
        "milestone_notification_claim_release_failed",
        {
          workflow: "milestone_notification",
          phase: "page_deferral",
          postId: job.postId,
        },
        error,
      );
    }
  }
  await deferMilestoneNotificationPage(job, "pre_delivery_failed", {
    redis: stateClient,
    schedulerClient: options.schedulerClient ?? scheduler,
    now,
  });
}

async function prepareMilestonePage(
  pageClaim: OwnedMilestonePage,
  notificationClient: NotificationClient,
  state: MilestoneNotificationPageState,
  job: MilestoneNotificationJob,
  campaign: MilestoneNotificationCampaignData,
  copy: ReturnType<typeof renderMilestoneNotificationCopy>,
  remaining: number,
): Promise<PreparedMilestonePage | undefined> {
  const { stateClient, key, owner, clock, report } = pageClaim;
  if (state.phase !== "claimed") {
    report.morePages = Boolean(state.pageNext);
    return {
      state,
      eligible: state.recipients ?? [],
      cursor: state.pageNext ?? "",
    };
  }
  const page = await notificationClient.listOptedInUsers({
    limit: Math.min(milestoneNotificationBatchSize, remaining),
    ...(job.cursor ? { after: job.cursor } : {}),
  });
  const eligible = page.userIds
    .filter((id): id is `t2_${string}` => /^t2_[\w]+$/.test(id))
    .map((userId) => ({ userId, link: campaign.postId, data: copy.data }));
  const cursor = page.next ?? "";
  // The cursor contains a user ID, so only its presence is reported.
  report.morePages = Boolean(cursor);
  report.invalidRecipients = page.userIds.length - eligible.length;
  const transitionNow = clock();
  const prepared = await ownedTransition(
    stateClient,
    key,
    owner,
    transitionNow,
    (old) => ({
      ...old,
      phase: "prepared",
      recipients: eligible,
      pageNext: cursor,
      updatedAt: transitionNow,
    }),
  );
  if (!prepared) return undefined;
  return { state: prepared, eligible, cursor };
}

async function fundMilestonePage(
  page: OwnedMilestonePage,
  budget: DailyBudgetClient,
  { state, eligible }: PreparedMilestonePage,
): Promise<FundedMilestonePage | "duplicate" | "unresolved"> {
  const { stateClient, key, owner, clock, report } = page;
  if (state.phase === "funded")
    return { state, recipients: state.recipients ?? [] };
  if (!eligible.length) return { state, recipients: eligible };

  const debitNow = clock();
  report.uncertain = "debit_uncertain";
  const budgetKey = `${milestoneNotificationDailyBudgetKeyPrefix}:${new Date(debitNow).toISOString().slice(0, 10)}`;
  const debitStarted = await ownedTransition(
    stateClient,
    key,
    owner,
    debitNow,
    (old) => ({
      ...old,
      phase: "debit_started",
      budgetKey,
      reserved: eligible.length,
      outcome: "debit_outcome_unresolved",
      updatedAt: debitNow,
    }),
  );
  if (!debitStarted) return "duplicate";
  let total: number;
  try {
    total = await budget.incrBy(budgetKey, eligible.length);
  } catch (error) {
    const failedAt = clock();
    await ownedTransition(stateClient, key, owner, failedAt, (old) => ({
      ...old,
      phase: "unresolved",
      outcome: "debit_uncertain",
      updatedAt: failedAt,
    }));
    throw error;
  }
  const recipients = eligible.slice(
    0,
    Math.max(0, milestoneNotificationDailyLimit - (total - eligible.length)),
  );
  const fundedAt = clock();
  const funded = await ownedTransition(
    stateClient,
    key,
    owner,
    fundedAt,
    (old) => ({
      ...old,
      phase: "funded",
      recipients,
      outcome: "debit_confirmed",
      updatedAt: fundedAt,
    }),
  );
  if (!funded) return "unresolved";
  report.uncertain = undefined;
  try {
    await budget.expire(
      budgetKey,
      milestoneNotificationDailyBudgetExpirationSeconds,
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "milestone_notification_budget_ttl_failed",
      { workflow: "milestone_notification", budgetKey },
      error,
    );
  }
  return { state: funded, recipients };
}

async function refundUnusedMilestoneBudget(
  page: OwnedMilestonePage,
  budget: DailyBudgetClient,
  { state, recipients }: FundedMilestonePage,
): Promise<MilestoneNotificationPageState | undefined> {
  const { stateClient, key, owner, clock, report } = page;
  const refund = (state.reserved ?? recipients.length) - recipients.length;
  if (
    state.phase !== "funded" ||
    state.outcome !== "debit_confirmed" ||
    !(refund > 0)
  ) {
    return state;
  }
  const budgetKey = state.budgetKey;
  if (!budgetKey) {
    report.reason = "budget_key_missing";
    return undefined;
  }
  const refundAt = clock();
  report.uncertain = "refund_uncertain";
  const refundStarted = await ownedTransition(
    stateClient,
    key,
    owner,
    refundAt,
    (old) => ({
      ...old,
      phase: "refund_started",
      recipients,
      outcome: "refund_outcome_unresolved",
      updatedAt: refundAt,
    }),
  );
  if (!refundStarted) return undefined;
  try {
    await budget.incrBy(budgetKey, -refund);
  } catch (error) {
    const failedAt = clock();
    await ownedTransition(stateClient, key, owner, failedAt, (old) => ({
      ...old,
      phase: "unresolved",
      outcome: "refund_uncertain",
      updatedAt: failedAt,
    }));
    throw error;
  }
  const refundedAt = clock();
  const refunded = await ownedTransition(
    stateClient,
    key,
    owner,
    refundedAt,
    (old) => ({
      ...old,
      phase: "funded",
      recipients,
      outcome: "refund_confirmed",
      updatedAt: refundedAt,
    }),
  );
  if (refunded) report.uncertain = undefined;
  return refunded;
}

async function enqueueMilestonePage(
  page: OwnedMilestonePage,
  notificationClient: NotificationClient,
  state: MilestoneNotificationPageState,
  recipients: Recipient[],
  copy: ReturnType<typeof renderMilestoneNotificationCopy>,
): Promise<EnqueuedMilestonePage | undefined> {
  const { stateClient, key, owner, clock, report } = page;
  let successCount = 0;
  let failureCount = 0;
  if (recipients.length) {
    const sendAt = clock();
    report.uncertain = "enqueue_uncertain";
    const nextState = await ownedTransition(
      stateClient,
      key,
      owner,
      sendAt,
      (old) => ({
        ...old,
        phase: "enqueue_started",
        recipients,
        outcome: "enqueue_outcome_unresolved",
        updatedAt: sendAt,
      }),
    );
    if (!nextState) return undefined;
    state = nextState;
    report.recipients = recipients.length;
    const result = await notificationClient.enqueue({
      title: copy.title,
      body: copy.body,
      recipients,
    });
    successCount = result.successCount;
    failureCount = result.failureCount;
    // Accepted, but the page stays unresolved until that is stored.
    report.uncertain = "decision_not_saved";
    report.successCount = successCount;
    report.failureCount = failureCount;
    const errors = summarizeEnqueueErrors(result.errors);
    if (errors) report.errors = errors;
  }
  return { state, successCount, failureCount };
}

/** Report only application-owned labels since the SDK messages may contain user IDs. */
function summarizeEnqueueErrors(
  errors: EnqueueResponse["errors"] | undefined,
): string {
  const counts = new Map<string, number>();
  for (const error of Array.isArray(errors) ? errors : []) {
    const message =
      typeof error?.message === "string"
        ? error.message.trim().toLowerCase()
        : "";
    const category = enqueueErrorCategory(message);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => `${count}x ${type}`)
    .join("; ");
}

function enqueueErrorCategory(message: string): string {
  switch (message) {
    case "rate limited":
      return "rate_limited";
    case "not opted in":
      return "not_opted_in";
    default:
      return "unknown";
  }
}

async function saveMilestonePageDecision(
  page: OwnedMilestonePage,
  job: MilestoneNotificationJob,
  { cursor, eligible }: PreparedMilestonePage,
  recipients: Recipient[],
  { state, successCount, failureCount }: EnqueuedMilestonePage,
  options: { schedulerClient?: SchedulerClient },
): Promise<MilestoneNotificationBatchResult> {
  const { stateClient, key, owner, clock, report } = page;
  const attemptedRecipients = job.attemptedRecipients + recipients.length;
  const done =
    !cursor ||
    attemptedRecipients >= milestoneNotificationDailyLimit ||
    recipients.length < (state.reserved ?? eligible.length);
  const child: MilestoneNotificationJob | undefined = done
    ? undefined
    : { ...job, cursor, attemptedRecipients };
  const decisionAt = clock();
  const decision: MilestoneNotificationPageState = {
    ...state,
    phase: recipients.length ? "confirmed" : "terminal",
    successCount,
    failureCount,
    ...(child ? { child } : {}),
    continuation: child ? "pending" : "terminal",
    recoveryAttempts: 0,
    nextRecoveryAt: decisionAt,
    outcome: child ? "page_confirmed_continuation_pending" : "complete",
    updatedAt: decisionAt,
  };
  if (!(await saveDecision(stateClient, key, owner, decisionAt, decision)))
    return stoppedPage("unresolved", job.cursor);
  report.uncertain = undefined;
  if (cursor && attemptedRecipients >= milestoneNotificationDailyLimit)
    report.reason = "campaign_cap";
  if (child) {
    try {
      await (options.schedulerClient ?? scheduler).runJob({
        name: milestoneNotificationJobName,
        data: child,
        runAt: new Date(decisionAt + milestoneNotificationBatchDelayMs),
      });
      await markContinuationScheduled(stateClient, key, clock());
    } catch (error) {
      logDiagnostic(
        "warn",
        "milestone_notification_continuation_pending",
        { workflow: "milestone_notification", postId: job.postId },
        error,
      );
    }
  }
  return processed(
    done,
    cursor,
    report,
    recipients.length,
    successCount,
    failureCount,
  );
}

function processed(
  done: boolean,
  cursor: string,
  report: MilestoneBatchReport,
  recipients: number,
  successCount: number,
  failureCount: number,
): MilestoneNotificationBatchResult {
  Object.assign(report, { recipients, successCount, failureCount });
  return {
    status: "processed",
    done,
    cursor,
    recipients,
    successCount,
    failureCount,
  };
}
