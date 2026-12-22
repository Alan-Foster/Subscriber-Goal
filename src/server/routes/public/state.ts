import {
  defaultAfterSubscribeAction,
  getEffectiveAfterSubscribeActions,
} from "../../../shared/afterSubscribeAction";
import type { Response } from "express";
import { context, reddit, redis } from "@devvit/web/server";
import type {
  CtaOnlyState,
  SubGoalState,
  SubscribeOnlyState,
} from "../../../shared/types/api";
import { getPublicAppSettings } from "../../settings";
import { getSubGoalData } from "../../data/subGoalData";
import { isTrackedSubscriber } from "../../data/subscriberStats";
import {
  observeDailySubscriberCount,
  readDailySubscriberGrowth,
  readGrowthBaseline,
  unknownSubscriberGrowth,
} from "../../data/subscriberDailyStats";
import {
  isKnownSubscriberCount,
  logUnknownSubscriberCount,
  resolveSubscriberCount,
} from "../../utils/subscriberCount";
import {
  fallbackSubredditIcon,
  getSavedSubredditIcon,
} from "../../utils/subredditIcon";
import { getSubredditIcon, withTimeout } from "../../utils/redditUtils";
import {
  ctaOnlyPostKind,
  subscribeOnlyPostKind,
  subscriberGoalPostKind,
} from "../../../shared/postKind";
import {
  getCtaActivityMetric,
  isClickActivityPreset,
} from "../../data/ctaActivity";
import { logDiagnostic } from "../../../shared/diagnostics";
import {
  getCurrentSubredditNsfw,
  isNsfwOrUnknown,
} from "../../utils/subredditSafety";
import { canViewCurrentSubredditStatistics } from "../../utils/statisticsAuthorization";
import {
  isUsableSubscriberGoal,
  recoverEmergencySubscriberGoal,
} from "../../utils/emergencyGoalRecovery";

type InitTimingName =
  | "goal_data"
  | "blacklist"
  | "subreddit"
  | "user"
  | "subscriber_status"
  | "icon";

export type InitTimings = Partial<Record<InitTimingName, number>>;

export const timedInitOperation = async <T>(
  timings: InitTimings | undefined,
  name: InitTimingName,
  operation: () => Promise<T>,
): Promise<T> => {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    if (timings) timings[name] = performance.now() - startedAt;
  }
};

export const setInitServerTiming = (
  res: Response,
  timings: InitTimings,
  startedAt: number,
): void => {
  const names: InitTimingName[] = [
    "goal_data",
    "blacklist",
    "subreddit",
    "user",
    "subscriber_status",
    "icon",
  ];
  const entries = names.map(
    (name) => `${name};dur=${(timings[name] ?? 0).toFixed(1)}`,
  );
  entries.push(`total;dur=${(performance.now() - startedAt).toFixed(1)}`);
  res.setHeader?.("Server-Timing", entries.join(", "));
};

export type CurrentSubreddit = Awaited<
  ReturnType<typeof reddit.getCurrentSubreddit>
>;

export type SubGoalData = Awaited<ReturnType<typeof getSubGoalData>>;

type CurrentUserContext = {
  user: { id: string; username: string } | null;
  moderatorInstallPromoEligible: boolean;
  isModerator: boolean;
  moderatedSubreddits: string[];
  statisticsUnavailable?: boolean;
};

type BuildStateDependencies = {
  progressive?: boolean;
  ctaMode?: "button-only" | "wide" | "init";
  subGoalData?: SubGoalData;
  subredditPromise?: Promise<CurrentSubreddit>;
  subscriberCountReadAtMs?: number;
  trackedSubscriberPromise?: Promise<boolean>;
  userContextPromise?: Promise<CurrentUserContext>;
  subredditIconPromise?: Promise<string>;
  timings?: InitTimings;
  recoveryWorkflow?: string;
  requireCompleteRefresh?: boolean;
  recoveryRoute?: string;
};

// Bound optional viewer enrichment on init and after an accepted Join.
const profileTimeoutMs = 750;
// Match only our deadline, even if the SDK rejects with a similar message.
class IdentityTimeoutError extends Error {
  constructor() {
    super("Viewer identity lookup timed out");
  }
}

