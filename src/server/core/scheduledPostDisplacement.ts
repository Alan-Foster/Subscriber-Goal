import { createJobCodec, jobRecordFields, timeField } from "../jobs/record";
import { dueJobsKey, updateJobRecord } from "../jobs/queue";
import { defineDueJob, jobRunnerLockTtlMs } from "../jobs/runner";
import {
  displacementBatchSize,
  displacementPendingKey,
  displacementWaitMs as waitMs,
  enqueueDisplacementCheck,
  indexLegacyDisplacementPage,
  scheduledPostDisplacementKey,
  updateDisplacementCheck,
} from "../data/scheduledPostDisplacementQueue";
import { subscriberGoalPostKind } from "../../shared/postKind";
import { logDiagnostic } from "../../shared/diagnostics";
import { getSubGoalData } from "../data/subGoalData";
import { scheduleHighlightRepair } from "../data/highlightRepair";
import {
  isLinkId,
  type LinkId,
  type RedditClient,
  type RedisClient,
} from "../types";
import {
  communityHighlightLimit,
  getCommunityHighlights,
} from "../utils/communityHighlights";
import { getPostAvailability } from "../utils/postStatus";
import { isPostAbsenceCandidate } from "./postDeletionConfirmation";
import { classifyPostLookupError } from "./postRetirement";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "./communityGoalMutation";
import { isSubscriberGoalPostRetired } from "./postRetirement";

export { scheduledPostDisplacementKey } from "../data/scheduledPostDisplacementQueue";
const retryWindowMs = 60 * 60_000;
const logLimit = 25;
const workflow = "scheduled_post_displacement";

type Subreddit = Awaited<ReturnType<RedditClient["getCurrentSubreddit"]>>;

export async function recordScheduledPostDisplacementCheck(
  redis: RedisClient,
  postId: LinkId,
  actionedAt: string | undefined,
): Promise<void> {
  const unpinnedAt = Date.parse(actionedAt ?? "");
  if (!Number.isFinite(unpinnedAt)) {
    logDiagnostic("warn", "scheduled_post_displacement_invalid_unpin_time", {
      workflow,
      postId,
    });
    return;
  }

  await enqueueDisplacementCheck(redis, postId, unpinnedAt);
  logDiagnostic("info", "scheduled_post_displacement_queued", {
    workflow,
    postId,
    unpinnedAt,
    dueAt: unpinnedAt + waitMs,
  });
}

async function repinGoal(
  reddit: RedditClient,
  redis: RedisClient,
  subreddit: Subreddit,
  postId: LinkId,
  nowMs: number,
): Promise<void> {
  const post = await reddit.getPostById(postId).catch((error: unknown) => {
    if (!isPostAbsenceCandidate(error, postId)) throw error;
    // D13 (#347): a miss is not proof the goal is gone. The check is already
    // consumed, so skip this re-pin with a reason; repair re-highlights the
    // canonical goal once it is readable again.
    logDiagnostic(
      "info",
      "scheduled_post_displacement_repin_skipped",
      {
        workflow,
        postId,
        reason: "post_unavailable",
        lookupOutcome: classifyPostLookupError(error, postId).status,
      },
      error,
    );
  });
  if (!post) return;
  const postSkip = repinPostSkipReason(post, postId, subreddit);
  if (postSkip) return logRepinSkipped(postId, postSkip);

  const [appUser, goal, retired] = await Promise.all([
    reddit.getAppUser(),
    getSubGoalData(redis, postId),
    isSubscriberGoalPostRetired(redis, postId),
  ]);
  const goalSkip = repinGoalSkipReason(
    post,
    appUser?.id,
    goal,
    retired,
    subreddit,
  );
  if (goalSkip) return logRepinSkipped(postId, goalSkip);

  const highlights = await getCommunityHighlights(subreddit);
  if (highlights.some((highlight) => highlight.postId === postId))
    return logRepinSkipped(postId, "already_highlighted");
  if (highlights.length >= communityHighlightLimit)
    return logRepinSkipped(postId, "highlights_full");

  await post.highlight();
  const after = await getCommunityHighlights(subreddit);
  const position = after.findIndex((highlight) => highlight.postId === postId);
  // Sweep 08A (R-W6-07): only a read-back that lists the goal is a re-pin.
  // The check was consumed before the write, so an unlisted goal goes to the
  // durable repair job, which verifies and reconciles it without replaying
  // this write.
  if (position === -1)
    return handOffUnverifiedRepin(redis, postId, nowMs, after.length);
  logDiagnostic("info", "scheduled_post_displacement_repinned", {
    workflow,
    postId,
    listedPosition: position + 1,
    highlightCount: after.length,
  });
}

