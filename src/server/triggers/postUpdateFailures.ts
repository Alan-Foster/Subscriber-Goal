import { logDiagnostic } from "../../shared/diagnostics";
import { getJobRetry } from "../jobs/backoff";
import type { RedisClient } from "../types";
import { getPostUpdateRecheckKey } from "../utils/postStatus";

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const retryPolicy = {
  delaysMs: [2, 5, 15, 60].map((minutes) => minutes * minuteMs),
};

type FailureStreak = { count: number; firstFailedMs: number };

const failureKey = (postId: string) => `post_update_failures_v1:${postId}`;

function parseFailureStreak(raw: string): FailureStreak {
  const { count, firstFailedMs } = JSON.parse(raw) as Partial<FailureStreak>;
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    typeof firstFailedMs !== "number" ||
    !Number.isSafeInteger(firstFailedMs) ||
    firstFailedMs < 0
  ) {
    throw new Error("Invalid post update failure streak");
  }
  return { count, firstFailedMs };
}

export async function recordPostEditFailure(
  redis: RedisClient,
  postId: string,
): Promise<FailureStreak | undefined> {
  const nowMs = Date.now();
  const key = failureKey(postId);
  const recheckKey = getPostUpdateRecheckKey(postId);
  let streak: FailureStreak | undefined;
  try {
    const raw = await redis.get(key);
    const previous = raw === undefined ? undefined : parseFailureStreak(raw);
    // A delivery already in flight can fail after another has recorded backoff.
    if (previous) {
      const recheck = await redis.get(recheckKey);
      if (recheck !== undefined) {
        const recheckAt = Number(recheck);
        if (!Number.isFinite(recheckAt)) {
          throw new Error("Invalid post update recheck timestamp");
        }
        if (recheckAt > nowMs) return previous;
      }
    }
    streak = {
      count: (previous?.count ?? 0) + 1,
      firstFailedMs: previous?.firstFailedMs ?? nowMs,
    };
    const retry = getJobRetry(retryPolicy, streak.count);
    const nextRunAt = nowMs + (retry.exhausted ? dayMs : retry.delayMs);
    await redis.set(key, JSON.stringify(streak), {
      expiration: new Date(nowMs + 7 * dayMs),
    });
    await redis.set(recheckKey, String(nextRunAt), {
      expiration: new Date(nextRunAt),
    });
    if (
      retry.exhausted &&
      !getJobRetry(retryPolicy, streak.count - 1).exhausted
    ) {
      logDiagnostic("error", "scheduler_post_update_exhausted", {
        workflow: "post_update",
        postId,
        ...streak,
        nextRunAt,
      });
    }
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_post_update_backoff_failed",
      {
        workflow: "post_update",
        postId,
        ...streak,
      },
      error,
    );
  }
  return streak;
}

export async function clearPostEditFailure(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  try {
    await redis.del(failureKey(postId));
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduler_post_update_backoff_failed",
      {
        workflow: "post_update",
        phase: "clear",
        postId,
      },
      error,
    );
  }
}
