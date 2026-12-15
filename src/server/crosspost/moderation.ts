import { redis } from "@devvit/web/server";
import { type ServerAppSettings } from "../settings";
import {
  getCorrespondingPost,
  isProcessedRevision,
  removeCorrespondingPost,
  storeProcessedRevision,
  storeCrosspostDeletionMarker,
} from "../data/crosspostData";
import {
  findPendingMirror,
  getRetainedAction,
  listDueRetainedActions,
  recordLatestAction,
  removeRetainedAction,
  storeRetainedAction,
  type RetainedAction,
} from "../data/crosspostActions";
import { getExponentialJobBackoffCap } from "../jobs/backoff";
import {
  logCrosspostEvent,
  toErrorMessage,
  type CrosspostLogLevel,
  type CrosspostLogPayload,
} from "../utils/crosspostLogs";
import { isLinkId, type RedditClient } from "../types";
import { type CrosspostIngestionSummary } from "./summary";
import { type PostActionEvent } from "./wikiRevisions";
import { lookupCrosspostMirror } from "./mirrorLookup";

export type ModerationRun = {
  appSettings: ServerAppSettings;
  summary: CrosspostIngestionSummary;
  nowMs: number;
  batchSize: number;
  retryWindowMs: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
};

type MirrorPost = Awaited<ReturnType<RedditClient["getPostById"]>>;

/**
 * Applies the Wiki's actions plus stored ones that are due, oldest first.
 * Returns the revisions that are neither finished nor stored for a retry.
 */
export async function mirrorPostActions(
  run: ModerationRun,
  wikiActions: PostActionEvent[],
): Promise<Set<string>> {
  const actions = new Map(wikiActions.map((item) => [item.revisionId, item]));
  for (const retained of await listDueRetainedActions(
    redis,
    run.nowMs,
    run.batchSize,
  )) {
    if (actions.has(retained.revisionId)) continue;
    if (await isProcessedRevision(redis, retained.revisionId))
      await removeRetainedAction(redis, retained.revisionId);
    else actions.set(retained.revisionId, retained);
  }
  // Same-date actions keep their order: remove, approve, delete.
  const ordered = [...actions.values()].sort(
    (a, b) => (a.revisionDateMs ?? 0) - (b.revisionDateMs ?? 0),
  );
  const newestBySource = new Map<string, number>();
  for (const { postId, action, revisionDateMs } of ordered)
    if (action !== "delete" && revisionDateMs !== undefined)
      newestBySource.set(postId, revisionDateMs);

  const unhandled = new Set<string>();
  for (const postAction of ordered) {
    const handled = await mirrorPostAction(
      run,
      postAction,
      newestBySource.get(postAction.postId),
    );
    if (!handled) unhandled.add(postAction.revisionId);
  }
  return unhandled;
}

/** Returns false only when the action is neither finished nor stored. */
export async function mirrorPostAction(
  run: ModerationRun,
  postAction: PostActionEvent,
  newestKnownMs = postAction.revisionDateMs,
): Promise<boolean> {
  try {
    if (postAction.action === "delete") {
      await queueMirrorDeletion(run, postAction);
      return true;
    }
    const retained = await getRetainedAction(redis, postAction.revisionId);
    if (retained && retained.nextAttemptMs > run.nowMs) return true;

    const latestMs = await recordLatestAction(
      redis,
      postAction.postId,
      newestKnownMs,
    );
    if (
      postAction.revisionDateMs !== undefined &&
      latestMs !== undefined &&
      postAction.revisionDateMs < latestMs
    ) {
      run.summary.crosspostsSkipped += 1;
      logAction(run, postAction, "info", "superseded");
      await finishAction(postAction);
      return true;
    }
    await applyAction(run, postAction, postAction.action, retained);
    return true;
  } catch (error) {
    // diagnostic-allow-silent: retainFailedAction logs every failure.
    return await retainFailedAction(run, postAction, error);
  }
}

