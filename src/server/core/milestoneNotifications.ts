import { notifications } from "@devvit/notifications";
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

export async function processMilestoneNotificationBatch(
  job: MilestoneNotificationJob,
  campaign: MilestoneNotificationCampaignData,
  options: {
    deliveryEnabled?: boolean;
    notificationClient?: NotificationClient;
    schedulerClient?: SchedulerClient;
    dailyBudgetClient?: DailyBudgetClient;
    stateClient?: StateRedis;
    now?: () => number;
  } = {},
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
  const claimed = await claimPage(stateClient, job, now);
  if (claimed === "invalid") return stoppedPage("duplicate", job.cursor);
  if (!claimed) {
    return describeUnclaimedPage(stateClient, job);
  }
  const owner = claimed.state.owner!;
  const remaining = milestoneNotificationDailyLimit - job.attemptedRecipients;
  if (remaining <= 0) {
    await saveDecision(stateClient, claimed.key, owner, now, {
      ...claimed.state,
      phase: "terminal",
      continuation: "terminal",
      outcome: "campaign_cap",
      updatedAt: now,
    });
    return processed(true, job.cursor, 0, 0, 0);
  }
  const notificationClient = options.notificationClient ?? notifications;
  const copy = renderMilestoneNotificationCopy(campaign);
  const page = { stateClient, key: claimed.key, owner, clock };
  const prepared = await prepareMilestonePage(
    page,
    notificationClient,
    claimed.state,
    job,
    campaign,
    copy,
    remaining,
  );
  if (!prepared) return stoppedPage("duplicate", job.cursor);

  const budget = options.dailyBudgetClient ?? redis.global;
  const funded = await fundMilestonePage(page, budget, prepared);
  if (typeof funded === "string") return stoppedPage(funded, job.cursor);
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
): Promise<MilestoneNotificationBatchResult> {
  const phase = parseState(
    await stateClient.get(milestoneNotificationPageKey(job)),
  )?.phase;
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

async function prepareMilestonePage(
  pageClaim: OwnedMilestonePage,
  notificationClient: NotificationClient,
  state: MilestoneNotificationPageState,
  job: MilestoneNotificationJob,
  campaign: MilestoneNotificationCampaignData,
  copy: ReturnType<typeof renderMilestoneNotificationCopy>,
  remaining: number,
): Promise<PreparedMilestonePage | undefined> {
  const { stateClient, key, owner, clock } = pageClaim;
  if (state.phase !== "claimed") {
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
  const { stateClient, key, owner, clock } = page;
  if (state.phase === "funded")
    return { state, recipients: state.recipients ?? [] };
  if (!eligible.length) return { state, recipients: eligible };

  const debitNow = clock();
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
  const { stateClient, key, owner, clock } = page;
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
    return undefined;
  }
  const refundAt = clock();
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
  return ownedTransition(stateClient, key, owner, refundedAt, (old) => ({
    ...old,
    phase: "funded",
    recipients,
    outcome: "refund_confirmed",
    updatedAt: refundedAt,
  }));
}

async function enqueueMilestonePage(
  page: OwnedMilestonePage,
  notificationClient: NotificationClient,
  state: MilestoneNotificationPageState,
  recipients: Recipient[],
  copy: ReturnType<typeof renderMilestoneNotificationCopy>,
): Promise<EnqueuedMilestonePage | undefined> {
  const { stateClient, key, owner, clock } = page;
  let successCount = 0;
  let failureCount = 0;
  if (recipients.length) {
    const sendAt = clock();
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
    const result = await notificationClient.enqueue({
      title: copy.title,
      body: copy.body,
      recipients,
    });
    successCount = result.successCount;
    failureCount = result.failureCount;
  }
  return { state, successCount, failureCount };
}

async function saveMilestonePageDecision(
  page: OwnedMilestonePage,
  job: MilestoneNotificationJob,
  { cursor, eligible }: PreparedMilestonePage,
  recipients: Recipient[],
  { state, successCount, failureCount }: EnqueuedMilestonePage,
  options: { schedulerClient?: SchedulerClient },
): Promise<MilestoneNotificationBatchResult> {
  const { stateClient, key, owner, clock } = page;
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
  return processed(done, cursor, recipients.length, successCount, failureCount);
}

function processed(
  done: boolean,
  cursor: string,
  recipients: number,
  successCount: number,
  failureCount: number,
): MilestoneNotificationBatchResult {
  return {
    status: "processed",
    done,
    cursor,
    recipients,
    successCount,
    failureCount,
  };
}