async function handOffUnverifiedRepin(
  redis: RedisClient,
  postId: LinkId,
  nowMs: number,
  highlightCount: number,
): Promise<void> {
  const diagnostic = { workflow, postId, highlightCount };
  try {
    await scheduleHighlightRepair(redis, {
      nowMs,
      delayMs: 5 * 60 * 1000,
      force: true,
      reason: "scheduled_post_displacement_repin_unverified",
      targetPostId: postId,
    });
  } catch (error) {
    logDiagnostic(
      "error",
      "scheduled_post_displacement_repin_unverified",
      { ...diagnostic, repairRequested: false },
      error,
    );
    return;
  }
  logDiagnostic("warn", "scheduled_post_displacement_repin_unverified", {
    ...diagnostic,
    repairRequested: true,
  });
}

type RepinPost = Awaited<ReturnType<RedditClient["getPostById"]>>;

function repinPostSkipReason(
  post: RepinPost,
  postId: LinkId,
  subreddit: Subreddit,
): string | undefined {
  if (post.id !== postId || post.subredditId !== subreddit.id)
    return "post_mismatch";
  if (post.archived) return "post_archived";
  const availability = getPostAvailability(post).status;
  return availability === "active" ? undefined : `post_${availability}`;
}

function repinGoalSkipReason(
  post: RepinPost,
  appUserId: string | undefined,
  goal: Awaited<ReturnType<typeof getSubGoalData>>,
  retired: boolean,
  subreddit: Subreddit,
): string | undefined {
  if (!appUserId) return "app_account_unavailable";
  if (post.authorId !== appUserId) return "not_app_post";
  if (retired) return "goal_retired";
  if (goal.postKind !== subscriberGoalPostKind) return "not_subscriber_goal";
  if (goal.goal <= 0) return "goal_invalid";
  if (goal.completedTime) return "goal_completed";
  if (subreddit.numberOfSubscribers >= goal.goal) return "goal_reached";
}

// Sweep 08A (R-W6-07): every re-pin that does not happen says why.
function logRepinSkipped(postId: LinkId, reason: string): void {
  logDiagnostic("info", "scheduled_post_displacement_repin_skipped", {
    workflow,
    postId,
    reason,
  });
}

const displacementJob = {
  id: workflow,
  version: "scheduled_post_displacement_job_v1",
  stateKey: "scheduled_post_displacement_job_v1_state",
  codec: createJobCodec({ ...jobRecordFields, scanCursor: timeField }),
};

export function createScheduledPostDisplacementJob(
  reddit: RedditClient,
  redis: RedisClient,
  subreddit: Subreddit,
) {
  return defineDueJob({
    storage: displacementJob,
    lockKey: "scheduled_post_displacement_job_v1_lock",
    lockTtlMs: jobRunnerLockTtlMs,
    backoff: { baseMs: 60_000, maxMs: 60_000 },
    index: indexDisplacementJob,
    handle: async (record, startedAt, canStart) => {
      const scanCursor =
        record.scanCursor === null
          ? null
          : await indexLegacyDisplacementPage(redis, record.scanCursor ?? 0);
      await processDisplacementBatch(
        { reddit, redis, subreddit },
        startedAt,
        canStart,
      );
      const nextRunAt =
        scanCursor === null
          ? await firstDisplacementDeadline(redis)
          : startedAt;
      return nextRunAt === undefined
        ? { status: "remove" }
        : {
            status: "complete",
            fields: { recurring: true, nextRunAt, scanCursor },
          };
    },
  });
}

async function firstDisplacementDeadline(
  redis: RedisClient,
): Promise<number | undefined> {
  const [first] = await redis.zRange(displacementPendingKey, 0, 0);
  return first?.score;
}

async function indexDisplacementJob(
  redis: RedisClient,
  nowMs: number,
): Promise<void> {
  const indexedAt = await redis.zScore(dueJobsKey, displacementJob.id);
  const earliest = await firstDisplacementDeadline(redis);
  if (
    indexedAt == null &&
    earliest === undefined &&
    (await redis.hLen(scheduledPostDisplacementKey)) === 0
  )
    return;
  await updateJobRecord(redis, displacementJob, (current) => {
    if (current.status === "processing") return;
    const nextRunAt = current.scanCursor === null ? earliest : nowMs;
    if (nextRunAt === undefined) return null;
    if (indexedAt === nextRunAt && current.nextRunAt === nextRunAt) return;
    return { version: displacementJob.version, status: "pending", nextRunAt };
  });
}