async function queueMirrorDeletion(
  run: ModerationRun,
  postAction: PostActionEvent,
): Promise<void> {
  await storeCrosspostDeletionMarker(
    redis,
    postAction.postId,
    postAction.revisionId,
    run.nowMs,
  );
  await finishAction(postAction);
  run.summary.crosspostsSkipped += 1;
  logCrosspostEvent({
    event: "crosspost_attempt_started",
    sourcePostId: postAction.postId,
    targetSubreddit: run.appSettings.promoSubreddit,
    reason: "action_delete_cleanup_queued",
    revisionId: postAction.revisionId,
  });
}

async function applyAction(
  run: ModerationRun,
  postAction: PostActionEvent,
  action: "remove" | "approve",
  retained: RetainedAction | undefined,
): Promise<void> {
  const mappedId = await getCorrespondingPost(redis, postAction.postId);
  const target = await findMirror(run, postAction, mappedId);
  if (!target.post) {
    if (await waitForMapping(run, postAction, retained)) return;
    run.summary.crosspostsSkipped += 1;
    logAction(run, postAction, "warn", target.reason, {
      ...(mappedId ? { crosspostId: mappedId } : {}),
      ...(target.errorMessage ? { errorMessage: target.errorMessage } : {}),
    });
    await finishAction(postAction);
    return;
  }

  const crosspostId = target.post.id;
  const outcome = await applyMirrorModeration(target.post, action);
  await finishAction(postAction);
  if (outcome.status === "terminal_context_error") {
    run.summary.crosspostsSkipped += 1;
    logAction(run, postAction, "warn", "terminal_context_error", {
      crosspostId,
      errorMessage: outcome.errorMessage,
    });
    return;
  }
  run.summary.actionsMirrored += 1;
  logCrosspostEvent({
    event: "crosspost_attempt_succeeded",
    sourcePostId: postAction.postId,
    targetSubreddit: run.appSettings.promoSubreddit,
    crosspostId,
    reason: `action_${action}_mirrored`,
    revisionId: postAction.revisionId,
  });
}

/** Finds the mapped hub post, and clears a mapping that can't be used. */
async function findMirror(
  run: ModerationRun,
  postAction: PostActionEvent,
  mappedId: string | undefined,
): Promise<
  | { post: MirrorPost }
  | { post?: undefined; reason: string; errorMessage?: string }
> {
  if (mappedId === undefined || mappedId === null)
    return { reason: "missing_mapping" };
  if (!isLinkId(mappedId)) {
    await removeCorrespondingPost(redis, postAction.postId);
    return { reason: "invalid_target" };
  }
  const mirror = await lookupCrosspostMirror(mappedId);
  if (
    mirror.status === "found" &&
    mirror.post.subredditName.toLowerCase() ===
      run.appSettings.promoSubreddit.toLowerCase()
  ) {
    return { post: mirror.post };
  }
  await removeCorrespondingPost(redis, postAction.postId);
  return mirror.status === "missing"
    ? { reason: "target_missing", errorMessage: mirror.reason }
    : { reason: "wrong_subreddit" };
}

/**
 * R-W7-06: a hub post can exist before its mapping is saved. The action waits
 * for as long as the pending entry that may own one, and is checked again when
 * that entry is next due.
 */
async function waitForMapping(
  run: ModerationRun,
  postAction: PostActionEvent,
  retained: RetainedAction | undefined,
): Promise<boolean> {
  const pending = await findPendingMirror(
    redis,
    run.appSettings.promoSubreddit,
    postAction.postId,
  );
  if (!pending) return false;
  const waiting = nextRetained(
    run,
    postAction,
    retained,
    "waiting_for_mapping",
  );
  await storeRetainedAction(redis, {
    ...waiting,
    nextAttemptMs:
      pending.nextAttemptMs > run.nowMs
        ? pending.nextAttemptMs
        : run.nowMs + run.retryBaseDelayMs,
  });
  run.summary.crosspostsSkipped += 1;
  logAction(run, postAction, "info", "waiting_for_mapping", {
    attemptCount: waiting.attemptCount,
    firstSeenMs: waiting.firstSeenMs,
    ...(pending.createdCrosspostId
      ? { crosspostId: pending.createdCrosspostId }
      : {}),
  });
  return true;
}

