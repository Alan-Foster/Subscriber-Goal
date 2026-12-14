import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import { createAppRepairJob } from "../core/appRepair";
import { createSourcePostDeletionJob } from "../core/sourcePostDeletion";
import { createScheduledPostDisplacementJob } from "../core/scheduledPostDisplacement";
import { dispatchDueJobs, type RunResult } from "./runner";
import { recoverAppLifecycleSetup } from "../triggers/lifecycleSetupRecovery";
import { resumeAppLifecycleSetup } from "../triggers/appChanged";

/** Returns each due job's result (R-S9-08), for the cron run summary. */
export async function dispatchScheduledJobs(
  reddit: RedditClient,
  redis: RedisClient,
  appSettings: ServerAppSettings,
  deadlineMs: number,
  displacementSubreddit?: Awaited<
    ReturnType<RedditClient["getCurrentSubreddit"]>
  >,
): Promise<Map<string, RunResult>> {
  const recovery = await recoverAppLifecycleSetup(
    redis,
    resumeAppLifecycleSetup,
    deadlineMs,
  );
  const outcomes = await dispatchDueJobs(
    redis,
    [
      createAppRepairJob(reddit, redis, { now: Date.now, deadlineMs }),
      createSourcePostDeletionJob(reddit, redis, appSettings),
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
  if (recovery !== "not_due") {
    outcomes.set("app_lifecycle_setup", recovery);
  }
  return outcomes;
}
