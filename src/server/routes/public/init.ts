import type { Request, Response, Router } from "express";
import { context, reddit, redis } from "@devvit/web/server";
import type { InitResponse } from "../../../shared/types/api";
import { apiRoutes } from "../../../shared/routes";
import { getSubGoalData } from "../../data/subGoalData";
import { isTrackedSubscriber } from "../../data/subscriberStats";
import { getSavedSubredditIcon } from "../../utils/subredditIcon";
import {
  type PostKind,
  ctaOnlyPostKind,
  subscribeOnlyPostKind,
} from "../../../shared/postKind";
import { isSubredditBlacklisted } from "../../utils/subredditBlacklist";
import { createOperationId, logDiagnostic } from "../../../shared/diagnostics";
import {
  recordStatisticsLoad,
  type StatisticsExposure,
} from "../../data/statisticsAnalytics";
import {
  type InitTimings,
  type CurrentSubreddit,
  type SubGoalData,
  timedInitOperation,
  setInitServerTiming,
  loadCurrentUser,
  buildState,
  buildTinyInit,
} from "./state";
import { localizedError, requestHeader, visitorIdentity } from "./request";

export function registerInitRoutes(router: Router): void {
  router.get(apiRoutes.init, handleInit);
}

function ctaDisplayMode(req: Request) {
  const hint = req.header?.("X-SG-CTA-Display");
  return hint === "wide" || hint === "button-only" ? hint : "init";
}

async function handleInit(req: Request, res: Response): Promise<void> {
  const initStartedAt = performance.now();
  const initTimings: InitTimings = {};
  const { postId } = context;
  if (!postId) {
    logDiagnostic("warn", "api_validation_failed", {
      route: apiRoutes.init,
      workflow: "init",
      phase: "missing_post_id",
      status: 400,
    });
    setInitServerTiming(res, initTimings, initStartedAt);
    res.status(400).json(localizedError("errors.api.postIdMissing"));
    return;
  }

  try {
    const subscriberCountReadAtMs = Date.now();
    const subredditPromise = timedInitOperation(initTimings, "subreddit", () =>
      reddit.getCurrentSubreddit(),
    );
    const goalDataPromise = timedInitOperation(initTimings, "goal_data", () =>
      getSubGoalData(redis, postId, context.postData),
    );
    const trackedSubscriberPromise = timedInitOperation(
      initTimings,
      "subscriber_status",
      () =>
        context.userId
          ? isTrackedSubscriber(redis, context.userId)
          : Promise.resolve(false),
    );
    const blacklistPromise = timedInitOperation(
      initTimings,
      "blacklist",
      async () => {
        const subredditName =
          context.subredditName ?? (await subredditPromise).name;
        return await isSubredditBlacklisted(redis, subredditName);
      },
    );
    const { userContextPromise, subredditIconPromise } = startFullPostReads(
      goalDataPromise,
      subredditPromise,
      initTimings,
    );
    // Compact activity only needs a permitted post and its preset. Pass the
    // pending reads through so it can run while Reddit resolves the count.
    const compactStatePromise = Promise.all([
      goalDataPromise,
      blacklistPromise,
    ]).then(([subGoalData, blocked]) => {
      if (blocked || !isCompactPost(subGoalData.postKind)) return undefined;
      return buildCompactInit(
        req,
        postId,
        subGoalData,
        subredditPromise,
        trackedSubscriberPromise,
      );
    });
    const [
      blacklistResult,
      goalDataResult,
      subredditResult,
      subscriberResult,
      userContextResult,
      subredditIconResult,
      compactStateResult,
    ] = await Promise.allSettled([
      blacklistPromise,
      goalDataPromise,
      subredditPromise,
      trackedSubscriberPromise,
      userContextPromise,
      subredditIconPromise,
      compactStatePromise,
    ]);
    if (blacklistResult.status === "rejected") {
      throw blacklistResult.reason;
    }
    if (blacklistResult.value) {
      setInitServerTiming(res, initTimings, initStartedAt);
      res.status(403).json(localizedError("errors.content.prohibited"));
      return;
    }
    if (goalDataResult.status === "rejected") {
      throw goalDataResult.reason;
    }
    if (subredditResult.status === "rejected") {
      throw subredditResult.reason;
    }
    if (subscriberResult.status === "rejected") {
      throw subscriberResult.reason;
    }
    if (userContextResult.status === "rejected") {
      throw userContextResult.reason;
    }
    if (subredditIconResult.status === "rejected") {
      throw subredditIconResult.reason;
    }
    if (compactStateResult.status === "rejected")
      throw compactStateResult.reason;
    const state =
      compactStateResult.value ??
      (await buildState(postId, undefined, {
        subGoalData: goalDataResult.value,
        subredditPromise: Promise.resolve(subredditResult.value),
        subscriberCountReadAtMs,
        trackedSubscriberPromise: Promise.resolve(subscriberResult.value),
        userContextPromise: Promise.resolve(userContextResult.value),
        ...(subredditIconResult.value === null
          ? {}
          : {
              subredditIconPromise: Promise.resolve(subredditIconResult.value),
            }),
        timings: initTimings,
        recoveryWorkflow: "init",
        recoveryRoute: apiRoutes.init,
      }));
    setInitServerTiming(res, initTimings, initStartedAt);
    res.json({
      type: "init",
      postId,
      state,
    } satisfies InitResponse);
    await recordInitStatistics(req, postId, state, subscriberResult.value);
  } catch (error) {
    const operationId = createOperationId("init");
    logDiagnostic(
      "error",
      "api_request_failed",
      {
        operationId,
        route: apiRoutes.init,
        workflow: "init",
        postId,
        status: 503,
      },
      error,
    );
    setInitServerTiming(res, initTimings, initStartedAt);
    res
      .status(503)
      .json(localizedError("errors.api.initializationFailed", { operationId }));
  }
}

