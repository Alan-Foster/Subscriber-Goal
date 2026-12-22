import { getPostViewData } from "./postViewData";
import type { Request, Response, Router } from "express";
import { context, reddit, redis, realtime } from "@devvit/web/server";
import type {
  RealtimeMessage,
  SubscribeRequest,
  SubscribeResponse,
} from "../../../shared/types/api";
import { apiRoutes } from "../../../shared/routes";
import { checkCompletionStatus } from "../../data/subGoalData";
import { resolveShareUsername } from "../../utils/usernameSharePolicy";
import {
  ctaOnlyPostKind,
  subscribeOnlyPostKind,
} from "../../../shared/postKind";
import {
  getRequestJourneyId,
  recordServerSubscribeSuccess,
} from "../../analytics/goalJourneyAnalytics";
import {
  getSubscriptionAcceptanceEvidence,
  isValidSubscriptionAttemptId,
  storeSubscriptionAttemptReceipt,
} from "../../data/subscriptionAttempt";
import {
  applySubscriberTracking,
  cleanupSubscriberTracking,
  getPendingSubscriberTracking,
  getSubscriberTrackingGeneration,
  persistAcceptedSubscriberTracking,
} from "../../data/subscriberTracking";
import { isLinkId } from "../../types";
import { createOperationId, logDiagnostic } from "../../../shared/diagnostics";
import { isPostAbsenceCandidate } from "../../core/postDeletionConfirmation";
import { getPostAvailability } from "../../utils/postStatus";
import {
  resolveSubscriberCount,
  type ResolvedSubscriberCount,
} from "../../utils/subscriberCount";
import { getCurrentSubredditNsfw } from "../../utils/subredditSafety";
import { recordStatisticsConfirmedJoin } from "../../data/statisticsAnalytics";
import {
  buildState,
  buildSubscribeOnlyState,
  canUseAutomaticAction,
  type CurrentSubreddit,
  type SubGoalData,
} from "./state";
import {
  createRequestRejecter,
  localizedError,
  visitorIdentity,
} from "./request";

const rejectSubscribe = createRequestRejecter(
  apiRoutes.subscribe,
  "subscribe",
  {
    post_id_missing: [400, "errors.api.postIdMissing"],
    invalid_attempt_id: [400, "errors.join.invalidAttempt"],
    cta_only_post: [400, "errors.join.unsupported"],
    login_required: [401, "errors.join.loginRequired"],
    username_unavailable: [400, "errors.api.usernameUnavailable"],
    goal_unavailable: [400, "errors.join.goalUnavailable"],
  },
);

export function registerSubscribeRoutes(router: Router): void {
  router.post(apiRoutes.subscribe, async (req, res): Promise<void> => {
    const { postId, userId } = context;
    const journeyId = getRequestJourneyId(req);
    const operationId = createOperationId("subscribe");
    let redditAccepted = false;
    let acceptanceDurable = false;
    if (!postId) {
      rejectSubscribe(res, "post_id_missing");
      return;
    }

    try {
      logSubscribePhase(operationId, postId, "started");
      const subGoalData = await getPostViewData(postId);
      const body = req.body as SubscribeRequest | undefined;
      const attemptId = body?.attemptId;
      if (attemptId !== undefined && !isValidSubscriptionAttemptId(attemptId)) {
        rejectSubscribe(res, "invalid_attempt_id", postId);
        return;
      }
      if (attemptId) {
        logSubscribePhase(operationId, postId, "attempt_validated", {
          attemptRef: attemptId.slice(0, 8),
        });
      }
      if (subGoalData.postKind === ctaOnlyPostKind) {
        rejectSubscribe(res, "cta_only_post", postId);
        return;
      }
      if (!userId) {
        rejectSubscribe(res, "login_required", postId);
        return;
      }
      const subscriberCountReadAtMs = Date.now();
      const [username, subreddit, erasureGeneration] = await Promise.all([
        reddit.getCurrentUsername(),
        reddit.getCurrentSubreddit(),
        getSubscriberTrackingGeneration(redis, userId),
      ]);
      if (!username) {
        rejectSubscribe(res, "username_unavailable", postId);
        return;
      }
      const sourceSubredditNsfw = getCurrentSubredditNsfw(subreddit);
      const shareUsername =
        subGoalData.postKind === subscribeOnlyPostKind
          ? false // Tiny cards have no username-sharing control.
          : resolveShareUsername(
              body?.shareUsername === true,
              sourceSubredditNsfw !== false,
            );
      const { countBeforeJoin, newSubscriberCount } =
        await readJoinCounts(subreddit);
      const acceptance = attemptId
        ? await getSubscriptionAcceptanceEvidence(
            redis,
            attemptId,
            postId,
            userId,
          )
        : undefined;
      acceptanceDurable = acceptance !== undefined;
      let pending = acceptance
        ? await getPendingSubscriberTracking(redis, userId)
        : undefined;
      let trackingCreated = false;

      if (!acceptance) {
        if (await isJoinGoalUnavailable(postId)) {
          rejectSubscribe(res, "goal_unavailable", postId);
          return;
        }
        await reddit.subscribeToCurrentSubreddit();
        redditAccepted = true;
        logSubscribePhase(operationId, postId, "reddit_subscribed");
        const acceptedAt = Date.now();
        const persisted = await persistAcceptedSubscriberTracking(redis, {
          operationId,
          userId,
          postId,
          username,
          subscribers: newSubscriberCount,
          timestamp: acceptedAt,
          shareUsername,
          erasureGeneration,
          ...(attemptId ? { attemptId } : {}),
        });
        pending = persisted.operation;
        trackingCreated = persisted.created;
        acceptanceDurable = true;
        logSubscribePhase(operationId, postId, "tracking_persisted", {
          trackingCreated,
        });
      } else {
        logSubscribePhase(operationId, postId, "acceptance_replayed");
      }

      const subscriberCreated = await completeSubscribeTracking({
        req,
        operationId,
        postId,
        userId,
        subGoalData,
        attemptId,
        acceptance,
        pending,
        trackingCreated,
      });
      await sendSubscribeResponse({
        res,
        operationId,
        postId,
        subGoalData,
        subreddit,
        username,
        shareUsername,
        newSubscriberCount,
        countBeforeJoin,
        subscriberCountReadAtMs,
        subscriberCreated,
        journeyId,
      });
    } catch (error) {
      logDiagnostic(
        "error",
        "api_request_failed",
        {
          operationId,
          route: apiRoutes.subscribe,
          workflow: "subscribe",
          postId,
          status: 503,
        },
        error,
      );
      const response = localizedError("errors.join.failedReference", {
        operationId,
      });
      res.status(503).json(
        redditAccepted && !acceptanceDurable
          ? {
              ...response,
              message: `Reddit may have accepted the join, but confirmation could not be saved. Check your membership before trying again. Reference: ${operationId}`,
            }
          : response,
      );
    }
  });
}

