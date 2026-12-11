import { redis } from "@devvit/web/server";
import { type ServerAppSettings } from "../settings";
import {
  getCorrespondingPost,
  removeCorrespondingPost,
  storeProcessedRevision,
  storeCrosspostDeletionMarker,
} from "../data/crosspostData";
import { logCrosspostEvent, toErrorMessage } from "../utils/crosspostLogs";
import { isLinkId, type LinkId, type RedditClient } from "../types";
import { type CrosspostIngestionSummary } from "./summary";
import { type PostActionEvent } from "./wikiRevisions";
import { lookupCrosspostMirror } from "./mirrorLookup";

export async function mirrorPostAction(
  appSettings: ServerAppSettings,
  summary: CrosspostIngestionSummary,
  nowMs: number,
  postAction: PostActionEvent,
): Promise<void> {
  let mirrored = false;
  try {
    if (postAction.action === "delete") {
      await storeCrosspostDeletionMarker(
        redis,
        postAction.postId,
        postAction.revisionId,
        nowMs,
      );
      await storeProcessedRevision(
        redis,
        postAction.revisionId,
        postAction.postId,
      );
      summary.crosspostsSkipped += 1;
      logCrosspostEvent({
        event: "crosspost_attempt_started",
        sourcePostId: postAction.postId,
        targetSubreddit: appSettings.promoSubreddit,
        reason: "action_delete_cleanup_queued",
        revisionId: postAction.revisionId,
      });
      return;
    }
    const crosspostId = await getCorrespondingPost(redis, postAction.postId);
    if (!crosspostId) {
      summary.crosspostsSkipped += 1;
      logCrosspostEvent({
        event: "crosspost_attempt_skipped",
        sourcePostId: postAction.postId,
        targetSubreddit: appSettings.promoSubreddit,
        reason: `action_${postAction.action}_missing_mapping`,
        revisionId: postAction.revisionId,
      });
      console.info(
        `[crosspost] no mapping found for action; marking processed: revisionId=${postAction.revisionId} action=${postAction.action} sourcePostId=${postAction.postId}`,
      );
      await storeProcessedRevision(
        redis,
        postAction.revisionId,
        postAction.postId,
      );
      return;
    }

    if (!isLinkId(crosspostId)) {
      summary.crosspostsSkipped += 1;
      logCrosspostEvent(
        {
          event: "crosspost_attempt_skipped",
          sourcePostId: postAction.postId,
          targetSubreddit: appSettings.promoSubreddit,
          crosspostId,
          reason: `action_${postAction.action}_invalid_target`,
          revisionId: postAction.revisionId,
        },
        "warn",
      );
      await removeCorrespondingPost(redis, postAction.postId);
    } else {
      const crosspost = await getCrosspostOrSkip(
        appSettings,
        summary,
        postAction,
        crosspostId,
      );
      if (crosspost) {
        const outcome = await applyMirrorModeration(
          crosspost,
          postAction.action,
        );
        mirrored = outcome.status === "mirrored";
        if (outcome.status === "terminal_context_error") {
          summary.crosspostsSkipped += 1;
          logCrosspostEvent(
            {
              event: "crosspost_attempt_skipped",
              sourcePostId: postAction.postId,
              targetSubreddit: appSettings.promoSubreddit,
              crosspostId,
              reason: `action_${postAction.action}_terminal_context_error`,
              revisionId: postAction.revisionId,
              errorMessage: outcome.errorMessage,
            },
            "warn",
          );
        }
      }
    }
    await storeProcessedRevision(
      redis,
      postAction.revisionId,
      postAction.postId,
    );
    if (mirrored) {
      summary.actionsMirrored += 1;
      logCrosspostEvent({
        event: "crosspost_attempt_succeeded",
        sourcePostId: postAction.postId,
        targetSubreddit: appSettings.promoSubreddit,
        crosspostId,
        reason: `action_${postAction.action}_mirrored`,
        revisionId: postAction.revisionId,
      });
      console.info(
        `[crosspost] mirrored action and marked processed: revisionId=${postAction.revisionId} action=${postAction.action} sourcePostId=${postAction.postId} crosspostId=${crosspostId}`,
      );
    }
  } catch (error) {
    summary.actionsFailed += 1;
    logCrosspostEvent(
      {
        event: "crosspost_attempt_failed",
        sourcePostId: postAction.postId,
        targetSubreddit: appSettings.promoSubreddit,
        reason: `action_${postAction.action}_mirror_failed`,
        revisionId: postAction.revisionId,
        errorMessage: toErrorMessage(error),
      },
      "error",
    );
  }
}

async function applyMirrorModeration(
  post: Awaited<ReturnType<RedditClient["getPostById"]>>,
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

async function getCrosspostOrSkip(
  appSettings: ServerAppSettings,
  summary: CrosspostIngestionSummary,
  postAction: PostActionEvent,
  resolvedCrosspostId: LinkId,
) {
  const expectedSubreddit = appSettings.promoSubreddit.toLowerCase();
  const mirror = await lookupCrosspostMirror(resolvedCrosspostId);
  if (
    mirror.status === "found" &&
    mirror.post.subredditName.toLowerCase() === expectedSubreddit
  ) {
    return mirror.post;
  }

  summary.crosspostsSkipped += 1;
  const reason =
    mirror.status === "missing" ? "target_missing" : "wrong_subreddit";
  logCrosspostEvent(
    {
      event: "crosspost_attempt_skipped",
      sourcePostId: postAction.postId,
      targetSubreddit: appSettings.promoSubreddit,
      crosspostId: resolvedCrosspostId,
      reason: `action_${postAction.action}_${reason}`,
      revisionId: postAction.revisionId,
      ...(mirror.status === "missing" ? { errorMessage: mirror.reason } : {}),
    },
    "warn",
  );
  await removeCorrespondingPost(redis, postAction.postId);
  return null;
}
