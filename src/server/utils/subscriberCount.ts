import { logDiagnostic, logDiagnosticOnce } from "../../shared/diagnostics";
import { getLastKnownSubscriberCount } from "../data/subscriberDailyStats";
import type { RedisClient } from "../types";

/**
 * The Devvit SDK reports a missing subscriber count as 0
 * (`data.subscribers ?? 0` in @devvit/reddit), so 0 is not evidence of an
 * empty community (#541).
 */
export function isKnownSubscriberCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export type ResolvedSubscriberCount = {
  /** 0 when the source is "none". */
  subscribers: number;
  source: "current" | "last_known" | "none";
};

/** Once per workflow and process: an unknown count can repeat on every view. */
export function logUnknownSubscriberCount(
  workflow: string,
  fallback: "last_known" | "none" | "skipped",
): void {
  logDiagnosticOnce(
    `${workflow}:${fallback}`,
    "warn",
    "subscriber_count_unknown",
    { workflow, reason: "missing_or_zero", fallback },
  );
}

/**
 * The count to show: Reddit's, or the last known one when Reddit gave none.
 * A failed fallback read is logged and never blocks a post or a join.
 */
export async function resolveSubscriberCount(
  redis: RedisClient,
  liveCount: unknown,
  workflow: string,
): Promise<ResolvedSubscriberCount> {
  if (isKnownSubscriberCount(liveCount))
    return { subscribers: liveCount, source: "current" };
  let lastKnown: number | null = null;
  try {
    lastKnown = await getLastKnownSubscriberCount(redis);
  } catch (error) {
    logDiagnostic(
      "warn",
      "last_known_subscriber_count_failed",
      { workflow, phase: "subscriber_count" },
      error,
    );
  }
  const source = lastKnown === null ? "none" : "last_known";
  logUnknownSubscriberCount(workflow, source);
  return { subscribers: lastKnown ?? 0, source };
}