// R-W7-07: failures are counted and stop after the crosspost retry window. A
// deletion that can't be recorded never stops: only its marker is final.
async function retainFailedAction(
  run: ModerationRun,
  postAction: PostActionEvent,
  error: unknown,
): Promise<boolean> {
  run.summary.actionsFailed += 1;
  const errorMessage = toErrorMessage(error);
  let logged = false;
  const logFailure = (reason: string, fields: ActionLogFields = {}): void => {
    logged = true;
    logAction(
      run,
      postAction,
      "error",
      reason,
      { errorMessage, ...fields },
      "crosspost_attempt_failed",
    );
  };
  try {
    const next = nextRetained(
      run,
      postAction,
      await getRetainedAction(redis, postAction.revisionId),
      "mirror_failed",
    );
    const { attemptCount, firstSeenMs } = next;
    if (
      postAction.action !== "delete" &&
      run.nowMs - firstSeenMs >= run.retryWindowMs
    ) {
      await finishAction(postAction);
      logFailure("mirror_exhausted", { attemptCount, firstSeenMs });
      return true;
    }
    logFailure("mirror_failed", { attemptCount, firstSeenMs });
    await storeRetainedAction(redis, next);
    return true;
  } catch (retainError) {
    // diagnostic-allow-silent: logFailure logs it as action_*_retry_not_saved.
    if (!logged) logFailure("mirror_failed");
    logFailure("retry_not_saved", {
      errorMessage: toErrorMessage(retainError),
    });
    return false;
  }
}

function nextRetained(
  run: ModerationRun,
  postAction: PostActionEvent,
  previous: RetainedAction | undefined,
  state: RetainedAction["state"],
): RetainedAction {
  // Waiting and failing are counted apart, so a long wait doesn't use up the
  // failure window.
  const same = previous?.state === state ? previous : undefined;
  const attemptCount = (same?.attemptCount ?? 0) + 1;
  return {
    revisionId: postAction.revisionId,
    postId: postAction.postId,
    action: postAction.action,
    ...(postAction.revisionDateMs !== undefined
      ? { revisionDateMs: postAction.revisionDateMs }
      : {}),
    state,
    attemptCount,
    firstSeenMs: same?.firstSeenMs ?? run.nowMs,
    // One failure is retried by the next run; only repeats back off.
    nextAttemptMs:
      attemptCount === 1
        ? run.nowMs
        : run.nowMs +
          getExponentialJobBackoffCap(
            { baseMs: run.retryBaseDelayMs, maxMs: run.retryMaxDelayMs },
            attemptCount - 1,
          ),
  };
}

async function finishAction(postAction: PostActionEvent): Promise<void> {
  await storeProcessedRevision(redis, postAction.revisionId, postAction.postId);
  await removeRetainedAction(redis, postAction.revisionId);
}

type ActionLogFields = Pick<
  CrosspostLogPayload,
  "crosspostId" | "errorMessage" | "attemptCount" | "firstSeenMs"
>;

function logAction(
  run: ModerationRun,
  postAction: PostActionEvent,
  level: CrosspostLogLevel,
  reason: string,
  fields: ActionLogFields = {},
  event:
    | "crosspost_attempt_skipped"
    | "crosspost_attempt_failed" = "crosspost_attempt_skipped",
): void {
  logCrosspostEvent(
    {
      event,
      sourcePostId: postAction.postId,
      targetSubreddit: run.appSettings.promoSubreddit,
      reason: `action_${postAction.action}_${reason}`,
      revisionId: postAction.revisionId,
      ...fields,
    },
    level,
  );
}

async function applyMirrorModeration(
  post: MirrorPost,
  action: "remove" | "approve",
) {
  try {
    if (action === "remove") await post.remove(false);
    else await post.approve();
    return { status: "mirrored" } as const;
  } catch (error) {
    const errorMessage = toErrorMessage(error);
    // Preserve the existing terminal handling for a mutation rejected in this context.
    if (/only allowed inside (the )?current subreddit/i.test(errorMessage)) {
      return { status: "terminal_context_error", errorMessage } as const;
    }
    throw error;
  }
}