export const loadCurrentUser = async (
  timings: InitTimings | undefined,
  route: "init" | "refresh" | "subscribe",
): Promise<CurrentUserContext> => {
  if (!context.userId) {
    return {
      user: null,
      moderatorInstallPromoEligible: false,
      isModerator: false,
      moderatedSubreddits: [],
    };
  }

  return await timedInitOperation(timings, "user", async () => {
    const deadline = Date.now() + profileTimeoutMs;
    const fallback: CurrentUserContext = {
      user: null,
      // A display name alone can match the developer exception in the statistics check.
      statisticsUnavailable: route !== "refresh",
      moderatorInstallPromoEligible: false,
      isModerator: false,
      moderatedSubreddits: [],
    };
    let phase: "profile" | "username" = "profile";
    const lookup = async <T>(read: () => Promise<T>): Promise<T> => {
      if (route === "refresh") return await read();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new IdentityTimeoutError();
      return await withTimeout(read(), remaining, new IdentityTimeoutError());
    };
    try {
      const currentUser = await lookup(() => reddit.getCurrentUser()).catch(
        (error: unknown) => {
          if (error instanceof IdentityTimeoutError) throw error;
          logDiagnostic(
            "warn",
            "moderator_install_promo_eligibility_failed",
            {
              workflow: "moderator_install_promo",
              phase: "eligibility",
              authenticated: true,
              eligible: false,
            },
            error,
          );
          return undefined;
        },
      );
      if (currentUser?.username) {
        const moderatorInstallPromoEligible = currentUser.isModerator === true;
        return {
          user: {
            id: context.userId as string,
            username: currentUser.username,
          },
          moderatorInstallPromoEligible,
          isModerator: moderatorInstallPromoEligible,
          moderatedSubreddits:
            currentUser.modPermissions instanceof Map
              ? [...currentUser.modPermissions.keys()]
              : [],
        };
      }
      phase = "username";
      const username = await lookup(() => reddit.getCurrentUsername());
      return username
        ? { ...fallback, user: { id: context.userId as string, username } }
        : fallback;
    } catch (error) {
      logDiagnostic(
        "warn",
        "username_lookup_failed",
        {
          workflow: "post_view",
          phase,
          postId: context.postId,
          route,
          ...(error instanceof IdentityTimeoutError
            ? { reason: "profile_timeout" }
            : {}),
        },
        error,
      );
      if (route === "refresh") throw error;
      return fallback;
    }
  });
};

/** Active regular and short goals offer a Post-join button to subscribers. */
export function canUseAutomaticAction(subGoalData: SubGoalData): boolean {
  return (
    subGoalData.postKind === subscriberGoalPostKind &&
    (subGoalData.postHeight === "regular" ||
      subGoalData.postHeight === "short") &&
    !subGoalData.completedTime
  );
}

export const buildState = async (
  postId: string,
  options?: {
    subscribersOverride?: number;
    recentSubscriberOverride?: string;
  },
  dependencies: BuildStateDependencies = {},
): Promise<SubGoalState> => {
  const subGoalData =
    dependencies.subGoalData ??
    (await getSubGoalData(redis, postId, context.postData));
  if (subGoalData.postKind === subscribeOnlyPostKind) {
    return await buildSubscribeOnlyState(postId, subGoalData, undefined, {
      subredditPromise: dependencies.subredditPromise,
      trackedSubscriberPromise: dependencies.trackedSubscriberPromise,
    });
  }
  if (subGoalData.postKind === ctaOnlyPostKind) {
    return await buildCtaOnlyState(
      postId,
      subGoalData,
      dependencies.subredditPromise,
      dependencies.ctaMode,
    );
  }

  const {
    subreddit,
    subscribed,
    subredditIcon,
    userContext,
    progress,
    detailsPending,
  } = await readGoalDetails(
    postId,
    subGoalData,
    dependencies,
    options?.subscribersOverride,
  );
  const { goal, subscribers, subscriberCountReadAtMs } = progress;
  const appSettings = getPublicAppSettings();
  const canViewStatistics =
    !userContext.statisticsUnavailable &&
    userContext.user !== null &&
    (await canViewCurrentSubredditStatistics(
      reddit,
      context.userId,
      subreddit.name,
      {
        username: userContext.user.username,
        isModerator: userContext.isModerator,
        moderatedSubreddits: userContext.moderatedSubreddits,
      },
    ));

  const subredditNsfw = getCurrentSubredditNsfw(subreddit);
  const actions = effectiveGoalActions(subGoalData, subreddit);
  return {
    ...(detailsPending ? { detailsPending: true as const } : {}),
    goal,
    recentSubscriber:
      subredditNsfw === false
        ? (options?.recentSubscriberOverride ??
          (subGoalData.recentSubscriber || null))
        : null,
    completedTime: subGoalData.completedTime ? subGoalData.completedTime : null,
    headerText: subGoalData.headerText ?? null,
    colorTheme: subGoalData.colorTheme,
    afterSubscribeAction: actions.primary,
    automaticAfterSubscribeAction: actions.secondary,
    trackCtaClicks: isClickActivityPreset(subGoalData.afterSubscribePreset),
    postHeight: subGoalData.postHeight === "short" ? "short" : "regular",
    language: subGoalData.language,
    subscribed,
    moderatorInstallPromoEligible: userContext.moderatorInstallPromoEligible,
    canViewStatistics,
    user: userContext.user,
    authenticated: Boolean(context.userId),
    appSettings,
    subreddit: {
      id: subreddit.id,
      name: subGoalData.subredditDisplayName ?? subreddit.name,
      icon: subredditIcon,
      subscribers,
      ...(subscriberCountReadAtMs === undefined
        ? {}
        : { subscriberCountReadAtMs }),
      isNsfw: isNsfwOrUnknown(subredditNsfw),
    },
  };
};