function buildCompactInit(
  req: Request,
  postId: string,
  subGoalData: SubGoalData,
  subredditPromise: Promise<CurrentSubreddit>,
  trackedSubscriberPromise: Promise<boolean>,
) {
  const display = req.header?.("X-SG-Tiny-Display");
  if (
    subGoalData.postKind === subscribeOnlyPostKind &&
    (display === "wide" || display === "button-only")
  ) {
    return buildTinyInit(
      postId,
      subGoalData,
      subredditPromise,
      trackedSubscriberPromise,
      display,
    );
  }
  return buildState(postId, undefined, {
    subGoalData,
    ctaMode: ctaDisplayMode(req),
    subredditPromise,
    trackedSubscriberPromise,
  });
}

function isCompactPost(kind: PostKind) {
  return kind === subscribeOnlyPostKind || kind === ctaOnlyPostKind;
}

function startFullPostReads(
  goalDataPromise: Promise<SubGoalData>,
  subredditPromise: Promise<CurrentSubreddit>,
  initTimings: InitTimings,
) {
  const userContextPromise = goalDataPromise.then(async (subGoalData) =>
    !isCompactPost(subGoalData.postKind)
      ? await loadCurrentUser(initTimings, "init")
      : {
          user: null,
          moderatorInstallPromoEligible: false,
          isModerator: false,
          moderatedSubreddits: [],
        },
  );
  const subredditIconPromise = Promise.all([
    goalDataPromise,
    subredditPromise,
  ]).then(async ([subGoalData, subreddit]) =>
    !isCompactPost(subGoalData.postKind)
      ? await timedInitOperation(initTimings, "icon", () =>
          getSavedSubredditIcon(redis, subreddit),
        )
      : null,
  );
  return { userContextPromise, subredditIconPromise };
}

async function recordInitStatistics(
  req: Request,
  postId: NonNullable<typeof context.postId>,
  state: InitResponse["state"],
  appTrackedSubscribed: boolean,
): Promise<void> {
  const loadEventId = requestHeader(req, "X-SG-Event-ID");
  if (loadEventId) {
    try {
      const identity = visitorIdentity(req);
      await recordStatisticsLoad(redis, {
        eventId: loadEventId,
        postId,
        appTrackedSubscribed,
        exposure: statisticsExposure(
          state,
          appTrackedSubscribed,
          Boolean(context.userId),
        ),
        ...(identity ? { visitorIdentity: identity } : {}),
      });
    } catch (error) {
      logDiagnostic(
        "warn",
        "statistics_event_failed",
        { workflow: "statistics", phase: "load" },
        error,
      );
    }
  }
}

/**
 * Which tracked buttons this load shows, mirroring the client layouts.
 * Signed-in viewers who have not joined see the follow-up CTA beside Join on
 * active regular and short goals; logged-out viewers see sign-in buttons
 * instead, and Tiny posts show Join alone until the viewer joins. Subscribers
 * on active regular and short goals see the Post-join button too.
 */
function statisticsExposure(
  state: InitResponse["state"],
  appTrackedSubscribed: boolean,
  signedIn: boolean,
): StatisticsExposure {
  const ctaConfigured = state.afterSubscribeAction.type !== "disabled";
  if (state.postHeight === "cta") return ctaConfigured ? "cta_only" : "none";
  const activeGoal =
    state.postHeight !== "tiny" && state.completedTime === null;
  if (appTrackedSubscribed) {
    if (!ctaConfigured) return "none";
    return activeGoal && signedIn
      ? "secondary_and_post_join_cta"
      : "secondary_cta";
  }
  if (state.postHeight !== "tiny" && !activeGoal) return "none";
  return ctaConfigured && signedIn && state.postHeight !== "tiny"
    ? "join_and_secondary_cta"
    : "join";
}
