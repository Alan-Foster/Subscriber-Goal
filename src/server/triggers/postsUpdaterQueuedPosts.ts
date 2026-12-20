import { getUnretiredGoalSuccessor } from "../data/postRetirementState";
import { reddit, redis } from "@devvit/web/server";
import {
  cancelAutoCreateNextGoal,
  checkCompletionStatus,
  clearAutomaticSuccessorSuppression,
  getSubGoalData,
  repairAutoCreateNextGoal,
} from "../data/subGoalData";
import {
  cancelUpdates,
  getQueuedUpdatesPage,
  queueUpdate,
  untrackPost,
} from "../data/updaterData";
import { isLinkId, type LinkId } from "../types";
import { applyTextFallback } from "../utils/textFallback";
import { type ServerAppSettings } from "../settings";
import { onboardingSubscriberGoalStateKey } from "../core/onboardingSubscriberGoal";
import { applyGoalPostFrameStyle } from "../core/post";
import {
  describePostRemovalEvidence,
  getPostAvailability,
  getPostUpdateRecheckKey,
  temporarilyRemovedPostRecheckDelayMs,
} from "../utils/postStatus";
import { removeSubscriberGoalPost } from "../data/subscriberGoalPostRegistry";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  classifyPostLookupError,
  retireSubscriberGoalPost,
} from "../core/postRetirement";
import {
  confirmPostDeleted,
  isPostAbsenceCandidate,
} from "../core/postDeletionConfirmation";
import {
  clearPostOperationalState,
  getPostOperationalState,
  savePostOperationalState,
} from "../data/postOperationalState";
import { scheduleHighlightRepair } from "../data/highlightRepair";
import {
  isUsableSubscriberGoal,
  recoverEmergencySubscriberGoal,
} from "../utils/emergencyGoalRecovery";
import { resolveSubscriberCount } from "../utils/subscriberCount";
import { ctaOnlyPostKind, subscribeOnlyPostKind } from "../../shared/postKind";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "../core/communityGoalMutation";
import { queueConfirmedSourceDeletionCleanup } from "../core/sourcePostDeletion";
import {
  clearPostEditFailure,
  recordPostEditFailure,
} from "./postUpdateFailures";
import {
  ignoreCronFailure,
  type CronActionOutcome,
  type CronFailureReporter,
} from "../utils/cronRun";

export type CurrentSubreddit = Awaited<
  ReturnType<typeof reddit.getCurrentSubreddit>
>;

type CompletedUpdateCleanupPreparation =
  | "auto_disabled"
  | "intentionally_suppressed"
  | "onboarding_takeover"
  | "successor_mapped"
  | "scheduled"
  | "queued"
  | "retrying"
  | "exhausted";

async function prepareCompletedUpdateCleanup(
  postId: string,
): Promise<CompletedUpdateCleanupPreparation> {
  return withCommunityGoalMutationLease(
    redis,
    async () => {
      // Re-read under the same lease used by completion, onboarding, manual goal
      // creation, and the AutoGoal worker. This makes the decision current and
      // prevents a repair from overwriting a newer retry or supersession decision.
      const latest = await getSubGoalData(redis, postId);
      if (!latest.completedTime) {
        throw new Error("Completed goal lost its persisted completion time.");
      }
      if (latest.automaticSuccessorSuppression) {
        await clearAutomaticSuccessorSuppression(redis, postId);
      }

      const [successor, onboardingIntent, replacementSourcePostId, status] =
        await Promise.all([
          getUnretiredGoalSuccessor(redis, postId),
          redis.hGet(onboardingSubscriberGoalStateKey, "intent"),
          redis.hGet(
            onboardingSubscriberGoalStateKey,
            "replacementSourcePostId",
          ),
          redis.hGet(onboardingSubscriberGoalStateKey, "status"),
        ]);
      if (successor) return "successor_mapped";
      if (
        onboardingIntent === "orphaned_completed_goal" &&
        replacementSourcePostId === postId &&
        status !== "complete"
      ) {
        return "onboarding_takeover";
      }

      const repaired = await repairAutoCreateNextGoal(
        redis,
        postId,
        latest.completedTime,
      );
      return repaired.status;
    },
    undefined,
    undefined,
    "completed_update_cleanup",
  );
}