// Optional work gets one shared allowance after the mandatory init reads.
// Other callers and completed posts retain the full state contract.
async function readGoalDetails(
  postId: string,
  subGoalData: SubGoalData,
  dependencies: BuildStateDependencies,
  override: number | undefined,
) {
  const subscriberCountRequestedAtMs = Date.now();
  const subredditPromise =
    dependencies.subredditPromise ?? reddit.getCurrentSubreddit();
  const userPromise =
    dependencies.userContextPromise ??
    loadCurrentUser(
      dependencies.timings,
      dependencies.requireCompleteRefresh ? "refresh" : "subscribe",
    );
  const subscribedPromise =
    dependencies.trackedSubscriberPromise ??
    (context.userId
      ? timedInitOperation(dependencies.timings, "subscriber_status", () =>
          isTrackedSubscriber(redis, context.userId as string),
        )
      : Promise.resolve(false));
  const iconPromise =
    dependencies.subredditIconPromise ??
    timedInitOperation(dependencies.timings, "icon", async () => {
      const subreddit = await subredditPromise;
      if (!dependencies.requireCompleteRefresh)
        return await getSavedSubredditIcon(redis, subreddit);
      return await getSubredditIcon(
        reddit,
        subreddit.id,
        (subreddit as { settings?: { communityIcon?: string } }).settings,
        undefined,
        undefined,
        dependencies.requireCompleteRefresh,
      );
    });

  const progressive = dependencies.progressive && !subGoalData.completedTime;
  const progressPromise = subredditPromise.then((subreddit) =>
    resolveGoalAndCount(postId, subGoalData, dependencies, {
      live: subreddit.numberOfSubscribers,
      override,
      // An unknown count was not read now, so it gets no read time.
      readAtMs: isKnownSubscriberCount(subreddit.numberOfSubscribers)
        ? (dependencies.subscriberCountReadAtMs ?? subscriberCountRequestedAtMs)
        : undefined,
    }),
  );
  const [subreddit, subscribed, icon, viewer, counts] = await Promise.all([
    subredditPromise,
    subscribedPromise,
    goalDetail(iconPromise, progressive, "icon", postId),
    goalDetail(userPromise, progressive, "user", postId),
    goalDetail(progressPromise, progressive, "progress", postId),
  ]);
  const userContext: CurrentUserContext = viewer ?? {
    user: null,
    moderatorInstallPromoEligible: false,
    isModerator: false,
    moderatedSubreddits: [],
    statisticsUnavailable: true,
  };
  const progress = counts ?? {
    goal: isUsableSubscriberGoal(subGoalData.goal) ? subGoalData.goal : null,
    subscribers: null,
    subscriberCountReadAtMs: undefined,
  };
  return {
    subreddit,
    subscribed,
    subredditIcon: icon ?? fallbackSubredditIcon,
    userContext,
    progress,
    detailsPending: !viewer || !counts || icon === undefined,
  };
}

