import type { redis } from "@devvit/web/server";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import { execWatchedTransaction } from "../utils/watchedTransaction";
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
  "deferred",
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
  deferralCounted?: true;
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
    (state.deferralCounted === undefined || state.deferralCounted === true) &&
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

export const milestoneNotificationStateRetentionMs = 14 * 86_400_000;

export const milestoneNotificationClaimMs = 60_000;

export const milestoneNotificationRecoveryKey =
  "milestone_notification_continuations_v2";

export type StateRedis = Pick<
  typeof redis,
  "get" | "set" | "watch" | "zAdd" | "zRange" | "zRem"
>;

// Local Redis is installation-scoped, making installation an implicit identity component.
export const milestoneNotificationPageKey = (
  job: MilestoneNotificationJob,
): string =>
  `milestone_notification_page_v2:${job.postId}:${job.completedTime}:${encodeURIComponent(job.cursor)}`;

// Deferred jobs have a separate recovery record so the delivery page and its
// own pending continuation keep their original keys.
const deferredPageKeyPrefix = "milestone_notification_deferred_page_v1:";
export const deferredMilestonePageKey = (
  job: MilestoneNotificationJob,
): string => deferredPageKeyPrefix + milestoneNotificationPageKey(job);
export const isDeferredMilestonePageKey = (key: string): boolean =>
  key.startsWith(deferredPageKeyPrefix);

export const milestoneNotificationPageDeferKeyPrefix =
  "milestone_notification_page_defer_v1";
export const milestoneNotificationPageDeferMaxAttempts = 12;
export const milestonePageDeferralCounterKey = (
  job: MilestoneNotificationJob,
): string =>
  milestoneNotificationPageDeferKeyPrefix +
  ":" +
  milestoneNotificationPageKey(job);

// The count and its expiry are written together, so the key never outlives
// the page state it belongs to (#344).
export async function countMilestonePageDeferral(
  redis: Pick<StateRedis, "watch">,
  job: MilestoneNotificationJob,
  now: number,
): Promise<number> {
  const key = milestonePageDeferralCounterKey(job);
  const ttlSeconds = Math.max(
    1,
    Math.ceil(
      (job.completedTime + milestoneNotificationStateRetentionMs - now) / 1000,
    ),
  );
  const tx = await redis.watch();
  await tx.multi();
  await tx.incrBy(key, 1);
  await tx.expire(key, ttlSeconds);
  const results: unknown[] = await execWatchedTransaction(tx);
  const attempts = Number(results[0]);
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    throw new Error("Milestone deferral count was not written.");
  return attempts;
}

export const stateExpiration = (job: MilestoneNotificationJob): Date =>
  new Date(job.completedTime + milestoneNotificationStateRetentionMs);

async function replaceState(
  client: StateRedis,
  key: string,
  expected: string | undefined,
  next: MilestoneNotificationPageState,
): Promise<boolean> {
  const tx = await client.watch(key);
  if ((await client.get(key)) !== expected) {
    await tx.discard();
    return false;
  }
  await tx.multi();
  await tx.set(key, JSON.stringify(next), {
    expiration: stateExpiration(next.job),
  });
  return (await execWatchedTransaction(tx)).length > 0;
}

export async function claimPage(
  client: StateRedis,
  job: MilestoneNotificationJob,
  now: number,
): Promise<
  { key: string; state: MilestoneNotificationPageState } | "invalid" | undefined
> {
  const key = milestoneNotificationPageKey(job);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const raw = await client.get(key);
    const old = parseState(raw);
    if (raw && !old) return "invalid";
    if (old && old.job.attemptedRecipients !== job.attemptedRecipients)
      return undefined;
    // Prepared work and a known debit are safe to resume. Uncertain debit,
    // refund, and send boundaries are deliberately never claimable again.
    if (
      old &&
      (!(["claimed", "prepared", "funded"] as PagePhase[]).includes(
        old.phase,
      ) ||
        (old.claimUntil ?? 0) > now)
    )
      return undefined;
    const state: MilestoneNotificationPageState = old
      ? {
          ...old,
          owner: crypto.randomUUID(),
          claimUntil: now + milestoneNotificationClaimMs,
          updatedAt: now,
        }
      : {
          version: 2,
          job,
          phase: "claimed",
          owner: crypto.randomUUID(),
          claimUntil: now + milestoneNotificationClaimMs,
          updatedAt: now,
        };
    if (await replaceState(client, key, raw, state)) return { key, state };
  }
  throw new Error("Could not claim milestone notification page.");
}

export async function ownedTransition(
  client: StateRedis,
  key: string,
  owner: string,
  now: number,
  update: (
    state: MilestoneNotificationPageState,
  ) => MilestoneNotificationPageState,
): Promise<MilestoneNotificationPageState | undefined> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const raw = await client.get(key);
    const old = parseState(raw);
    if (!old || old.owner !== owner || (old.claimUntil ?? 0) <= now)
      return undefined;
    const next = update(old);
    if (await replaceState(client, key, raw, next)) return next;
  }
  return undefined;
}

export async function saveDecision(
  client: StateRedis,
  key: string,
  owner: string,
  now: number,
  next: MilestoneNotificationPageState,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const raw = await client.get(key);
    const old = parseState(raw);
    if (!old || old.owner !== owner || (old.claimUntil ?? 0) <= now)
      return false;
    const tx = await client.watch(key);
    if ((await client.get(key)) !== raw) {
      await tx.discard();
      continue;
    }
    await tx.multi();
    await tx.set(key, JSON.stringify(next), {
      expiration: stateExpiration(next.job),
    });
    if (next.child)
      await tx.zAdd(milestoneNotificationRecoveryKey, {
        member: key,
        score: next.nextRecoveryAt ?? now,
      });
    if ((await execWatchedTransaction(tx)).length > 0) return true;
  }
  return false;
}

export async function saveDeferredMilestonePage(
  client: StateRedis,
  key: string,
  state: MilestoneNotificationPageState,
): Promise<void> {
  const tx = await client.watch();
  await tx.multi();
  await tx.set(key, JSON.stringify(state), {
    expiration: stateExpiration(state.job),
  });
  await tx.zAdd(milestoneNotificationRecoveryKey, {
    member: key,
    score: state.nextRecoveryAt ?? state.updatedAt,
  });
  if (!(await execWatchedTransaction(tx)).length)
    throw new Error("Milestone deferral recovery record was not written.");
}

/**
 * Throws when every attempt lost its race and the entry is still pending, so
 * the caller can log it. An entry another run settled or replaced is done.
 */
export async function markContinuationScheduled(
  client: StateRedis,
  key: string,
  now: number,
  deferredOwner?: string,
): Promise<void> {
  for (let attempt = 0; attempt <= 5; attempt += 1) {
    const raw = await client.get(key);
    const state = parseState(raw);
    if (!state?.child || state.continuation !== "pending") return;
    if (deferredOwner !== undefined && state.owner !== deferredOwner) return;
    if (attempt === 5) break;
    const tx = await client.watch(key);
    if ((await client.get(key)) !== raw) {
      await tx.discard();
      continue;
    }
    await tx.multi();
    await tx.set(
      key,
      JSON.stringify({ ...state, continuation: "scheduled", updatedAt: now }),
      { expiration: stateExpiration(state.job) },
    );
    await tx.zRem(milestoneNotificationRecoveryKey, [key]);
    if ((await execWatchedTransaction(tx)).length) return;
  }
  throw new Error("Milestone continuation could not be marked scheduled.");
}