async function cleanupCompletedUpdate(postId: string): Promise<boolean> {
  try {
    await prepareCompletedUpdateCleanup(postId);
  } catch (error) {
    // #348: a busy community lease is normal contention. The completed post
    // stays queued and the next run retries the cleanup.
    if (error instanceof CommunityGoalMutationInProgressError) {
      logDiagnostic("info", "scheduler_post_update_deferred", {
        workflow: "post_update",
        phase: "auto_successor_repair",
        postId,
        reason: "lock_busy",
      });
      return false;
    }
    const streak = await recordPostEditFailure(redis, postId, {
      capAtHourly: true,
    });
    logDiagnostic(
      "error",
      "scheduler_post_update_failed",
      {
        workflow: "post_update",
        phase: "auto_successor_repair",
        postId,
        ...streak,
      },
      error,
    );
    return false;
  }

  try {
    await cancelUpdates(redis, postId);
    await clearPostEditFailure(redis, postId);
    return true;
  } catch (error) {
    const streak = await recordPostEditFailure(redis, postId, {
      capAtHourly: true,
    });
    logDiagnostic(
      "error",
      "scheduler_post_update_failed",
      {
        workflow: "post_update",
        phase: "completed_update_cleanup",
        postId,
        ...streak,
      },
      error,
    );
    return false;
  }
}

async function cleanupInactivePost(
  postId: string,
  reason: string,
): Promise<void> {
  await cancelUpdates(redis, postId);
  await untrackPost(redis, postId);
  await cancelAutoCreateNextGoal(redis, postId);
  await removeSubscriberGoalPost(redis, postId);
  console.info(
    `[updater] accepted inactive post retirement: postId=${postId} reason=${reason}`,
  );
}

// Posts read per page. Each read is one bounded zRange (#398).
export const queuedUpdatePageSize = 50;

type QueuePageCursor = { minScore: number; offset: number };

// #398 / #512: the next read starts at the last score read, not at a count of
// members, so a post removed from the queue mid-run can't shift unread posts
// past the next page. Posts already read are filtered by `seen`. When a full
// page shares `cursor.minScore`, only advance `cursor.offset` once every item
// on the page was already seen (stayed in the queue); if any item was freshly
// processed, keep `offset` so removals or re-queues at that score cannot skip
// unread posts that shifted forward.
function advanceQueueCursor(
  cursor: QueuePageCursor,
  page: Array<{ score: number }>,
  freshCount: number,
): void {
  const lastScore = page[page.length - 1]!.score;
  if (lastScore === cursor.minScore) {
    if (freshCount === 0) cursor.offset += page.length;
    return;
  }
  cursor.minScore = lastScore;
  cursor.offset = 0;
}

function logQueuedUpdatesDeferred(attempted: number, deferred?: number): void {
  logDiagnostic("info", "scheduler_post_updates_deferred", {
    workflow: "post_update",
    reason: "budget_exhausted",
    attempted,
    // Posts already read but not reached; the rest of the queue is unread.
    ...(deferred === undefined ? {} : { deferred }),
  });
}

export async function updateQueuedPosts(
  appSettings: ServerAppSettings,
  initialSubreddit: CurrentSubreddit | null,
  deadlineMs: number,
  fail: CronFailureReporter = ignoreCronFailure,
): Promise<CronActionOutcome> {
  // #398: no queue read or subreddit lookup starts after the deadline.
  if (Date.now() >= deadlineMs) {
    logQueuedUpdatesDeferred(0);
    return { status: "skipped", reason: "budget_exhausted" };
  }
  // Only posts queued before this run are read; an updated post is re-queued
  // with a later score, so it leaves the range and isn't read again.
  const queuedBeforeMs = Date.now();
  const cursor: QueuePageCursor = { minScore: 0, offset: 0 };
  const readPage = () =>
    getQueuedUpdatesPage(redis, {
      ...cursor,
      maxScore: queuedBeforeMs,
      count: queuedUpdatePageSize,
    });
  const page = await readPage();
  if (!page.length) return { status: "idle" };
  let subreddit = initialSubreddit;
  if (!subreddit) {
    if (Date.now() >= deadlineMs) {
      logQueuedUpdatesDeferred(0, page.length);
      return { status: "skipped", reason: "budget_exhausted" };
    }
    try {
      subreddit = await reddit.getCurrentSubreddit();
    } catch (error) {
      logDiagnostic(
        "error",
        "scheduler_task_failed",
        { workflow: "subreddit_lookup" },
        error,
      );
      fail("subreddit_lookup");
      return { status: "idle" };
    }
  }
  console.log(`Updating queued posts (first page: ${page.length})`);
  const tally: QueuedRunTally = { skipped: 0, archived: 0 };
  let pages: { attempted: number; deferred: boolean };
  try {
    pages = await updateQueuedPages(
      page,
      cursor,
      readPage,
      deadlineMs,
      (postId) => updateQueuedPost(postId, subreddit, appSettings, fail, tally),
    );
  } finally {
    // A later page's failure still reaches the cron action; the skips
    // counted before it are logged first.
    logPausedSkips(tally);
  }
  return queuedRunOutcome(pages, tally);
}