type DisplacementWork = {
  reddit: RedditClient;
  redis: RedisClient;
  subreddit: Subreddit;
};

async function processDisplacementBatch(
  work: DisplacementWork,
  nowMs: number,
  canStart: () => boolean,
): Promise<void> {
  const due = await work.redis.zRange(displacementPendingKey, "-inf", nowMs, {
    by: "score",
    limit: { offset: 0, count: displacementBatchSize },
  });
  for (const { member } of due) {
    if (!canStart()) {
      logDiagnostic("info", "job_runner_budget_deferred", {
        workflow: "job_runner",
        jobId: displacementJob.id,
      });
      return;
    }
    try {
      await checkScheduledDisplacement(work, member, nowMs);
    } catch (error) {
      logDiagnostic(
        "warn",
        "scheduled_post_displacement_check_failed",
        {
          workflow,
          postId: member,
          phase: "pending_index",
          subredditName: work.subreddit.name,
        },
        error,
      );
    }
  }
}

async function checkScheduledDisplacement(
  { reddit, redis, subreddit }: DisplacementWork,
  postId: string,
  nowMs: number,
): Promise<void> {
  const raw = await redis.hGet(scheduledPostDisplacementKey, postId);
  const unpinnedAt = Number(raw);
  const dueAt = unpinnedAt + waitMs;
  const dropReason = !isLinkId(postId)
    ? "invalid_post_id"
    : raw === undefined
      ? "check_missing"
      : !Number.isFinite(unpinnedAt)
        ? "invalid_unpin_time"
        : nowMs >= dueAt + retryWindowMs
          ? "expired"
          : undefined;
  if (dropReason || !isLinkId(postId)) {
    // A newer unpin that replaced the check keeps it, and is not a drop.
    if (!(await updateDisplacementCheck(redis, postId, raw))) return;
    logDisplacementDropped(
      postId,
      dropReason ?? "invalid_post_id",
      unpinnedAt,
      dueAt,
    );
    return;
  }
  if (nowMs < dueAt) {
    await updateDisplacementCheck(redis, postId, raw, dueAt);
    return;
  }

  const diagnostic = {
    workflow,
    postId,
    unpinnedAt,
    dueAt,
    subredditName: subreddit.name,
  };
  try {
    const complete = await withCommunityGoalMutationLease(
      redis,
      async () => {
        if ((await redis.hGet(scheduledPostDisplacementKey, postId)) !== raw)
          return true;
        let submissions;
        try {
          submissions = await reddit
            .getModerationLog({
              subredditName: subreddit.name,
              type: "submit_scheduled_post",
              limit: logLimit,
              pageSize: logLimit,
            })
            .get(logLimit);
        } catch (error) {
          logDiagnostic(
            "warn",
            "scheduled_post_displacement_log_read_failed",
            diagnostic,
            error,
          );
          return false;
        }
        const match = submissions.find((entry) => {
          const publishedAt = entry.createdAt.getTime();
          return (
            entry.type === "submit_scheduled_post" &&
            publishedAt >= unpinnedAt - waitMs &&
            publishedAt <= dueAt
          );
        });
        logDiagnostic("info", "scheduled_post_displacement_checked", {
          ...diagnostic,
          entriesRead: submissions.length,
          matchedAt: match?.createdAt.getTime(),
          matchedActionId: match?.id,
        });

        // Consume before the write so a failed or ambiguous attempt cannot repeat.
        if ((await updateDisplacementCheck(redis, postId, raw)) && match) {
          await repinGoal(reddit, redis, subreddit, postId, nowMs);
        }
        return true;
      },
      undefined,
      undefined,
      "scheduled_post_displacement",
    );
    if (complete) return;
  } catch (error) {
    if (!(error instanceof CommunityGoalMutationInProgressError)) {
      logDiagnostic(
        "warn",
        "scheduled_post_displacement_check_failed",
        diagnostic,
        error,
      );
    }
  }

  // The next cron tick can retry. Place this failure behind checks that were already due.
  await updateDisplacementCheck(redis, postId, raw, nowMs + 1);
}

// Sweep 08A (R-W6-07): a check dropped before it could re-pin is a warning;
// an index entry whose check is already gone is routine cleanup.
function logDisplacementDropped(
  postId: string,
  reason: string,
  unpinnedAt: number,
  dueAt: number,
): void {
  logDiagnostic(
    reason === "check_missing" ? "info" : "warn",
    "scheduled_post_displacement_check_dropped",
    {
      workflow,
      postId,
      reason,
      ...(Number.isFinite(unpinnedAt) ? { unpinnedAt, dueAt } : {}),
    },
  );
}