async function goalDetail<T>(
  read: Promise<T>,
  progressive: boolean | undefined,
  phase: string,
  postId: string,
) {
  if (!progressive) return await read;
  const timeout = new Error("Goal detail deferred");
  try {
    return await withTimeout(read, 50, timeout);
  } catch (error) {
    if (error !== timeout) throw error;
    logDiagnostic("info", "goal_detail_deferred", {
      workflow: "post_view",
      phase,
      postId,
      reason: "deadline",
    });
    return undefined;
  }
}

// Falls back to emergency recovery when the stored goal is unusable. A stored
// or default count wasn't read now, so it carries no read time and can't
// outrank a newer live count on an open client (#436).
async function resolveGoalAndCount(
  postId: string,
  subGoalData: SubGoalData,
  dependencies: BuildStateDependencies,
  count: {
    live: number;
    override: number | undefined;
    readAtMs: number | undefined;
  },
): Promise<{
  goal: number;
  subscribers: number;
  subscriberCountReadAtMs: number | undefined;
}> {
  if (isUsableSubscriberGoal(subGoalData.goal)) {
    return {
      goal: subGoalData.goal,
      subscribers:
        count.override ??
        (await resolveSubscriberCount(redis, count.live, "post_view"))
          .subscribers,
      subscriberCountReadAtMs: count.readAtMs,
    };
  }
  const recovery = await recoverEmergencySubscriberGoal({
    redis,
    postId,
    workflow: dependencies.recoveryWorkflow ?? "subscriber_goal_state",
    ...(dependencies.recoveryRoute
      ? { route: dependencies.recoveryRoute }
      : {}),
    currentSubscribers: count.override ?? count.live,
    completed: subGoalData.completedTime > 0,
  });
  return {
    goal: recovery.goal,
    subscribers: recovery.subscribers,
    subscriberCountReadAtMs:
      recovery.subscriberCountSource === "current" ? count.readAtMs : undefined,
  };
}

function tinyActionState(
  data: SubGoalData,
  subreddit: { name: string; nsfw?: boolean },
  subscribed: boolean,
) {
  const afterSubscribeAction = effectiveGoalActions(data, subreddit).primary;
  return {
    colorTheme: data.colorTheme,
    afterSubscribeAction,
    trackCtaClicks: isClickActivityPreset(data.afterSubscribePreset),
    postHeight: "tiny" as const,
    promoSubreddit: getPublicAppSettings().promoSubreddit,
    language: data.language,
    subscribed,
    authenticated: Boolean(context.userId),
  };
}

async function tinyGrowthBaseline(postId: string) {
  try {
    return await readGrowthBaseline(redis);
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_growth_read_failed",
      { workflow: "post_view", phase: "growth", postId },
      error,
    );
    return undefined;
  }
}

/**
 * Phone-width compact posts show no count, and an NSFW community replaces only
 * the Top Post button. Every other button can skip the wait once its name is known.
 */
async function buttonOnlyCommunity(
  postId: string,
  data: SubGoalData,
  name: string | null | undefined,
  subredditPromise: Promise<CurrentSubreddit>,
): Promise<{ name: string; nsfw?: boolean }> {
  if (!name || data.afterSubscribeAction?.type === "top-post-day")
    return await subredditPromise;
  void subredditPromise.catch((error: unknown) => {
    logDiagnostic(
      "warn",
      "subreddit_lookup_failed",
      { workflow: "post_view", phase: "button_only", postId },
      error,
    );
  });
  return { name };
}

// The display hint never supplies identity, membership or action configuration.
export async function buildTinyInit(
  postId: string,
  data: SubGoalData,
  subredditPromise: Promise<CurrentSubreddit>,
  membership: Promise<boolean>,
  display: "wide" | "button-only",
): Promise<SubscribeOnlyState> {
  const subscribed = await membership;
  const savedName = data.subredditDisplayName ?? context.subredditName;
  const name = savedName ?? "unknown";
  if (display === "button-only") {
    const community = await buttonOnlyCommunity(
      postId,
      data,
      savedName,
      subredditPromise,
    );
    return {
      ...tinyActionState(data, community, subscribed),
      subreddit: { display, name, subscribers: null, growth: null },
    };
  }
  const deadline = Date.now() + 50;
  const baseline = subscribed ? undefined : tinyGrowthBaseline(postId);
  const subreddit = await subredditPromise;
  const common = tinyActionState(data, subreddit, subscribed);
  const live = subreddit.numberOfSubscribers;
  const subscribers = isKnownSubscriberCount(live) ? live : null;
  if (subscribers === null) logUnknownSubscriberCount("post_view", "skipped");
  const pending = { display, name, subscribers, growth: null } as const;
  if (subscribed && common.afterSubscribeAction.type !== "disabled") {
    const ctaActivity = await finishWideMetric(
      postId,
      readViewActivity(postId, data.afterSubscribePreset),
      Date.now() + 50,
    );
    return {
      ...common,
      ...(ctaActivity ? { ctaActivity } : {}),
      subreddit: pending,
    };
  }
  if (subscribers === null) return { ...common, subreddit: pending };
  const growthFor = await finishWideMetric(
    postId,
    baseline ?? tinyGrowthBaseline(postId),
    baseline ? deadline : Date.now() + 50,
    "growth",
  );
  return {
    ...common,
    subreddit: growthFor
      ? { name, subscribers, growth: growthFor(subscribers) }
      : pending,
  };
}