async function readJoinCounts(subreddit: CurrentSubreddit) {
  const countBeforeJoin = await resolveSubscriberCount(
    redis,
    subreddit.numberOfSubscribers,
    "subscribe",
  );
  // Without any known count, 0 is stored and shown, and no count is sent.
  const newSubscriberCount =
    countBeforeJoin.source === "none" ? 0 : countBeforeJoin.subscribers + 1;
  return { countBeforeJoin, newSubscriberCount };
}

const logSubscribePhase = (
  operationId: string,
  postId: string,
  phase: string,
  details: Record<string, string | number | boolean> = {},
): void => {
  logDiagnostic("info", "subscribe_phase", {
    operationId,
    workflow: "subscribe",
    postId,
    phase,
    ...details,
  });
};

const runSubscribeSideEffect = async (
  operationId: string,
  postId: string,
  phase: string,
  operation: () => Promise<unknown>,
): Promise<void> => {
  try {
    await operation();
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscribe_side_effect_failed",
      { operationId, workflow: "subscribe", postId, phase },
      error,
    );
  }
};

async function isJoinGoalUnavailable(
  postId: NonNullable<typeof context.postId>,
): Promise<boolean> {
  let goalPostId = postId;
  try {
    let goal = await reddit.getPostById(goalPostId);
    if (goal?.crosspostParentId) {
      goalPostId = goal.crosspostParentId;
      goal = await reddit.getPostById(goalPostId);
    }
    return !!goal && getPostAvailability(goal).status !== "active";
  } catch (error) {
    // D13 (#347): an absence answer is treated like a removed goal: Join is
    // refused with the retryable "not available right now" message and
    // nothing is stored. That covers a miss naming this post (S1/S6/S10) and
    // a status-only absence (HTTP 404/410, or code NOT_FOUND/GONE), which
    // isPostAbsenceCandidate accepts without the post ID in the message.
    // #399 (decided): any other failure (rate limit, permission, network)
    // fails open, so Join keeps working while Reddit is degraded. A removed
    // goal is rare, and the user joins the community either way; the cost is
    // that such a join may count toward a goal that was removed. Logged at
    // warn so an outage that turns the check off is visible.
    if (isLinkId(goalPostId) && isPostAbsenceCandidate(error, goalPostId)) {
      logDiagnostic(
        "info",
        "subscribe_post_unavailable",
        {
          workflow: "subscribe",
          phase: "availability_check",
          postId: goalPostId,
          reason: "post_lookup_miss",
        },
        error,
      );
      return true;
    }
    logDiagnostic(
      "warn",
      "subscribe_post_availability_unknown",
      {
        workflow: "subscribe",
        phase: "availability_check",
        postId: goalPostId,
        reason: "lookup_failed_fail_open",
      },
      error,
    );
    return false;
  }
}

