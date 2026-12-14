import type { RedisClient } from "../types";
import { getJobBackoffDelay } from "../jobs/backoff";
import { createJobCodec, jobRecordFields, textField } from "../jobs/record";
import { runWatchedTransaction } from "../utils/watchedTransaction";

export const appAccountHealthRetryStateKey =
  "app_account_health_v1_retry_state";
export const appAccountHealthMaxRetryAttempts = 3;
export const appAccountHealthBackoff = { baseMs: 60_000, maxMs: 60 * 60_000 };
const maxHealthBackoffAttempts = 7;

const retryCodec = createJobCodec({
  ...jobRecordFields,
  subredditName: textField,
  subredditId: textField,
  language: textField,
});

export type AppAccountHealthRetry = ReturnType<typeof retryCodec.parse>;

export async function readAppAccountHealthRetry(
  redis: RedisClient,
): Promise<AppAccountHealthRetry> {
  return retryCodec.parse(await redis.hGetAll(appAccountHealthRetryStateKey));
}

export type SavedHealthRetry = Pick<
  AppAccountHealthRetry,
  "status" | "attempts" | "nextRunAt"
> & { previousStatus: AppAccountHealthRetry["status"] };

/**
 * Counts one more failed check from the stored retry, under WATCH, so two
 * overlapping checks each see the other's write and only one of them moves
 * the series from pending to exhausted.
 */
export async function scheduleAppAccountHealthRetry(
  redis: RedisClient,
  nowMs: number,
  fields: Pick<
    AppAccountHealthRetry,
    "subredditName" | "subredditId" | "language" | "lastError"
  >,
): Promise<SavedHealthRetry> {
  return runWatchedTransaction({
    redis,
    keys: [appAccountHealthRetryStateKey],
    attempts: 3,
    exhaustedError: () => new Error("app_account_health_retry_conflict"),
    prepare: async () => {
      const previous = await readAppAccountHealthRetry(redis);
      // Exhaustion ends the short retry series. Periodic verification
      // continues at the one-hour ceiling in case a permission event never
      // arrives.
      const attempts = Math.min(
        maxHealthBackoffAttempts,
        (previous.attempts ?? 0) + 1,
      );
      const saved = {
        status:
          attempts < appAccountHealthMaxRetryAttempts ? "pending" : "exhausted",
        attempts,
        nextRunAt:
          nowMs + getJobBackoffDelay(appAccountHealthBackoff, attempts),
      } as const;
      return {
        result: { ...saved, previousStatus: previous.status },
        write: async (tx) => {
          await tx.hSet(
            appAccountHealthRetryStateKey,
            retryCodec.serialize({ ...fields, ...saved }),
          );
        },
      };
    },
  });
}

export function isActiveHealthRetry(retry: AppAccountHealthRetry): boolean {
  return retry.status === "pending" || retry.status === "exhausted";
}

export function healthRetryDeadline(
  retry: AppAccountHealthRetry,
): number | undefined {
  return isActiveHealthRetry(retry) && retry.subredditName
    ? (retry.nextRunAt ?? undefined)
    : undefined;
}