// Sweep 06A (R-W5-18): the run summary shows how many queued posts were
// read, and how many of those were paused or archived, so a post skipped
// every minute is counted rather than silent.
type QueuedRunTally = PausedSkips & { archived: number };

function queuedRunOutcome(
  { attempted, deferred }: { attempted: number; deferred: boolean },
  { skipped, archived }: QueuedRunTally,
): CronActionOutcome {
  const counts = { attempted, paused: skipped, archived };
  return {
    status: "acted",
    detail: [
      ...Object.entries(counts)
        .filter(([name, count]) => name === "attempted" || count > 0)
        .map(([name, count]) => `${name}=${count}`),
      ...(deferred ? ["deferred"] : []),
    ].join(","),
  };
}

// #361 item 12: a paused post keeps its place in the queue, so every run
// reads it again until its recheck is due. One summary line per run replaces
// a line per paused post per minute; the pause itself is logged when it
// starts, at each failed recheck and when it is exhausted.
type PausedSkips = { skipped: number; nextRecheckAt?: number };

function logPausedSkips({ skipped, nextRecheckAt }: PausedSkips): void {
  if (skipped === 0) return;
  logDiagnostic("info", "scheduler_post_update_skipped", {
    workflow: "post_update",
    reason: "recheck_not_due",
    skipped,
    ...(nextRecheckAt === undefined ? {} : { nextRecheckAt }),
  });
}

// #348 (R-S7-07): stop at the run's deadline. The queue is ordered by last
// update, and each updated post is re-queued with the current time, so the
// posts left over run first next minute. A post that isn't updated (paused,
// skipped, failed) keeps its place; `seen` skips it on later reads.
async function updateQueuedPages(
  firstPage: Array<{ member: string; score: number }>,
  cursor: QueuePageCursor,
  readPage: () => Promise<Array<{ member: string; score: number }>>,
  deadlineMs: number,
  update: (postId: string) => Promise<void>,
): Promise<{ attempted: number; deferred: boolean }> {
  const seen = new Set<string>();
  let attempted = 0;
  let page = firstPage;
  while (page.length > 0) {
    const fresh = page
      .map(({ member }) => member)
      .filter((postId) => !seen.has(postId));
    for (const [index, postId] of fresh.entries()) {
      if (Date.now() >= deadlineMs) {
        logQueuedUpdatesDeferred(attempted, fresh.length - index);
        return { attempted, deferred: true };
      }
      seen.add(postId);
      attempted += 1;
      await update(postId);
    }
    // A short page was the end of the range; nothing can join it mid-run.
    if (page.length < queuedUpdatePageSize) break;
    if (Date.now() >= deadlineMs) {
      logQueuedUpdatesDeferred(attempted);
      return { attempted, deferred: true };
    }
    advanceQueueCursor(cursor, page, fresh.length);
    page = await readPage();
  }
  return { attempted, deferred: false };
}