export const buildSubscribeOnlyState = async (
  postId: string,
  subGoalData: Awaited<ReturnType<typeof getSubGoalData>>,
  options?: {
    subscribersOverride?: number;
    observedSubscribers?: number;
  },
  dependencies: {
    subredditPromise?: Promise<CurrentSubreddit> | undefined;
    trackedSubscriberPromise?: Promise<boolean> | undefined;
    requireCompleteRefresh?: boolean;
  } = {},
): Promise<SubscribeOnlyState> => {
  const subscribedPromise =
    dependencies.trackedSubscriberPromise ??
    (context.userId
      ? isTrackedSubscriber(redis, context.userId)
      : Promise.resolve(false));
  const subredditPromise =
    dependencies.subredditPromise ?? reddit.getCurrentSubreddit();
  const { requireCompleteRefresh } = dependencies;
  const activity =
    !requireCompleteRefresh && !options
      ? readViewActivity(postId, subGoalData.afterSubscribePreset)
      : undefined;
  const [subscribed, subreddit] = await Promise.all([
    subscribedPromise,
    subredditPromise,
  ]);
  const liveSubscribers =
    options?.observedSubscribers ?? subreddit?.numberOfSubscribers;
  const subscribers =
    options?.subscribersOverride ??
    (await resolveSubscriberCount(redis, liveSubscribers, "post_view"))
      .subscribers;
  const metrics =
    activity ??
    readViewActivity(
      postId,
      subGoalData.afterSubscribePreset,
      requireCompleteRefresh,
    );
  const source = requireCompleteRefresh
    ? "refresh"
    : options !== undefined
      ? "subscribe"
      : "init";
  const deadline = Date.now() + 50;
  const growthRead = getViewGrowth(liveSubscribers, subscribers, source);
  // Join must finish the daily observation. Keep activity that completes
  // alongside it, but never let an optional label hold up confirmation.
  const [growth, ctaActivity] =
    source === "subscribe"
      ? ([
          await growthRead,
          await finishWideMetric(postId, metrics, deadline),
        ] as const)
      : await Promise.all([growthRead, metrics]);
  return {
    ...tinyActionState(subGoalData, subreddit, subscribed),
    ...(ctaActivity ? { ctaActivity } : {}),
    subreddit: {
      name:
        subGoalData.subredditDisplayName ?? context.subredditName ?? "unknown",
      subscribers,
      growth,
    },
  };
};

/**
 * Init reads the baseline maintained by the updater. Only subscribe and
 * refresh record a new observation, and only with a known live count.
 * A failed read blocks refresh so an open post keeps its previous values.
 */
async function getViewGrowth(
  liveSubscribers: number | undefined,
  displayedSubscribers: number,
  source: "init" | "subscribe" | "refresh",
) {
  if (source === "init" || !isKnownSubscriberCount(liveSubscribers)) {
    try {
      return await readDailySubscriberGrowth(redis, displayedSubscribers);
    } catch (error) {
      logDiagnostic(
        "warn",
        "subscriber_growth_read_failed",
        { workflow: "post_view", phase: "growth" },
        error,
      );
      if (source === "refresh") throw error;
      return unknownSubscriberGrowth;
    }
  }
  const observation = await observeDailySubscriberCount(
    redis,
    liveSubscribers,
    { displayedSubscribers },
  );
  return observation.growth;
}

