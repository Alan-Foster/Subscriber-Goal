import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import { filterStoredStringList } from "../utils/runtimeValidation";

export type PendingSubscriberTracking = {
  operationId: string;
  userId: string;
  postId: string;
  username: string;
  subscribers: number;
  timestamp: number;
  shareUsername: boolean;
  erasureGeneration: string;
  phase: "pending" | "complete";
  attempts: number;
};

const erasureGenerationTtlMs = 24 * 60 * 60 * 1000;
export const generationExpiration = () => ({
  expiration: new Date(Date.now() + erasureGenerationTtlMs),
});

export function matchesDurableGeneration(
  storedGeneration: string | undefined,
  operation: PendingSubscriberTracking,
  current: PendingSubscriberTracking | undefined,
): boolean {
  // A newer erasure atomically removes the pending record. After the fence
  // expires, the matching durable record can still prove ownership.
  return (
    current?.operationId === operation.operationId &&
    current.userId === operation.userId &&
    current.erasureGeneration === operation.erasureGeneration &&
    (storedGeneration === undefined ||
      storedGeneration === operation.erasureGeneration)
  );
}

export const normalizeUsername = (value: string): string =>
  value.trim().toLowerCase();
export type PendingUsernameOwnership = {
  userId: string;
  operationId?: string;
  erasureGeneration?: string;
};
export const encodePendingUsernameOwnership = (
  operation: Pick<
    PendingSubscriberTracking,
    "userId" | "operationId" | "erasureGeneration"
  >,
): string =>
  JSON.stringify({
    userId: operation.userId,
    operationId: operation.operationId,
    erasureGeneration: operation.erasureGeneration,
  } satisfies PendingUsernameOwnership);
export const decodePendingUsernameOwnership = (
  raw: string | undefined,
): PendingUsernameOwnership | undefined => {
  if (!raw) return;
  if (!raw.startsWith("{")) return { userId: raw };
  try {
    const value = JSON.parse(raw) as Partial<PendingUsernameOwnership>;
    if (typeof value?.userId !== "string") {
      // Detection only: still treated as no pending ownership.
      logDiagnosticOnce(
        "pending_username",
        "warn",
        "persisted_record_shape_invalid",
        {
          workflow: "subscriber_tracking",
          phase: "pending_username_decode",
          record: "R-S9-16",
        },
      );
      return;
    }
    return {
      userId: value.userId,
      ...(typeof value.operationId === "string"
        ? { operationId: value.operationId }
        : {}),
      ...(typeof value.erasureGeneration === "string"
        ? { erasureGeneration: value.erasureGeneration }
        : {}),
    };
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      { workflow: "subscriber_tracking", phase: "pending_username_decode" },
      error,
    );
  }
};
export const encode = (operation: PendingSubscriberTracking): string =>
  JSON.stringify(operation);
export const decode = (
  raw: string | undefined,
): PendingSubscriberTracking | undefined => {
  if (!raw) return;
  try {
    const value = JSON.parse(raw) as Partial<PendingSubscriberTracking>;
    if (
      typeof value.operationId === "string" &&
      typeof value.userId === "string" &&
      typeof value.postId === "string" &&
      typeof value.username === "string" &&
      typeof value.subscribers === "number" &&
      typeof value.timestamp === "number" &&
      typeof value.shareUsername === "boolean" &&
      typeof value.erasureGeneration === "string" &&
      (value.phase === "pending" || value.phase === "complete") &&
      typeof value.attempts === "number"
    ) {
      return value as PendingSubscriberTracking;
    }
    logDiagnosticOnce(
      `pending:${typeof value.operationId === "string" ? value.operationId : raw.slice(0, 80)}`,
      "warn",
      "persisted_record_shape_invalid",
      {
        workflow: "subscriber_tracking",
        phase: "pending_decode",
        postId: typeof value.postId === "string" ? value.postId : undefined,
        record: "R-S9-16",
      },
    );
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      { workflow: "subscriber_tracking", phase: "pending_decode" },
      error,
    );
    // The malformed entry remains in the queue for operator-visible retry.
  }
};

export const parseList = (raw: string | undefined): string[] => {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return filterStoredStringList(value, {
      workflow: "subscriber_tracking",
      phase: "index_decode",
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "persisted_json_invalid",
      { workflow: "subscriber_tracking", phase: "index_decode" },
      error,
    );
    return [];
  }
};