async function loadQueuedPost(
  postId: string,
  subreddit: CurrentSubreddit,
  appSettings: ServerAppSettings,
  paused: PausedSkips,
) {
  const recheckKey = getPostUpdateRecheckKey(postId);
  const recheckAt = Number(await redis.get(recheckKey));
  if (recheckAt > Date.now()) {
    paused.skipped += 1;
    paused.nextRecheckAt = Math.min(
      paused.nextRecheckAt ?? recheckAt,
      recheckAt,
    );
    return;
  }
  const subGoalData = await getSubGoalData(redis, postId);
  if (
    !isUsableSubscriberGoal(subGoalData.goal) &&
    (subGoalData.postKind === subscribeOnlyPostKind ||
      subGoalData.postKind === ctaOnlyPostKind)
  ) {
    return;
  }

  if (!isLinkId(postId)) {
    logDiagnostic("error", "scheduler_post_update_failed", {
      workflow: "post_update",
      phase: "invalid_post_id",
      postId,
    });
    await cleanupInactivePost(postId, "invalid_post_id");
    return;
  }
  const post = await reddit.getPostById(postId);
  const availability = getPostAvailability(post);
  if (availability.status === "temporarily_removed") {
    const nextCheckAt = Date.now() + temporarilyRemovedPostRecheckDelayMs;
    await redis.set(recheckKey, String(nextCheckAt), {
      expiration: new Date(nextCheckAt),
    });
    logDiagnostic("info", "subscriber_goal_update_paused", {
      workflow: "post_update",
      phase: "post_availability",
      postId,
      category: availability.category ?? "unknown",
    });
    return;
  }
  if (recheckAt) await redis.del(recheckKey);
  if (availability.status === "terminal") {
    const removedByCategory = availability.category;
    if (removedByCategory === "deleted") {
      await queueConfirmedSourceDeletionCleanup(reddit, redis, appSettings, {
        postId,
        subredditId: subreddit.id,
        subredditName: subreddit.name,
      });
    }
    await retireSubscriberGoalPost(
      redis,
      postId,
      `removedByCategory:${removedByCategory}`,
    );
    console.info(
      `[updater] accepted inactive post retirement: postId=${postId} reason=removedByCategory:${removedByCategory}`,
    );
    return;
  }

  return { post, subGoalData };
}

async function updateQueuedPost(
  postId: string,
  subreddit: CurrentSubreddit,
  appSettings: ServerAppSettings,
  fail: CronFailureReporter = ignoreCronFailure,
  tally: QueuedRunTally = { skipped: 0, archived: 0 },
): Promise<void> {
  // Detection only (R-W6-01): remembers the post as read, so a later failure
  // can report what Reddit said about its removal state.
  let observedPost: QueuedPost | undefined;
  try {
    const queued = await loadQueuedPost(postId, subreddit, appSettings, tally);
    if (!queued) return;
    const { post, subGoalData } = queued;
    observedPost = post;
    let effectiveGoal = subGoalData.goal;
    let effectiveSubscribers = subreddit.numberOfSubscribers;
    if (!isUsableSubscriberGoal(effectiveGoal)) {
      const recovery = await recoverEmergencySubscriberGoal({
        redis,
        postId,
        workflow: "post_update",
        currentSubscribers: effectiveSubscribers,
        completed: subGoalData.completedTime > 0,
      });
      effectiveGoal = recovery.goal;
      effectiveSubscribers = recovery.subscribers;
      // The post still renders; the run counts the unusable goal every
      // minute, with a repeat count and first-seen time (cron rule).
      fail(`goal_unusable:post:${postId}`);
    } else {
      effectiveSubscribers = (
        await resolveSubscriberCount(redis, effectiveSubscribers, "post_update")
      ).subscribers;
    }

    if (effectiveSubscribers >= effectiveGoal && !subGoalData.completedTime) {
      subGoalData.completedTime = await checkCompletionStatus(
        reddit,
        redis,
        postId,
      );
    }

    const completedTime = subGoalData.completedTime
      ? new Date(subGoalData.completedTime)
      : null;
    if (
      !(await recordQueuedPostOperationalState(
        postId,
        post,
        Boolean(completedTime),
        tally,
      ))
    )
      return;
    await applyTextFallback(post, {
      goal: effectiveGoal,
      subscribers: effectiveSubscribers,
      subredditName: subGoalData.subredditDisplayName ?? subreddit.name,
      completedTime,
      language: subGoalData.language,
    });
    await applyGoalPostFrameStyle(post, subGoalData.postHeight);

    if (subGoalData.completedTime) {
      await cleanupCompletedUpdate(postId);
      return;
    }

    await queueUpdate(redis, postId, new Date());
    await clearPostEditFailure(redis, postId);
  } catch (e) {
    // #508: a busy community lease in checkCompletionStatus is normal
    // contention, never a post failure.
    if (e instanceof CommunityGoalMutationInProgressError) {
      logDiagnostic("info", "scheduler_post_update_deferred", {
        workflow: "post_update",
        phase: "completion_status",
        postId,
        reason: "lock_busy",
      });
      return;
    }
    if (isLinkId(postId) && isPostAbsenceCandidate(e, postId)) {
      try {
        await handleQueuedPostAbsence(
          postId,
          subreddit,
          appSettings,
          e,
          observedPost,
        );
      } catch (absenceError) {
        const streak = await recordPostEditFailure(redis, postId, {
          capAtHourly: true,
        });
        logDiagnostic(
          "error",
          "scheduler_post_update_failed",
          {
            workflow: "post_update",
            phase: "post_unavailable",
            postId,
            ...streak,
          },
          absenceError,
        );
        fail(`post:${postId}`);
      }
      return;
    }
    // #508: cap general/non-post-specific failures at hourly backoff (with
    // the 30-day pause cap) so a short outage does not freeze goals for a day.
    const streak = await recordPostEditFailure(redis, postId, {
      capAtHourly: true,
    });
    logDiagnostic(
      "error",
      "scheduler_post_update_failed",
      {
        workflow: "post_update",
        postId,
        ...streak,
        ...(observedPost
          ? {
              ...describePostRemovalEvidence(observedPost),
              record: "R-W6-01",
            }
          : {}),
      },
      e,
    );
    fail(`post:${postId}`);
  }
}