async function readViewActivity(
  postId: string,
  preset: SubGoalData["afterSubscribePreset"],
  requireCompleteRefresh = false,
) {
  try {
    return await getCtaActivityMetric(redis, postId, preset);
  } catch (error) {
    logDiagnostic(
      "warn",
      "cta_activity_lookup_failed",
      { workflow: "post_view", phase: "activity", postId },
      error,
    );
    if (requireCompleteRefresh) throw error;
    return undefined;
  }
}

// Start activity alongside Reddit. Once the community is known, a settled
// read wins even with zero time left. Never restart the full allowance.
async function finishWideMetric<T>(
  postId: string,
  metric: Promise<T>,
  deadline: number,
  phase: "growth" | "activity" = "activity",
) {
  const timeout = new Error("Compact metric deferred");
  try {
    return await withTimeout(
      metric,
      Math.max(0, deadline - Date.now()),
      timeout,
    );
  } catch (error) {
    if (error !== timeout) throw error;
    logDiagnostic(
      "info",
      phase === "growth" ? "tiny_growth_deferred" : "cta_activity_deferred",
      {
        workflow: "post_view",
        phase,
        postId,
        reason: "deadline",
      },
    );
    return undefined;
  }
}

export const buildCtaOnlyState = async (
  postId: string,
  subGoalData: SubGoalData,
  subredditPromise = reddit.getCurrentSubreddit(),
  mode: "init" | "button-only" | "wide" | "refresh" = "init",
): Promise<CtaOnlyState> => {
  const requireCompleteRefresh = mode === "refresh";
  const activityDeadline = Date.now() + 50;
  const activity =
    mode === "button-only" || requireCompleteRefresh
      ? undefined
      : readViewActivity(postId, subGoalData.afterSubscribePreset);
  const commonState = (community: { name: string; nsfw?: boolean }) => ({
    colorTheme: subGoalData.colorTheme,
    afterSubscribeAction: effectiveGoalActions(subGoalData, community).primary,
    trackCtaClicks: isClickActivityPreset(subGoalData.afterSubscribePreset),
    postHeight: "cta" as const,
    promoSubreddit: getPublicAppSettings().promoSubreddit,
    language: subGoalData.language,
  });
  // Narrow action posts have no statistic columns. The existing poll supplies
  // complete metrics if the viewport later widens.
  if (mode === "button-only") {
    const community = await buttonOnlyCommunity(
      postId,
      subGoalData,
      subGoalData.subredditDisplayName,
      subredditPromise,
    );
    const name = subGoalData.subredditDisplayName ?? community.name;
    return {
      ...commonState(community),
      subreddit: { name, subscribers: null, growth: null },
    };
  }
  const subreddit = await subredditPromise;
  const common = commonState(subreddit);
  const name = subGoalData.subredditDisplayName ?? subreddit.name;
  if (mode === "wide") {
    const live = subreddit.numberOfSubscribers;
    const subscribers = isKnownSubscriberCount(live) ? live : null;
    if (subscribers === null) logUnknownSubscriberCount("post_view", "skipped");
    const ctaActivity =
      activity && (await finishWideMetric(postId, activity, activityDeadline));
    return {
      ...common,
      ...(ctaActivity ? { ctaActivity } : {}),
      subreddit: { name, display: "wide", subscribers, growth: null },
    };
  }
  const { subscribers } = await resolveSubscriberCount(
    redis,
    subreddit.numberOfSubscribers,
    "post_view",
  );
  const [growth, ctaActivity] = await Promise.all([
    getViewGrowth(
      subreddit.numberOfSubscribers,
      subscribers,
      requireCompleteRefresh ? "refresh" : "init",
    ),
    activity ??
      readViewActivity(
        postId,
        subGoalData.afterSubscribePreset,
        requireCompleteRefresh,
      ),
  ]);
  return {
    ...common,
    ...(ctaActivity ? { ctaActivity } : {}),
    subreddit: {
      name,
      subscribers,
      growth,
    },
  };
};

export function effectiveGoalActions(
  data: SubGoalData,
  subreddit: { name: string; nsfw?: boolean },
) {
  return getEffectiveAfterSubscribeActions(
    data.afterSubscribeAction ?? defaultAfterSubscribeAction,
    {
      language: data.language ?? "en",
      subredditName: subreddit.name,
      isNsfw: isNsfwOrUnknown(subreddit.nsfw),
    },
  );
}
