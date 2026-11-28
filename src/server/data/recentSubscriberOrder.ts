import { logDiagnosticOnce } from "../../shared/diagnostics";

export type RecentSubscriberOrder = {
  timestamp: number;
  operationId: string;
  userId: string;
  erasureGeneration: string;
};

export const serializeRecentSubscriberOrder = (
  order: RecentSubscriberOrder,
): string => JSON.stringify(order);

export const scrubRecentSubscriberOrder = (
  order: RecentSubscriberOrder,
): string =>
  serializeRecentSubscriberOrder({
    ...order,
    userId: "",
    erasureGeneration: "",
  });

export const parseRecentSubscriberOrder = (
  raw: string | undefined,
): RecentSubscriberOrder | undefined => {
  if (!raw) return;
  try {
    const value = JSON.parse(raw) as Partial<RecentSubscriberOrder>;
    if (
      typeof value.timestamp === "number" &&
      Number.isFinite(value.timestamp) &&
      typeof value.operationId === "string" &&
      typeof value.userId === "string" &&
      typeof value.erasureGeneration === "string"
    ) {
      return value as RecentSubscriberOrder;
    }
    reportInvalidRecentSubscriberOrder("shape_invalid");
  } catch {
    // diagnostic-allow-silent: reported below without the stored contents (it holds a user ID).
    reportInvalidRecentSubscriberOrder("json_invalid");
  }
};

// Detection only (R-S9-16): a stored order that can't be read is still treated
// as absent. Legacy posts have no order at all and return before this point.
function reportInvalidRecentSubscriberOrder(reason: string): void {
  logDiagnosticOnce(reason, "warn", "persisted_record_shape_invalid", {
    workflow: "recent_subscriber",
    phase: "order_decode",
    reason,
    record: "R-S9-16",
  });
}

export const compareRecentSubscriberOrder = (
  left: Pick<RecentSubscriberOrder, "timestamp" | "operationId">,
  right: Pick<RecentSubscriberOrder, "timestamp" | "operationId">,
): number =>
  left.timestamp !== right.timestamp
    ? left.timestamp - right.timestamp
    : left.operationId === right.operationId
      ? 0
      : left.operationId < right.operationId
        ? -1
        : 1;
