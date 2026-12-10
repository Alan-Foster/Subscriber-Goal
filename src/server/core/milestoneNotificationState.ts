import type { MilestoneNotificationJob } from "../../shared/types/api";
import { isLinkId, type LinkId } from "../types";
import {
  isOptionalString,
  isRecord,
  parseStoredJson,
} from "../utils/runtimeValidation";

export const milestoneNotificationBatchSize = 200;
export const milestoneNotificationDailyLimit = 25_000;

export type Recipient = {
  userId: `t2_${string}`;
  link: LinkId;
  data: Record<string, string>;
};
const pagePhases = [
  "claimed",
  "prepared",
  "debit_started",
  "funded",
  "refund_started",
  "enqueue_started",
  "confirmed",
  "terminal",
  "unresolved",
] as const;
export type PagePhase = (typeof pagePhases)[number];

export type MilestoneNotificationPageState = {
  version: 2;
  job: MilestoneNotificationJob;
  phase: PagePhase;
  owner?: string;
  claimUntil?: number;
  updatedAt: number;
  budgetKey?: string;
  reserved?: number;
  recipients?: Recipient[];
  pageNext?: string;
  successCount?: number;
  failureCount?: number;
  child?: MilestoneNotificationJob;
  continuation?: "pending" | "scheduled" | "terminal";
  recoveryAttempts?: number;
  nextRecoveryAt?: number;
  outcome?: string;
};

export const isMilestoneNotificationJob = (
  value: unknown,
): value is MilestoneNotificationJob => {
  if (!value || typeof value !== "object") return false;
  const job = value as Partial<MilestoneNotificationJob>;
  return (
    job.campaign === "milestone-completed" &&
    typeof job.postId === "string" &&
    isLinkId(job.postId) &&
    typeof job.completedTime === "number" &&
    Number.isSafeInteger(job.completedTime) &&
    job.completedTime > 0 &&
    typeof job.cursor === "string" &&
    typeof job.attemptedRecipients === "number" &&
    Number.isSafeInteger(job.attemptedRecipients) &&
    job.attemptedRecipients >= 0 &&
    job.attemptedRecipients <= milestoneNotificationDailyLimit
  );
};

export function parseState(
  value: string | undefined,
): MilestoneNotificationPageState | undefined {
  return parseStoredJson(
    value,
    isMilestoneNotificationPageState,
    { workflow: "milestone_notification", phase: "state_parse" },
    { event: "milestone_notification_state_invalid", level: "error" },
  );
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isOptionalNumber = (value: unknown): boolean =>
  value === undefined || isFiniteNumber(value);

function isMilestoneRecipient(value: unknown): value is Recipient {
  return (
    isRecord(value) &&
    typeof value.userId === "string" &&
    /^t2_[\w]+$/.test(value.userId) &&
    typeof value.link === "string" &&
    isLinkId(value.link) &&
    isRecord(value.data) &&
    Object.values(value.data).every((field) => typeof field === "string")
  );
}

function hasValidOptionalPageMetadata(state: Record<string, unknown>): boolean {
  return (
    isOptionalString(state.owner) &&
    isOptionalNumber(state.claimUntil) &&
    isOptionalString(state.budgetKey) &&
    isOptionalNumber(state.reserved) &&
    isOptionalString(state.pageNext) &&
    isOptionalNumber(state.successCount) &&
    isOptionalNumber(state.failureCount) &&
    isOptionalNumber(state.recoveryAttempts) &&
    isOptionalNumber(state.nextRecoveryAt) &&
    isOptionalString(state.outcome)
  );
}

function isMilestoneNotificationPageState(
  value: unknown,
): value is MilestoneNotificationPageState {
  return (
    isRecord(value) &&
    value.version === 2 &&
    isMilestoneNotificationJob(value.job) &&
    pagePhases.some((phase) => phase === value.phase) &&
    isFiniteNumber(value.updatedAt) &&
    hasValidOptionalPageMetadata(value) &&
    (value.recipients === undefined ||
      (Array.isArray(value.recipients) &&
        value.recipients.length <= milestoneNotificationBatchSize &&
        value.recipients.every(isMilestoneRecipient))) &&
    (value.child === undefined || isMilestoneNotificationJob(value.child)) &&
    (value.continuation === undefined ||
      value.continuation === "pending" ||
      value.continuation === "scheduled" ||
      value.continuation === "terminal")
  );
}
