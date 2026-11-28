import { createHash } from "node:crypto";
import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";

export const subscriptionAttemptReceiptTtlMs = 2 * 60 * 1000;

type SubscriptionAttemptReceipt = {
  postId: string;
  userId: string;
};

type SubscriptionAcceptanceEvidence = SubscriptionAttemptReceipt & {
  acceptedAt: number;
  expiresAt: number;
};

const subscriptionAttemptKey = (attemptId: string): string =>
  `subscription_attempt:${attemptId}`;

export const subscriptionAcceptanceKey = (attemptId: string): string =>
  `subscription_acceptance:${attemptId}`;

const receiptOwner = (attemptId: string, userId: string): string =>
  `sha256:${createHash("sha256").update(attemptId).update("\0").update(userId).digest("hex")}`;

// Legacy receipts expire after two minutes. Continue to accept their raw IDs.
const matchesReceiptOwner = (
  stored: unknown,
  attemptId: string,
  userId: string,
): boolean => stored === userId || stored === receiptOwner(attemptId, userId);

export const isValidSubscriptionAttemptId = (
  attemptId: unknown,
): attemptId is string =>
  typeof attemptId === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    attemptId,
  );

export async function storeSubscriptionAttemptReceipt(
  redis: Pick<RedisClient, "set">,
  attemptId: string,
  postId: string,
  userId: string,
  expiresAt = Date.now() + subscriptionAttemptReceiptTtlMs,
): Promise<void> {
  const receipt: SubscriptionAttemptReceipt = {
    postId,
    userId: receiptOwner(attemptId, userId),
  };
  await redis.set(subscriptionAttemptKey(attemptId), JSON.stringify(receipt), {
    expiration: new Date(expiresAt),
  });
}

export function serializeSubscriptionAcceptanceEvidence(
  attemptId: string,
  postId: string,
  userId: string,
  acceptedAt: number,
): { value: string; expiresAt: number } {
  const expiresAt = acceptedAt + subscriptionAttemptReceiptTtlMs;
  return {
    value: JSON.stringify({
      postId,
      userId: receiptOwner(attemptId, userId),
      acceptedAt,
      expiresAt,
    }),
    expiresAt,
  };
}

const hasAcceptanceEvidenceShape = (value: unknown): boolean => {
  if (!value || typeof value !== "object") return false;
  const evidence = value as Partial<SubscriptionAcceptanceEvidence>;
  return (
    typeof evidence.postId === "string" &&
    typeof evidence.userId === "string" &&
    typeof evidence.acceptedAt === "number" &&
    typeof evidence.expiresAt === "number"
  );
};

// Valid JSON with missing or wrong-typed fields. Logs the attempt ID prefix
// only; the stored value holds a hashed user ID.
const reportMalformedAttemptRecord = (phase: string, attemptId: string) =>
  logDiagnostic("warn", "persisted_record_shape_invalid", {
    workflow: "subscription_attempt",
    phase,
    recordId: attemptId.slice(0, 8),
    record: "R-S9-16",
  });

export async function getSubscriptionAcceptanceEvidence(
  redis: Pick<RedisClient, "get">,
  attemptId: string,
  postId: string,
  userId: string | null | undefined,
): Promise<SubscriptionAcceptanceEvidence | undefined> {
  if (!userId) return;
  const raw = await redis.get(subscriptionAcceptanceKey(attemptId));
  if (!raw) return;
  try {
    const evidence = JSON.parse(raw) as Partial<SubscriptionAcceptanceEvidence>;
    if (!hasAcceptanceEvidenceShape(evidence)) {
      // Detection only: still treated as absent. A post or owner mismatch and
      // normal expiry stay quiet; only a malformed stored value logs.
      reportMalformedAttemptRecord("acceptance_decode", attemptId);
    }
    if (
      evidence.postId === postId &&
      matchesReceiptOwner(evidence.userId, attemptId, userId) &&
      typeof evidence.acceptedAt === "number" &&
      typeof evidence.expiresAt === "number" &&
      Date.now() <= evidence.expiresAt
    ) {
      return {
        postId,
        userId,
        acceptedAt: evidence.acceptedAt,
        expiresAt: evidence.expiresAt,
      };
    }
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      {
        workflow: "subscription_attempt",
        phase: "acceptance_decode",
        recordId: attemptId.slice(0, 8),
      },
      error,
    );
  }
}

export async function hasSubscriptionAttemptReceipt(
  redis: Pick<RedisClient, "get">,
  attemptId: string,
  postId: string,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId) return false;
  const raw = await redis.get(subscriptionAttemptKey(attemptId));
  if (raw)
    try {
      const receipt = JSON.parse(raw) as Partial<SubscriptionAttemptReceipt>;
      if (
        !receipt ||
        typeof receipt.postId !== "string" ||
        typeof receipt.userId !== "string"
      ) {
        reportMalformedAttemptRecord("receipt_decode", attemptId);
      }
      if (
        receipt.postId === postId &&
        matchesReceiptOwner(receipt.userId, attemptId, userId)
      )
        return true;
    } catch (error) {
      logDiagnostic(
        "warn",
        "persisted_json_invalid",
        {
          workflow: "subscription_attempt",
          phase: "receipt_decode",
          recordId: attemptId.slice(0, 8),
        },
        error,
      );
    }
  return Boolean(
    await getSubscriptionAcceptanceEvidence(redis, attemptId, postId, userId),
  );
}
