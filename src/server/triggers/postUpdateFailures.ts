import { logDiagnostic } from "../../shared/diagnostics";
import { getJobRetry } from "../jobs/backoff";
import {
  isSubscriberGoalPostRetired,
  retiredSubscriberGoalKeyPrefix,
} from "../core/postRetirement";
import { updatesKey } from "../data/updaterData";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import type { RedisClient } from "../types";
import { getPostUpdateRecheckKey } from "../utils/postStatus";

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const retryPolicy = {
  delaysMs: [2, 5, 15, 60].map((minutes) => minutes * minuteMs),
};

// D13: after the backoff, one recheck a day until 30 days after the first
// failure. Then the pause is exhausted: data is kept and the post is rechecked
// once per window, so the keys can still expire. A success or approvelink resumes.
export const postUpdatePauseWindowMs = 30 * dayMs;
const streakTtlMs = 7 * dayMs;

export type FailureStreak = {
  count: number;
  firstFailedMs: number;
  exhaustedMs?: number;
};

const failureKey = (postId: string) => `post_update_failures_v1:${postId}`;

function parseFailureStreak(raw: string): FailureStreak {
  const { count, firstFailedMs, exhaustedMs } = JSON.parse(
    raw,
  ) as Partial<FailureStreak>;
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
  // Records written before #346 have no exhaustedMs; they read as not exhausted.
  return typeof exhaustedMs === "number" && Number.isSafeInteger(exhaustedMs)
    ? { count, firstFailedMs, exhaustedMs }
    : { count, firstFailedMs };
}

export async function recordPostEditFailure(
  redis: RedisClient,
  postId: string,
  options?: { capAtHourly?: boolean },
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
    streak = nextFailureStreak(previous, nowMs);
    const retry = getJobRetry(retryPolicy, streak.count);
    const steadyDelayMs = options?.capAtHourly ? 60 * minuteMs : dayMs;
    const nextRunAt =
      nowMs +
      (streak.exhaustedMs !== undefined
        ? postUpdatePauseWindowMs
        : retry.exhausted
          ? steadyDelayMs
          : retry.delayMs);
    await redis.set(key, JSON.stringify(streak), {
      expiration: new Date(nextRunAt + streakTtlMs),
    });
    await redis.set(recheckKey, String(nextRunAt), {
      expiration: new Date(nextRunAt),
    });
    logFailureStreakTransition(postId, previous, streak, nextRunAt);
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

function nextFailureStreak(
  previous: FailureStreak | undefined,
  nowMs: number,
): FailureStreak {
  const firstFailedMs = previous?.firstFailedMs ?? nowMs;
  const exhaustedMs =
    previous?.exhaustedMs ??
    (nowMs - firstFailedMs >= postUpdatePauseWindowMs ? nowMs : undefined);
  return {
    count: (previous?.count ?? 0) + 1,
    firstFailedMs,
    ...(exhaustedMs === undefined ? {} : { exhaustedMs }),
  };
}

function logFailureStreakTransition(
  postId: string,
  previous: FailureStreak | undefined,
  streak: FailureStreak,
  nextRunAt: number,
): void {
  if (streak.exhaustedMs !== undefined && previous?.exhaustedMs === undefined) {
    logDiagnostic("error", "scheduler_post_update_pause_exhausted", {
      workflow: "post_update",
      postId,
      ...streak,
      nextRunAt,
      record: "R-W6-01",
    });
    return;
  }
  if (
    getJobRetry(retryPolicy, streak.count).exhausted &&
    !getJobRetry(retryPolicy, streak.count - 1).exhausted
  ) {
    logDiagnostic("error", "scheduler_post_update_exhausted", {
      workflow: "post_update",
      postId,
      ...streak,
      nextRunAt,
    });
  }
}

// Attempts per watched write; a conflict means another run changed the key.
const resumeTransactionAttempts = 3;

/**
 * #395: re-queues the post unless it is retired. Retirement writes its marker
 * before it removes the queue entry, so watching the marker means a post
 * retired during this write is never put back. Returns whether it's retired.
 */
async function queueResumedPostUnlessRetired(
  redis: RedisClient,
  postId: string,
): Promise<boolean> {
  return runWatchedTransaction({
    redis,
    keys: [`${retiredSubscriberGoalKeyPrefix}:${postId}`],
    attempts: resumeTransactionAttempts,
    prepare: async () =>
      (await isSubscriberGoalPostRetired(redis, postId))
        ? { result: true }
        : {
            result: false,
            write: async (tx) => {
              await tx.zAdd(updatesKey, { member: postId, score: Date.now() });
            },
          },
    exhaustedError: () => new Error("resume_queue_conflict"),
  });
}

/**
 * #395: deletes the streak only if it's still the one this approval read. A
 * failure the updater records meanwhile is a new pause, and is kept.
 */
async function clearResumedStreak(
  redis: RedisClient,
  postId: string,
  previous: string,
): Promise<boolean> {
  const key = failureKey(postId);
  return runWatchedTransaction({
    redis,
    keys: [key],
    attempts: resumeTransactionAttempts,
    prepare: async () =>
      (await redis.get(key)) === previous
        ? {
            result: true,
            write: async (tx) => {
              await tx.del(key);
            },
          }
        : { result: false },
    exhaustedError: () => new Error("resume_streak_conflict"),
  });
}

/**
 * D13: an approvelink on a paused goal resumes it, even after the pause is
 * exhausted. Clears the recheck gate, re-queues the update, then clears the
 * failure streak. A retired post is not re-queued.
 *
 * #395: the streak is the only record that the post was paused, so it's
 * deleted last. If a later step fails, the streak stays and a replayed trigger
 * or the next approval finishes the resume. The gate is cleared first: a
 * paused post normally stays in the queue, so once the gate is gone it
 * updates even if re-queuing fails. Clearing and queuing twice are harmless.
 */
export async function resumePausedGoalUpdate(
  redis: RedisClient,
  postId: string,
  reason: string,
): Promise<void> {
  let phase = "read_streak";
  try {
    const raw = await redis.get(failureKey(postId));
    phase = "clear_recheck";
    await redis.del(getPostUpdateRecheckKey(postId));
    if (raw === undefined) return;
    phase = "queue_update";
    const retired = await queueResumedPostUnlessRetired(redis, postId);
    phase = "clear_streak";
    const cleared = await clearResumedStreak(redis, postId, raw);
    if (!cleared) {
      logDiagnostic("info", "subscriber_goal_update_resume_streak_kept", {
        workflow: "post_update",
        postId,
        reason: "streak_changed",
      });
    }
    if (retired) {
      logDiagnostic("info", "subscriber_goal_update_resume_skipped", {
        workflow: "post_update",
        postId,
        reason: "post_retired",
      });
      return;
    }
    logDiagnostic("info", "subscriber_goal_update_resumed", {
      workflow: "post_update",
      postId,
      reason,
      previousStreak: raw,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_goal_update_recheck_clear_failed",
      { workflow: "mod_action", phase, postId, reason },
      error,
    );
  }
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
