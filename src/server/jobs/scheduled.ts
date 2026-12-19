import { context } from "@devvit/web/server";
import { ignoreCronFailure, type CronFailureReporter } from "../utils/cronRun";
import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import { createAppRepairJob } from "../core/appRepair";
import { createSourcePostDeletionJob } from "../core/sourcePostDeletion";
import { createScheduledPostDisplacementJob } from "../core/scheduledPostDisplacement";
import { createManualCreationRecoveryJob } from "./manualCreationRecovery";
import { dispatchDueJobs, type RunResult } from "./runner";

/** Returns each due job's result (R-S9-08), for the cron run summary. */
export async function dispatchScheduledJobs(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  deadlineMs: number,
  displacementSubreddit?: Awaited<
    ReturnType<RedditClient["getCurrentSubreddit"]>
  >,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<Map<string, RunResult>> {
  return dispatchDueJobs(
    redis,
    [
      createAppRepairJob(reddit, redis, {
        now: Date.now,
        deadlineMs,
        appVersion: context.appVersion,
        fail,
      }),
      createSourcePostDeletionJob(reddit, redis, appSettings, undefined, fail),
      createManualCreationRecoveryJob(
        reddit,
        redis,
        appSettings,
        deadlineMs,
        undefined,
        fail,
      ),
      ...(displacementSubreddit
        ? [
            createScheduledPostDisplacementJob(
              reddit,
              redis,
              displacementSubreddit,
            ),
          ]
        : []),
    ],
    { deadlineMs },
  );
}
