import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";

// Repeat count for app repair runs that skipped on unknown goal identity.
// Cleared once a run sees no unknown posts; expires a week after the last skip.
export const unknownGoalIdentityStreakKey =
  "app_repair_goal_identity_unknown_v1";
const streakTtlMs = 7 * 24 * 60 * 60 * 1000;
const context = { workflow: "app_repair", phase: "highlight_reconciliation" };

type Streak = { count: number; firstSeenMs: number };

function parseStreak(raw: string | undefined): Streak | undefined {
  if (raw === undefined) return;
  try {
    const { count, firstSeenMs } = JSON.parse(raw) as Partial<Streak>;
    if (
      Number.isSafeInteger(count) &&
      count! > 0 &&
      Number.isSafeInteger(firstSeenMs) &&
      firstSeenMs! >= 0
    )
      return { count: count!, firstSeenMs: firstSeenMs! };
  } catch {
    // diagnostic-allow-silent: an unreadable streak restarts at 1, logged below.
  }
  logDiagnostic("warn", "app_repair_identity_streak_invalid", context);
}

export async function recordUnknownGoalIdentitySkip(
  redis: Pick<RedisClient, "get" | "set">,
  postIds: readonly string[],
  nowMs: number,
): Promise<void> {
  let streak: Streak | undefined;
  try {
    const previous = parseStreak(await redis.get(unknownGoalIdentityStreakKey));
    streak = {
      count: (previous?.count ?? 0) + 1,
      firstSeenMs: previous?.firstSeenMs ?? nowMs,
    };
    await redis.set(unknownGoalIdentityStreakKey, JSON.stringify(streak), {
      expiration: new Date(nowMs + streakTtlMs),
    });
  } catch (error) {
    logDiagnostic("warn", "app_repair_identity_streak_failed", context, error);
  }
  logDiagnostic("warn", "app_repair_highlight_skipped", {
    ...context,
    reason: "goal_identity_unknown",
    postIds: postIds.join(","),
    repeatCount: streak?.count ?? "unavailable",
    firstSeenMs: streak?.firstSeenMs ?? "unavailable",
  });
}

export async function clearUnknownGoalIdentityStreak(
  redis: Pick<RedisClient, "del">,
): Promise<void> {
  try {
    await redis.del(unknownGoalIdentityStreakKey);
  } catch (error) {
    logDiagnostic("warn", "app_repair_identity_streak_failed", context, error);
  }
}