async function completeSubscribeTracking({
  req,
  operationId,
  postId,
  userId,
  subGoalData,
  attemptId,
  acceptance,
  pending,
  trackingCreated,
}: {
  req: Request;
  operationId: string;
  postId: NonNullable<typeof context.postId>;
  userId: NonNullable<typeof context.userId>;
  subGoalData: SubGoalData;
  attemptId: string | undefined;
  acceptance: Awaited<ReturnType<typeof getSubscriptionAcceptanceEvidence>>;
  pending: Awaited<ReturnType<typeof getPendingSubscriberTracking>>;
  trackingCreated: boolean;
}): Promise<boolean> {
  // Runs on a replay too: the first delivery may have failed to count the join,
  // and the attempt ID keeps an already counted one from counting again.
  if (attemptId) {
    await runSubscribeSideEffect(
      operationId,
      postId,
      "statistics_confirmed_join",
      () =>
        recordStatisticsConfirmedJoin(redis, {
          attemptId,
          postId,
          ...(visitorIdentity(req)
            ? { visitorIdentity: visitorIdentity(req) }
            : {}),
          secondaryCtaEligible:
            subGoalData.afterSubscribeAction.type !== "disabled",
          postJoinCtaEligible: canUseAutomaticAction(subGoalData),
        }),
    );
  }
  if (attemptId) {
    await storeSubscriptionAttemptReceipt(
      redis,
      attemptId,
      postId,
      userId,
      ...(acceptance ? [acceptance.expiresAt] : []),
    );
    logSubscribePhase(operationId, postId, "attempt_receipt_stored");
  }
  const trackingResult = pending
    ? await applySubscriberTracking(redis, pending)
    : "complete";
  const subscriberCreated =
    trackingCreated &&
    trackingResult !== "obsolete" &&
    trackingResult !== "invalidated";
  if (trackingCreated && pending) {
    await cleanupSubscriberTracking(redis, {
      ...pending,
      phase: "complete",
    });
  }
  logSubscribePhase(operationId, postId, "tracking_complete", {
    subscriberCreated,
  });
  return subscriberCreated;
}

async function sendSubscribeResponse({
  res,
  operationId,
  postId,
  subGoalData,
  subreddit,
  username,
  shareUsername,
  newSubscriberCount,
  countBeforeJoin,
  subscriberCountReadAtMs,
  subscriberCreated,
  journeyId,
}: {
  res: Response;
  operationId: string;
  postId: NonNullable<typeof context.postId>;
  subGoalData: SubGoalData;
  subreddit: CurrentSubreddit;
  username: string;
  shareUsername: boolean;
  newSubscriberCount: number;
  countBeforeJoin: ResolvedSubscriberCount;
  subscriberCountReadAtMs: number;
  subscriberCreated: boolean;
  journeyId: ReturnType<typeof getRequestJourneyId>;
}): Promise<void> {
  const displayedSubscriberCount = subscriberCreated
    ? newSubscriberCount
    : countBeforeJoin.subscribers;

  if (
    subscriberCreated &&
    subGoalData.postKind !== subscribeOnlyPostKind &&
    !subGoalData.fromSnapshot &&
    subGoalData.goal &&
    newSubscriberCount >= subGoalData.goal
  ) {
    await runSubscribeSideEffect(operationId, postId, "completion_check", () =>
      checkCompletionStatus(reddit, redis, postId),
    );
  }

  if (subscriberCreated && countBeforeJoin.source === "none") {
    logDiagnostic("info", "subscribe_realtime_skipped", {
      operationId,
      workflow: "subscribe",
      postId,
      phase: "realtime_publish",
      reason: "subscriber_count_unknown",
    });
  } else if (subscriberCreated) {
    const realtimeMessage: RealtimeMessage = {
      type: "sub",
      newSubscriberCount,
      // A last-known count was not read now. Without a read time, open posts
      // announce the join and keep the count they have.
      ...(countBeforeJoin.source === "current"
        ? { subscriberCountReadAtMs }
        : {}),
      ...(shareUsername ? { recentSubscriber: username } : {}),
    };
    await runSubscribeSideEffect(operationId, postId, "realtime_publish", () =>
      realtime.send("subscriber_updates", realtimeMessage),
    );
  }

  const state =
    subGoalData.postKind === subscribeOnlyPostKind
      ? await buildSubscribeOnlyState(
          postId,
          subGoalData,
          {
            subscribersOverride: displayedSubscriberCount,
            observedSubscribers: subreddit.numberOfSubscribers,
          },
          { subredditPromise: Promise.resolve(subreddit) },
        )
      : await buildState(
          postId,
          {
            subscribersOverride: displayedSubscriberCount,
            ...(subscriberCreated && shareUsername
              ? { recentSubscriberOverride: username }
              : {}),
          },
          {
            subGoalData,
            subredditPromise: Promise.resolve(subreddit),
            subscriberCountReadAtMs,
            recoveryWorkflow: "subscribe",
            recoveryRoute: apiRoutes.subscribe,
          },
        );
  logSubscribePhase(operationId, postId, "state_built");

  const journeyTelemetryHandled = await recordServerSubscribeSuccess(
    journeyId,
    state,
  );
  res.json({
    type: "subscribe",
    postId,
    state,
    journeyTelemetryHandled,
  } satisfies SubscribeResponse);
  logSubscribePhase(operationId, postId, "response_sent");
}