/**
 * D13 (R-W6-01, R-S9-19): a lookup or edit failure that names this post is a
 * candidate, never proof. Retire only when a fresh read shows author deletion;
 * otherwise pause with the capped recheck and keep every goal record.
 */
async function handleQueuedPostAbsence(
  postId: LinkId,
  subreddit: CurrentSubreddit,
  appSettings: ServerAppSettings,
  error: unknown,
  observedPost: QueuedPost | undefined,
): Promise<void> {
  const lookupOutcome = classifyPostLookupError(error, postId).status;
  const confirmation = await confirmPostDeleted(reddit, postId);
  if (confirmation.confirmed) {
    if (confirmation.category === "deleted") {
      await queueConfirmedSourceDeletionCleanup(reddit, redis, appSettings, {
        postId,
        subredditId: subreddit.id,
        subredditName: subreddit.name,
      });
    }
    await retireSubscriberGoalPost(
      redis,
      postId,
      `removedByCategory:${confirmation.category}`,
    );
    console.info(
      `[updater] accepted inactive post retirement: postId=${postId} reason=removedByCategory:${confirmation.category}`,
    );
    return;
  }
  const streak = await recordPostEditFailure(redis, postId);
  logDiagnostic(
    "warn",
    "subscriber_goal_update_paused",
    {
      workflow: "post_update",
      phase: "post_unavailable",
      postId,
      lookupOutcome,
      reason: confirmation.reason,
      ...streak,
      ...(observedPost ? describePostRemovalEvidence(observedPost) : {}),
      record: "R-W6-01",
    },
    error,
  );
}

type QueuedPost = Awaited<ReturnType<typeof reddit.getPostById>>;

async function recordQueuedPostOperationalState(
  postId: string,
  post: Awaited<ReturnType<typeof reddit.getPostById>>,
  completed: boolean,
  tally: QueuedRunTally,
): Promise<boolean> {
  const archived = post.archived === true;
  const locked = post.locked === true;
  const previousOperationalState = await getPostOperationalState(redis, postId);
  if (archived) {
    await savePostOperationalState(redis, {
      postId,
      archived: true,
      locked,
      highlightBlocked: previousOperationalState?.highlightBlocked ?? false,
      updatedAt: Date.now(),
    });
    // R-W5-18: an archived post stays queued and is read every minute. It is
    // logged when it becomes archived (or its lock changes) and otherwise
    // counted in the run summary.
    tally.archived += 1;
    if (
      previousOperationalState?.archived !== true ||
      previousOperationalState.locked !== locked
    )
      logDiagnostic("info", "subscriber_goal_post_archived", {
        workflow: "post_update",
        phase: "render_skipped",
        postId,
        locked,
      });
    if (completed) {
      await cleanupCompletedUpdate(postId);
    }
    return false;
  }
  if (previousOperationalState?.archived) {
    await clearPostOperationalState(redis, postId);
    await scheduleHighlightRepair(redis, {
      delayMs: 0,
      force: true,
      reason: "post_unarchived",
      targetPostId: postId,
    });
  } else if (locked) {
    await savePostOperationalState(redis, {
      postId,
      archived: false,
      locked: true,
      highlightBlocked: false,
      updatedAt: Date.now(),
    });
    logDiagnostic("info", "subscriber_goal_post_locked", {
      workflow: "post_update",
      phase: "render_continues",
      postId,
    });
  } else {
    await clearPostOperationalState(redis, postId);
  }
  return true;
}
