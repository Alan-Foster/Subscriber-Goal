import type { Request, Response, Router } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiRoutes } from "../../shared/routes";
import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";
import { diagnosticLines } from "../testing/diagnosticLines";
import { FakeRedisImpl } from "../testing/faultHarness";
import type {
  InitResponse,
  RefreshResponse,
  SubscribeResponse,
} from "../../shared/types/api";

const hoisted = vi.hoisted(() => ({
  context: {
    postId: "t3_post",
    userId: null as string | null,
    subredditName: "ExampleSub",
    postData: undefined as Record<string, unknown> | undefined,
  },
  reddit: {
    getCurrentSubreddit: vi.fn(),
    getCurrentUser: vi.fn(),
    getCurrentUsername: vi.fn(),
    getModerators: vi.fn(),
    getTopPosts: vi.fn(),
    getNewPosts: vi.fn(),
    getPostById: vi.fn(),
    subscribeToCurrentSubreddit: vi.fn(),
  },
  redis: {},
  redisValues: new Map<string, string>(),
  realtime: {
    send: vi.fn(),
  },
  getPublicAppSettings: vi.fn(),
  getSubGoalData: vi.fn(),
  getSubredditIcon: vi.fn(),
  readDailySubscriberGrowth: vi.fn(),
  observeDailySubscriberCount: vi.fn(),
  getLastKnownSubscriberCount: vi.fn(),
  isTrackedSubscriber: vi.fn(),
  hasSubscriptionAttemptReceipt: vi.fn(),
  storeSubscriptionAttemptReceipt: vi.fn(),
  getSubscriptionAcceptanceEvidence: vi.fn(),
  getSubscriberTrackingGeneration: vi.fn(),
  getPendingSubscriberTracking: vi.fn(),
  persistAcceptedSubscriberTracking: vi.fn(),
  applySubscriberTracking:
    vi.fn<
      typeof import("../data/subscriberTracking").applySubscriberTracking
    >(),
  cleanupSubscriberTracking: vi.fn(),
  checkCompletionStatus: vi.fn(),
  isSubredditBlacklisted: vi.fn(),
  getCtaActivityMetric: vi.fn(),
  getRecentCommunityPostIds: vi.fn(),
  isClickActivityPreset: vi.fn(),
  recordCtaClick: vi.fn(),
  getStatisticsReport: vi.fn(),
  recordStatisticsLoad: vi.fn(),
  recordStatisticsJoinClick: vi.fn(),
  recordStatisticsConfirmedJoin: vi.fn(),
  recordStatisticsPostJoinClick: vi.fn(),
  recordStatisticsCtaClick: vi.fn(),
  notifications: {
    isOptedIn: vi.fn(),
    optInCurrentUser: vi.fn(),
    optOutCurrentUser: vi.fn(),
  },
}));

vi.mock("@devvit/web/server", () => ({
  context: hoisted.context,
  reddit: hoisted.reddit,
  redis: hoisted.redis,
  realtime: hoisted.realtime,
}));

vi.mock("@devvit/notifications", () => ({
  notifications: hoisted.notifications,
}));

vi.mock("../settings", () => ({
  getPublicAppSettings: hoisted.getPublicAppSettings,
}));

vi.mock("../data/subGoalData", () => ({
  checkCompletionStatus: hoisted.checkCompletionStatus,
  getSubGoalData: hoisted.getSubGoalData,
}));

vi.mock("../data/subscriberStats", () => ({
  isTrackedSubscriber: hoisted.isTrackedSubscriber,
}));

vi.mock("../data/subscriberTracking", () => ({
  getSubscriberTrackingGeneration: hoisted.getSubscriberTrackingGeneration,
  getPendingSubscriberTracking: hoisted.getPendingSubscriberTracking,
  persistAcceptedSubscriberTracking: hoisted.persistAcceptedSubscriberTracking,
  applySubscriberTracking: hoisted.applySubscriberTracking,
  cleanupSubscriberTracking: hoisted.cleanupSubscriberTracking,
}));

vi.mock("../data/subscriptionAttempt", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../data/subscriptionAttempt")>();
  return {
    ...original,
    hasSubscriptionAttemptReceipt: hoisted.hasSubscriptionAttemptReceipt,
    storeSubscriptionAttemptReceipt: hoisted.storeSubscriptionAttemptReceipt,
    getSubscriptionAcceptanceEvidence:
      hoisted.getSubscriptionAcceptanceEvidence,
  };
});

vi.mock("../data/subscriberDailyStats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../data/subscriberDailyStats")>()),
  readDailySubscriberGrowth: hoisted.readDailySubscriberGrowth,
  observeDailySubscriberCount: hoisted.observeDailySubscriberCount,
  getLastKnownSubscriberCount: hoisted.getLastKnownSubscriberCount,
}));

vi.mock("../utils/redditUtils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/redditUtils")>()),
  getSubredditIcon: hoisted.getSubredditIcon,
}));

vi.mock("../utils/subredditBlacklist", () => ({
  isSubredditBlacklisted: hoisted.isSubredditBlacklisted,
  getSubredditBlacklistStatus: async (...args: unknown[]) =>
    (await (hoisted.isSubredditBlacklisted as (...a: unknown[]) => unknown)(
      ...args,
    ))
      ? "blacklisted"
      : "allowed",
}));

vi.mock("../data/ctaActivity", () => ({
  getCtaActivityMetric: hoisted.getCtaActivityMetric,
  getRecentCommunityPostIds: hoisted.getRecentCommunityPostIds,
  isClickActivityPreset: hoisted.isClickActivityPreset,
  recordCtaClick: hoisted.recordCtaClick,
}));

vi.mock("../data/statisticsAnalytics", () => ({
  getStatisticsReport: hoisted.getStatisticsReport,
  recordStatisticsLoad: hoisted.recordStatisticsLoad,
  recordStatisticsJoinClick: hoisted.recordStatisticsJoinClick,
  recordStatisticsConfirmedJoin: hoisted.recordStatisticsConfirmedJoin,
  recordStatisticsPostJoinClick: hoisted.recordStatisticsPostJoinClick,
  recordStatisticsCtaClick: hoisted.recordStatisticsCtaClick,
}));

import { registerPublicApiRoutes } from "./publicApi";

type RouteHandler = (req: Request, res: Response) => void | Promise<void>;

function createRouteHarness(): Map<string, RouteHandler> {
  const routes = new Map<string, RouteHandler>();
  const router = {
    get: (path: string, handler: RouteHandler) => {
      routes.set(path, handler);
    },
    post: (path: string, handler: RouteHandler) => {
      routes.set(path, handler);
    },
  } as unknown as Router;
  registerPublicApiRoutes(router);
  return routes;
}

describe("publicApi routes", () => {
  const attemptId = "123e4567-e89b-42d3-a456-426614174000";

  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.recordCtaClick.mockResolvedValue({ status: "counted" });
    hoisted.context.postId = "t3_post";
    hoisted.context.userId = null;
    hoisted.context.subredditName = "ExampleSub";
    hoisted.context.postData = undefined;
    hoisted.redisValues.clear();
    Object.assign(hoisted.redis, {
      set: vi.fn(
        async (key: string, value: string, options?: { nx?: boolean }) => {
          if (!options?.nx || !hoisted.redisValues.has(key)) {
            hoisted.redisValues.set(key, value);
          }
          return "OK";
        },
      ),
      get: vi.fn(async (key: string) => hoisted.redisValues.get(key)),
    });
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      nsfw: false,
    });
    hoisted.reddit.getTopPosts.mockReturnValue({ all: vi.fn() });
    hoisted.reddit.getNewPosts.mockReturnValue({ all: vi.fn() });
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn().mockResolvedValue([]),
    });
    hoisted.getPublicAppSettings.mockReturnValue({ promoSubreddit: "SubGoal" });
    hoisted.getSubredditIcon.mockResolvedValue("/icon.png");
    hoisted.readDailySubscriberGrowth.mockResolvedValue({
      count: 5,
      period: "today",
    });
    hoisted.observeDailySubscriberCount.mockResolvedValue({
      growth: { count: 5, period: "today" },
    });
    hoisted.getLastKnownSubscriberCount.mockResolvedValue(null);
    hoisted.isTrackedSubscriber.mockResolvedValue(false);
    hoisted.hasSubscriptionAttemptReceipt.mockResolvedValue(false);
    hoisted.storeSubscriptionAttemptReceipt.mockResolvedValue(undefined);
    hoisted.getSubscriptionAcceptanceEvidence.mockResolvedValue(undefined);
    hoisted.getSubscriberTrackingGeneration.mockResolvedValue("");
    hoisted.getPendingSubscriberTracking.mockResolvedValue(undefined);
    hoisted.persistAcceptedSubscriberTracking.mockImplementation(
      async (_redis: unknown, input: Record<string, unknown>) => ({
        operation: { ...input, phase: "pending", attempts: 0 },
        created: true,
      }),
    );
    hoisted.applySubscriberTracking.mockResolvedValue("applied");
    hoisted.cleanupSubscriberTracking.mockResolvedValue(true);
    hoisted.reddit.getCurrentUsername.mockResolvedValue("TinyUser");
    hoisted.reddit.getCurrentUser.mockResolvedValue({
      username: "TinyUser",
      isModerator: false,
    });
    hoisted.isSubredditBlacklisted.mockResolvedValue(false);
    hoisted.getRecentCommunityPostIds.mockResolvedValue([]);
    hoisted.getCtaActivityMetric.mockResolvedValue({
      kind: "posts",
      count: 1,
      period: "week",
    });
    hoisted.isClickActivityPreset.mockReturnValue(false);
    hoisted.notifications.isOptedIn.mockResolvedValue(false);
    hoisted.notifications.optInCurrentUser.mockResolvedValue({ success: true });
    hoisted.notifications.optOutCurrentUser.mockResolvedValue({
      success: true,
    });
    hoisted.getStatisticsReport.mockResolvedValue({
      schemaVersion: 1,
      subreddit: { name: "ExampleSub" },
    });
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 200,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: "Custom Header",
      colorTheme: "red",
      postHeight: "short",
      autoCreateNextGoal: true,
      language: "en",
      afterSubscribeAction: {
        type: "link",
        buttonText: "Join the Discord",
        url: "https://discord.com/invite/example",
        colorTheme: "pink",
      },
    });
  });

  it("recovers missing goals for init, refresh, and subscribe responses", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.context.userId = "t2_user";
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "regular",
      autoCreateNextGoal: false,
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const initJson = vi.fn();
    const refreshJson = vi.fn();
    const subscribeJson = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json: initJson } as unknown as Response,
    );
    await routes.get(apiRoutes.refresh)?.(
      {} as Request,
      { json: refreshJson } as unknown as Response,
    );
    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { json: subscribeJson } as unknown as Response,
    );

    expect((initJson.mock.calls[0]?.[0] as InitResponse).state).toMatchObject({
      goal: 150,
      subreddit: { subscribers: 100 },
    });
    expect(
      (refreshJson.mock.calls[0]?.[0] as RefreshResponse).state,
    ).toMatchObject({
      goal: 150,
      subreddit: { subscribers: 100 },
    });
    expect(
      (subscribeJson.mock.calls[0]?.[0] as SubscribeResponse).state,
    ).toMatchObject({
      goal: 150,
      subreddit: { subscribers: 101 },
    });
    expect(errorSpy).toHaveBeenCalledTimes(3);
    expect(errorSpy.mock.calls.map(([line]) => line)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"workflow":"init"'),
        expect.stringContaining('"workflow":"refresh"'),
        expect.stringContaining('"workflow":"subscribe"'),
      ]),
    );
  });

  it("uses a last-known count when the live count is invalid", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: Number.NaN,
      nsfw: false,
    });
    hoisted.getLastKnownSubscriberCount.mockResolvedValue(74);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "short",
      autoCreateNextGoal: false,
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const state = (json.mock.calls[0]?.[0] as InitResponse).state;
    expect(state).toMatchObject({
      goal: 75,
      subreddit: { subscribers: 74 },
    });
    // #436: a stored fallback count has no read time, so it can't outrank a
    // newer live count on an open client.
    expect(state.subreddit).not.toHaveProperty("subscriberCountReadAtMs");
  });

  it("stamps a live count with its read time even when the goal is recovered (#436)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "short",
      autoCreateNextGoal: false,
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const state = (json.mock.calls[0]?.[0] as InitResponse).state;
    expect(state.subreddit).toHaveProperty(
      "subscriberCountReadAtMs",
      expect.any(Number),
    );
  });

  it("preserves completed state while recovering its reached count", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 1_700_000_000_000,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "regular",
      autoCreateNextGoal: false,
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    expect((json.mock.calls[0]?.[0] as InitResponse).state).toMatchObject({
      goal: 100,
      completedTime: 1_700_000_000_000,
    });
  });

  it("rejects initialization for a blacklisted subreddit", async () => {
    hoisted.isSubredditBlacklisted.mockResolvedValue(true);
    const routes = createRouteHarness();
    const status = vi.fn();
    const json = vi.fn();
    status.mockReturnValue({ json });

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { status, json } as unknown as Response,
    );

    expect(hoisted.isSubredditBlacklisted).toHaveBeenCalledWith(
      hoisted.redis,
      "ExampleSub",
    );
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      status: "error",
      message: "This content is prohibited",
      messageKey: "errors.content.prohibited",
    });
    expect(hoisted.getSubGoalData).toHaveBeenCalledOnce();
  });

  it.each([
    [apiRoutes.init, "Initialization could not be completed."],
    [apiRoutes.refresh, "Refresh could not be completed."],
  ] as const)(
    "returns a safe runtime message from %s",
    async (route, safePrefix) => {
      hoisted.getSubGoalData.mockRejectedValue(
        new Error("redis password and internal host"),
      );
      const routes = createRouteHarness();
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));

      await routes.get(route)?.(
        { query: {} } as Request,
        { status } as unknown as Response,
      );

      expect(status).toHaveBeenCalledWith(503);
      const response = json.mock.calls[0]?.[0] as { message: string };
      expect(response.message).toContain(safePrefix);
      expect(response.message).toContain("Reference:");
      expect(response.message).not.toMatch(/password|internal host|redis/i);
    },
  );

  it("returns custom header text through init state", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(apiRoutes.init)?.({} as Request, res);

    const response = json.mock.calls[0]?.[0] as InitResponse;
    expect(response.state.postHeight).toBe("short");
    if (response.state.postHeight !== "short")
      throw new Error("Expected short goal state");
    expect(response.state.headerText).toBe("Custom Header");
    expect(response.state.afterSubscribeAction).toEqual({
      type: "link",
      buttonText: "Join the Discord",
      url: "https://discord.com/invite/example",
      colorTheme: "pink",
    });
  });

  it.each(["regular", "short"])(
    "loads a %s goal when the profile stalls and ignores late moderator data",
    async (postHeight) => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        hoisted.context.userId = "t2_viewer";
        hoisted.getSubGoalData.mockResolvedValue({
          postKind: "subscriber-goal-v1",
          postHeight,
          goal: 200,
          language: "en",
          completedTime: 0,
        });
        // A timed-out profile leaves no budget to begin the username fallback.
        let finish!: () => void;
        hoisted.reddit.getCurrentUser.mockReturnValue(
          new Promise((resolve) => {
            finish = () =>
              resolve({
                username: "Alan-Foster",
                isModerator: true,
                modPermissions: new Map([["ExampleSub", []]]),
              });
          }),
        );
        const json = vi.fn();
        const pending = createRouteHarness().get(apiRoutes.init)!(
          {} as Request,
          { json } as unknown as Response,
        );
        await vi.advanceTimersByTimeAsync(749);
        expect(json).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(json).toHaveBeenCalledOnce();
        await pending;
        expect(json.mock.calls[0]?.[0]).toMatchObject({
          type: "init",
          state: {
            postHeight,
            authenticated: true,
            user: null,
            canViewStatistics: false,
            moderatorInstallPromoEligible: false,
            subreddit: { subscribers: 100 },
          },
        });
        expect(hoisted.reddit.getCurrentUser).toHaveBeenCalledOnce();
        expect(diagnosticLines(warn, "username_lookup_failed")).toMatchObject([
          { reason: "profile_timeout", phase: "profile" },
        ]);
        expect(hoisted.reddit.getCurrentUsername).not.toHaveBeenCalled();
        expect(warn.mock.calls.flat().join(" ")).toContain("timed out");
        finish();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(json).toHaveBeenCalledOnce();
        expect(hoisted.reddit.getModerators).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.each(["profile", "username"])(
    "bounds stalled %s lookup within the shared init budget",
    async (phase) => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        hoisted.context.userId = "t2_viewer";
        hoisted.reddit.getCurrentUser.mockImplementation(
          () =>
            new Promise((resolve) => {
              if (phase === "username")
                setTimeout(() => resolve(undefined), 600);
            }),
        );
        hoisted.reddit.getCurrentUsername.mockReturnValue(
          new Promise(() => {}),
        );
        const json = vi.fn();
        const pending = createRouteHarness().get(apiRoutes.init)!(
          {} as Request,
          { json } as unknown as Response,
        );
        await vi.advanceTimersByTimeAsync(749);
        expect(json).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(json).toHaveBeenCalledOnce();
        await pending;
        expect(hoisted.reddit.getCurrentUsername).toHaveBeenCalledTimes(
          phase === "username" ? 1 : 0,
        );
        expect(json.mock.calls[0]?.[0]).toMatchObject({
          state: {
            authenticated: true,
            user: null,
            canViewStatistics: false,
            moderatorInstallPromoEligible: false,
          },
        });
        expect(diagnosticLines(warn, "username_lookup_failed")).toMatchObject([
          { reason: "profile_timeout", phase },
        ]);
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("does not grant Statistics from a fallback username after a profile error", async () => {
    hoisted.context.userId = "t2_viewer";
    hoisted.reddit.getCurrentUser.mockRejectedValue(
      new Error("profile unavailable"),
    );
    hoisted.reddit.getCurrentUsername.mockResolvedValue("Alan-Foster");
    const json = vi.fn();
    await createRouteHarness().get(apiRoutes.init)!(
      {} as Request,
      { json } as unknown as Response,
    );
    expect(json.mock.calls[0]?.[0]).toMatchObject({
      state: {
        canViewStatistics: false,
        moderatorInstallPromoEligible: false,
        user: { username: "Alan-Foster" },
      },
    });
  });

  it.each([
    ["init", 700],
    ["refresh", 1_200],
  ] as const)(
    "keeps moderator controls on a successful %s profile",
    async (route, delay) => {
      vi.useFakeTimers();
      try {
        hoisted.context.userId = "t2_mod";
        hoisted.reddit.getCurrentUser.mockImplementation(
          () =>
            new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    username: "ExampleModerator",
                    isModerator: true,
                    modPermissions: new Map([["ExampleSub", []]]),
                  }),
                delay,
              ),
            ),
        );
        const json = vi.fn();
        const pending = createRouteHarness().get(apiRoutes[route])!(
          {} as Request,
          { json } as unknown as Response,
        );
        await vi.advanceTimersByTimeAsync(delay);
        await pending;
        expect(json.mock.calls[0]?.[0]).toMatchObject({
          state: {
            canViewStatistics: true,
            moderatorInstallPromoEligible: true,
          },
        });
        expect(hoisted.reddit.getCurrentUsername).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("marks an authenticated moderator as eligible for the install promotion", async () => {
    hoisted.context.userId = "t2_moderator";
    hoisted.reddit.getCurrentUsername.mockResolvedValue("ExampleModerator");
    hoisted.reddit.getCurrentUser.mockResolvedValue({
      username: "ExampleModerator",
      isModerator: true,
    });
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn().mockResolvedValue([{ username: "ExampleModerator" }]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as InitResponse;
    expect(response.state).toMatchObject({
      moderatorInstallPromoEligible: true,
      user: { id: "t2_moderator", username: "ExampleModerator" },
    });
    expect(hoisted.reddit.getCurrentUser).toHaveBeenCalledOnce();
    expect(hoisted.reddit.getCurrentUsername).not.toHaveBeenCalled();
  });

  it("rejects anonymous direct statistics requests", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.statistics)?.(
      { query: { hours: "24" } } as unknown as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(401);
    expect(hoisted.getStatisticsReport).not.toHaveBeenCalled();
  });

  it("serves only the current subreddit to an authorized moderator", async () => {
    hoisted.context.userId = "t2_moderator";
    hoisted.reddit.getCurrentUser.mockResolvedValue({
      username: "ExampleModerator",
      isModerator: true,
    });
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn().mockResolvedValue([{ username: "ExampleModerator" }]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.statistics)?.(
      { query: { hours: "168", subreddit: "OtherSub" } } as unknown as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.getStatisticsReport).toHaveBeenCalledWith(
      hoisted.redis,
      "ExampleSub",
      168,
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ subreddit: { name: "ExampleSub" } }),
    );
  });

  it("rejects an authenticated non-moderator statistics request", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.reddit.getCurrentUser.mockResolvedValue({
      username: "OrdinaryUser",
      isModerator: false,
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.statistics)?.(
      { query: { hours: "24" } } as unknown as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(403);
    expect(hoisted.getStatisticsReport).not.toHaveBeenCalled();
  });

  it("resolves CTA analytics labels from server configuration", async () => {
    hoisted.context.userId = "t2_subscriber";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    const routes = createRouteHarness();
    const json = vi.fn();
    await routes.get(apiRoutes.statisticsEvent)?.(
      {
        body: {
          type: "cta_click",
          eventId: "11111111-1111-4111-8111-111111111111",
          label: "Forged label",
        },
        header: (name: string) =>
          name === "X-SG-Visitor-ID"
            ? "22222222-2222-4222-8222-222222222222"
            : undefined,
      } as unknown as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.recordStatisticsCtaClick).toHaveBeenCalledWith(
      hoisted.redis,
      expect.objectContaining({
        label: "Join the Discord",
        visitorIdentity: "t2_subscriber",
      }),
    );
    expect(json).toHaveBeenCalledWith({ status: "ok" });
  });

  it.each([
    { name: "an active regular goal", recorded: true },
    { name: "an active short goal", postHeight: "short", recorded: true },
    { name: "a logged-out viewer", userId: null, recorded: false },
    {
      name: "a signed-in viewer who hasn't joined",
      tracked: false,
      recorded: false,
    },
    { name: "a completed goal", completedTime: 5, recorded: false },
    {
      name: "a Tiny post",
      postKind: "subscribe-only-v1",
      postHeight: "tiny",
      recorded: false,
    },
    {
      name: "a goal without a configured button",
      afterSubscribeAction: { type: "disabled" },
      recorded: false,
    },
  ])(
    "counts a Post-join click only where the button shows: $name",
    async ({
      recorded,
      name: _name,
      userId = "t2_subscriber",
      tracked = true,
      ...goal
    }) => {
      hoisted.context.userId = userId;
      hoisted.isTrackedSubscriber.mockResolvedValue(tracked);
      hoisted.getSubGoalData.mockResolvedValue({
        ...(await hoisted.getSubGoalData()),
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        completedTime: 0,
        ...goal,
      });
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));
      const eventId = "11111111-1111-4111-8111-111111111111";
      await createRouteHarness().get(apiRoutes.statisticsEvent)?.(
        { body: { type: "post_join_click", eventId } } as unknown as Request,
        { json, status } as unknown as Response,
      );

      expect(hoisted.recordStatisticsCtaClick).not.toHaveBeenCalled();
      if (recorded) {
        expect(
          hoisted.recordStatisticsPostJoinClick,
        ).toHaveBeenCalledExactlyOnceWith(hoisted.redis, {
          eventId,
          postId: "t3_post",
          visitorIdentity: userId,
        });
        expect(json).toHaveBeenCalledWith({ status: "ok" });
      } else {
        expect(status).toHaveBeenCalledWith(400);
        expect(hoisted.recordStatisticsPostJoinClick).not.toHaveBeenCalled();
      }
    },
  );

  it("still counts a configured button click before joining", async () => {
    hoisted.context.userId = "t2_visitor";
    hoisted.isTrackedSubscriber.mockResolvedValue(false);
    hoisted.getSubGoalData.mockResolvedValue({
      ...(await hoisted.getSubGoalData()),
      postKind: "subscriber-goal-v1",
      postHeight: "regular",
      completedTime: 0,
    });
    const json = vi.fn();
    await createRouteHarness().get(apiRoutes.statisticsEvent)?.(
      {
        body: {
          type: "cta_click",
          eventId: "11111111-1111-4111-8111-111111111111",
        },
      } as unknown as Request,
      { json } as unknown as Response,
    );
    expect(json).toHaveBeenCalledWith({ status: "ok" });
    expect(hoisted.recordStatisticsCtaClick).toHaveBeenCalledOnce();
    expect(hoisted.recordStatisticsPostJoinClick).not.toHaveBeenCalled();
  });

  it("rejects Join statistics events for ineligible tracked subscribers", async () => {
    hoisted.context.userId = "t2_subscriber";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.statisticsEvent)?.(
      {
        body: {
          type: "join_click",
          eventId: "11111111-1111-4111-8111-111111111111",
        },
      } as unknown as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(hoisted.recordStatisticsJoinClick).not.toHaveBeenCalled();
  });

  it.each([
    ["an untracked signed-in viewer", "t2_untracked", "t2_untracked"],
    ["a logged-out viewer", null, "22222222-2222-4222-8222-222222222222"],
  ])(
    "records secondary CTA statistics events from %s without requiring Join",
    async (_viewer, userId, expectedIdentity) => {
      hoisted.context.userId = userId;
      hoisted.isTrackedSubscriber.mockResolvedValue(false);
      const routes = createRouteHarness();
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));

      await routes.get(apiRoutes.statisticsEvent)?.(
        {
          body: {
            type: "cta_click",
            eventId: "11111111-1111-4111-8111-111111111111",
          },
          header: (name: string) =>
            name === "X-SG-Visitor-ID"
              ? "22222222-2222-4222-8222-222222222222"
              : undefined,
        } as unknown as Request,
        { json, status } as unknown as Response,
      );

      expect(status).not.toHaveBeenCalled();
      expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
      expect(hoisted.recordStatisticsCtaClick).toHaveBeenCalledExactlyOnceWith(
        hoisted.redis,
        expect.objectContaining({
          kind: "secondary",
          visitorIdentity: expectedIdentity,
        }),
      );
      expect(json).toHaveBeenCalledWith({ status: "ok" });
    },
  );

  it("reports init phase durations through Server-Timing", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const setHeader = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json, setHeader } as unknown as Response,
    );

    expect(setHeader).toHaveBeenCalledOnce();
    const [name, value] = setHeader.mock.calls[0] as [string, string];
    expect(name).toBe("Server-Timing");
    expect(value).toMatch(/goal_data;dur=\d+\.\d/);
    expect(value).toMatch(/blacklist;dur=\d+\.\d/);
    expect(value).toMatch(/subreddit;dur=\d+\.\d/);
    expect(value).toMatch(/user;dur=\d+\.\d/);
    expect(value).toMatch(/subscriber_status;dur=\d+\.\d/);
    expect(hoisted.getCtaActivityMetric).not.toHaveBeenCalled();
    expect(value).toMatch(/icon;dur=\d+\.\d/);
    expect(value).toMatch(/total;dur=\d+\.\d/);
  });

  it("fails open when moderator promotion eligibility cannot be loaded", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.reddit.getCurrentUser.mockRejectedValue(
      new Error("moderator status unavailable"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as InitResponse;
    expect(response.state).toMatchObject({
      moderatorInstallPromoEligible: false,
      user: { id: "t2_user", username: "TinyUser" },
    });
  });

  it.each([
    [true, true],
    [undefined, true],
    [false, false],
  ] as const)(
    "maps the Devvit nsfw flag %s to client isNsfw %s",
    async (nsfw, expected) => {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        nsfw,
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(apiRoutes.init)?.(
        {} as Request,
        { json } as unknown as Response,
      );

      const response = json.mock.calls[0]?.[0] as InitResponse;
      if (
        response.state.postHeight === "tiny" ||
        response.state.postHeight === "cta"
      )
        throw new Error("Expected subscriber goal state");
      expect(response.state.subreddit.isNsfw).toBe(expected);
    },
  );

  it.each([
    ["tiny", "subscribe-only-v1"],
    ["cta", "cta-only-v1"],
  ])(
    "starts %s activity before Reddit returns and overlaps it with growth",
    async (postHeight, postKind) => {
      hoisted.getSubGoalData.mockResolvedValue({
        postHeight,
        postKind,
        afterSubscribePreset: "discord",
        language: "en",
      });
      let releaseSubreddit!: () => void;
      hoisted.reddit.getCurrentSubreddit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseSubreddit = () =>
              resolve({
                id: "t5_example",
                name: "ExampleSub",
                numberOfSubscribers: 100,
                nsfw: false,
              });
          }),
      );
      const activity = { kind: "clicks", count: 17, period: "week" };
      let releaseActivity!: () => void;
      const pending = new Promise((resolve) => {
        releaseActivity = () => resolve(activity);
      });
      hoisted.getCtaActivityMetric.mockReturnValue(pending);
      const json = vi.fn();
      const response = createRouteHarness().get(apiRoutes.init)!(
        {} as Request,
        { json } as unknown as Response,
      );
      try {
        await new Promise((resolve) => setImmediate(resolve));
        expect(hoisted.getCtaActivityMetric).toHaveBeenCalledWith(
          hoisted.redis,
          "t3_post",
          "discord",
        );
        expect(hoisted.readDailySubscriberGrowth).not.toHaveBeenCalled();
        releaseSubreddit();
        await new Promise((resolve) => setImmediate(resolve));
        expect(hoisted.readDailySubscriberGrowth).toHaveBeenCalledOnce();
        expect(json).not.toHaveBeenCalled();
      } finally {
        releaseSubreddit();
        releaseActivity();
        await response;
      }
      expect(hoisted.getCtaActivityMetric).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          state: expect.objectContaining({ postHeight, ctaActivity: activity }),
        }),
      );
    },
  );

  it("skips activity on blocked compact posts", async () => {
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "cta-only-v1",
      postHeight: "cta",
    });
    hoisted.isSubredditBlacklisted.mockResolvedValue(true);
    const status = vi.fn().mockReturnValue({ json: vi.fn() });
    await createRouteHarness().get(apiRoutes.init)!(
      {} as Request,
      { status } as unknown as Response,
    );
    expect(status).toHaveBeenCalledWith(403);
    expect(hoisted.getCtaActivityMetric).not.toHaveBeenCalled();
  });

  it("initializes tiny posts from persistent anonymous subscriber status", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "purple",
      postHeight: "tiny",
      autoCreateNextGoal: false,
      language: "es",
      afterSubscribeAction: {
        type: "link",
        buttonText: "Visit Website",
        url: "https://example.com/",
        colorTheme: "pink",
      },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as InitResponse;
    expect(response.state).toEqual({
      colorTheme: "purple",
      postHeight: "tiny",
      promoSubreddit: "SubGoal",
      language: "es",
      afterSubscribeAction: {
        type: "link",
        buttonText: "Visit Website",
        url: "https://example.com/",
        colorTheme: "pink",
      },
      subscribed: true,
      authenticated: true,
      trackCtaClicks: false,
      ctaActivity: { kind: "posts", count: 1, period: "week" },
      subreddit: {
        name: "ExampleSub",
        subscribers: 100,
        growth: { count: 5, period: "today" },
      },
    });
    expect(hoisted.reddit.getCurrentSubreddit).toHaveBeenCalledOnce();
    expect(hoisted.reddit.getCurrentUsername).not.toHaveBeenCalled();
    expect(hoisted.isTrackedSubscriber).toHaveBeenCalledWith(
      hoisted.redis,
      "t2_user",
    );
    expect(hoisted.getSubredditIcon).not.toHaveBeenCalled();
    expect(response.state).not.toHaveProperty("appSettings");
    expect(hoisted.readDailySubscriberGrowth).toHaveBeenCalledWith(
      hoisted.redis,
      100,
    );
    expect(hoisted.observeDailySubscriberCount).not.toHaveBeenCalled();
  });

  describe("initialization statistics", () => {
    const eventId = "04cb2d98-095e-47df-9d30-ef4c347efff0";
    const visitorId = "308822bc-d3a1-4848-9d7a-fbf589701c88";

    async function init(loadEventId?: string) {
      const handler = createRouteHarness().get(apiRoutes.init);
      if (!handler) throw new Error("Missing init route");
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));
      const header = (name: string) => {
        if (name === "X-SG-Event-ID") return loadEventId;
        if (name === "X-SG-Visitor-ID") return visitorId;
      };
      await handler(
        { header } as Request,
        { json, status } as unknown as Response,
      );
      expect(status).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "init", postId: "t3_post" }),
      );
    }

    it.each([
      {
        postKind: "cta-only-v1",
        postHeight: "cta",
        enabled: true,
        tracked: false,
        completedTime: 0,
        exposure: "cta_only",
      },
      {
        postKind: "cta-only-v1",
        postHeight: "cta",
        enabled: false,
        tracked: false,
        completedTime: 0,
        exposure: "none",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "short",
        enabled: true,
        tracked: true,
        completedTime: 0,
        exposure: "secondary_and_post_join_cta",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        enabled: true,
        tracked: true,
        completedTime: 1_789_000_000_000,
        exposure: "secondary_cta",
      },
      {
        postKind: "subscribe-only-v1",
        postHeight: "tiny",
        enabled: true,
        tracked: true,
        completedTime: 0,
        exposure: "secondary_cta",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "short",
        enabled: false,
        tracked: true,
        completedTime: 0,
        exposure: "none",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "short",
        enabled: true,
        tracked: false,
        completedTime: 0,
        exposure: "join",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "short",
        enabled: true,
        tracked: false,
        completedTime: 1_789_000_000_000,
        exposure: "none",
      },
      {
        postKind: "subscribe-only-v1",
        postHeight: "tiny",
        enabled: false,
        tracked: false,
        completedTime: 0,
        exposure: "join",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        enabled: true,
        tracked: false,
        signedIn: true,
        completedTime: 0,
        exposure: "join_and_secondary_cta",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "short",
        enabled: true,
        tracked: false,
        signedIn: true,
        completedTime: 0,
        exposure: "join_and_secondary_cta",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        enabled: false,
        tracked: false,
        signedIn: true,
        completedTime: 0,
        exposure: "join",
      },
      {
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        enabled: true,
        tracked: false,
        signedIn: true,
        completedTime: 1_789_000_000_000,
        exposure: "none",
      },
      {
        postKind: "subscribe-only-v1",
        postHeight: "tiny",
        enabled: true,
        tracked: false,
        signedIn: true,
        completedTime: 0,
        exposure: "join",
      },
    ])(
      "records $exposure for $postHeight with CTA=$enabled, tracked=$tracked, signedIn=$signedIn, completedTime=$completedTime",
      async ({
        postKind,
        postHeight,
        enabled,
        tracked,
        signedIn = tracked,
        completedTime,
        exposure,
      }) => {
        if (signedIn) hoisted.context.userId = "t2_user";
        hoisted.isTrackedSubscriber.mockResolvedValue(tracked);
        const goal = await hoisted.getSubGoalData();
        hoisted.getSubGoalData.mockResolvedValue({
          ...goal,
          postKind,
          postHeight,
          completedTime,
          afterSubscribeAction: enabled
            ? goal.afterSubscribeAction
            : { type: "disabled" },
        });

        await init(eventId);

        expect(hoisted.recordStatisticsLoad).toHaveBeenCalledExactlyOnceWith(
          hoisted.redis,
          {
            eventId,
            postId: "t3_post",
            appTrackedSubscribed: tracked,
            exposure,
            visitorIdentity: signedIn ? "t2_user" : visitorId,
          },
        );
      },
    );

    it("skips recording without a load event ID", async () => {
      await init();
      expect(hoisted.recordStatisticsLoad).not.toHaveBeenCalled();
    });

    it("keeps init successful and logs a warning when recording fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      hoisted.recordStatisticsLoad.mockRejectedValueOnce(
        new Error("statistics unavailable"),
      );
      try {
        await init(eventId);
        expect(hoisted.recordStatisticsLoad).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('"event":"statistics_event_failed"'),
        );
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('"phase":"load"'),
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("initializes CTA-only posts without subscriber state", async () => {
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "cta-only-v1",
      subredditDisplayName: "ExampleSub",
      colorTheme: "blue",
      postHeight: "cta",
      language: "en",
      afterSubscribeAction: {
        type: "link",
        buttonText: "Create a New Post",
        url: "https://www.reddit.com/r/ExampleSub/submit/",
        colorTheme: "blue",
      },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as InitResponse;
    expect(response.state).toEqual({
      colorTheme: "blue",
      postHeight: "cta",
      promoSubreddit: "SubGoal",
      language: "en",
      afterSubscribeAction: {
        type: "link",
        buttonText: "Create a New Post",
        url: "https://www.reddit.com/r/ExampleSub/submit/",
        colorTheme: "blue",
      },
      trackCtaClicks: false,
      ctaActivity: { kind: "posts", count: 1, period: "week" },
      subreddit: {
        name: "ExampleSub",
        subscribers: 100,
        growth: { count: 5, period: "today" },
      },
    });
    expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
  });

  it("keeps Tiny subscribed state during refresh", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "tiny",
      autoCreateNextGoal: false,
      language: "en",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.refresh)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as RefreshResponse;
    expect(response.state).toMatchObject({
      postHeight: "tiny",
      promoSubreddit: "SubGoal",
      subscribed: true,
      subreddit: {
        name: "ExampleSub",
        subscribers: 100,
        growth: { count: 5, period: "today" },
      },
    });
  });

  it("rate-limits private-subreddit permission diagnostics across post IDs", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.reddit.getCurrentSubreddit.mockRejectedValue(
      new Error("7 PERMISSION_DENIED: 403 Forbidden: private"),
    );
    const routes = createRouteHarness();
    const firstJson = vi.fn();
    const firstStatus = vi.fn(() => ({ json: firstJson }));

    await routes.get(apiRoutes.refresh)?.(
      { query: {} } as Request,
      { status: firstStatus } as unknown as Response,
    );
    hoisted.context.postId = "t3_another_post";
    const secondJson = vi.fn();
    const secondStatus = vi.fn(() => ({ json: secondJson }));
    await routes.get(apiRoutes.refresh)?.(
      { query: {} } as Request,
      { status: secondStatus } as unknown as Response,
    );

    expect(firstStatus).toHaveBeenCalledWith(503);
    expect(secondStatus).toHaveBeenCalledWith(503);
    expect(firstJson).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        messageKey: "errors.api.refreshFailed",
      }),
    );
    expect(secondJson).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        messageKey: "errors.api.refreshFailed",
      }),
    );
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("returns exact-attempt confirmation bound to the current user and post", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.hasSubscriptionAttemptReceipt.mockResolvedValue(true);
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.refresh)?.(
      { query: { attemptId } } as unknown as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.hasSubscriptionAttemptReceipt).toHaveBeenCalledWith(
      hoisted.redis,
      attemptId,
      "t3_post",
      "t2_user",
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionAttemptConfirmed: true }),
    );
  });

  it("does not treat historical tracking as exact-attempt confirmation", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.hasSubscriptionAttemptReceipt.mockResolvedValue(false);
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.refresh)?.(
      { query: { attemptId } } as unknown as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as RefreshResponse;
    expect(response.state).toMatchObject({ subscribed: true });
    expect(response.subscriptionAttemptConfirmed).toBe(false);
  });

  it("keeps refresh responses backward-compatible without an attempt ID", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.refresh)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    expect(json.mock.calls[0]?.[0]).not.toHaveProperty(
      "subscriptionAttemptConfirmed",
    );
    expect(hoisted.hasSubscriptionAttemptReceipt).not.toHaveBeenCalled();
  });

  it("does not look up subscriber status for logged-out Tiny viewers", async () => {
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "tiny",
      autoCreateNextGoal: false,
      language: "en",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as InitResponse;
    expect(response.state).toMatchObject({
      postHeight: "tiny",
      promoSubreddit: "SubGoal",
      authenticated: false,
      subscribed: false,
      subreddit: {
        name: "ExampleSub",
        subscribers: 100,
        growth: { count: 5, period: "today" },
      },
    });
    expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
  });

  it("recognizes marker-only users as subscribed on full goals", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.reddit.getCurrentUsername.mockResolvedValue("PrivateUser");
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.init)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as InitResponse;
    expect(response.state).toMatchObject({
      postHeight: "short",
      subscribed: true,
    });
    expect(hoisted.applySubscriberTracking).not.toHaveBeenCalled();
  });

  it.each([
    { lastKnown: 74, shown: 75, sent: { type: "sub", newSubscriberCount: 75 } },
    { lastKnown: null, shown: 0, sent: undefined },
  ])(
    "a join without a live count never sends a count of 1 (last known: $lastKnown, #541)",
    async ({ lastKnown, shown, sent }) => {
      hoisted.context.userId = "t2_user";
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 0,
        nsfw: false,
      });
      hoisted.getLastKnownSubscriberCount.mockResolvedValue(lastKnown);
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(apiRoutes.subscribe)?.(
        { body: { shareUsername: false } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
      expect(hoisted.persistAcceptedSubscriberTracking).toHaveBeenCalledWith(
        hoisted.redis,
        expect.objectContaining({ subscribers: shown }),
      );
      // No read time: open posts announce the join but keep their own count.
      expect(hoisted.realtime.send.mock.calls).toEqual(
        sent ? [["subscriber_updates", sent]] : [],
      );
      const { state } = json.mock.calls[0]?.[0] as SubscribeResponse;
      expect(state.subreddit.subscribers).toBe(shown);
      expect(state.subreddit).not.toHaveProperty("subscriberCountReadAtMs");
      expect(hoisted.observeDailySubscriberCount).not.toHaveBeenCalled();
    },
  );

  it.each([
    { postHeight: "regular", shareUsername: true },
    { postHeight: "regular", shareUsername: false },
    { postHeight: "short", shareUsername: true },
    { postHeight: "short", shareUsername: false },
  ])(
    "honors the SFW $postHeight checkbox (shareUsername=$shareUsername)",
    async ({ postHeight, shareUsername }) => {
      hoisted.context.userId = "t2_user";
      const goalData = await hoisted.getSubGoalData();
      hoisted.getSubGoalData.mockResolvedValue({ ...goalData, postHeight });
      const routes = createRouteHarness();
      const json = vi.fn();
      const countReadAtMs = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(countReadAtMs);
      hoisted.reddit.subscribeToCurrentSubreddit.mockImplementationOnce(
        async () => {
          clock.mockReturnValue(countReadAtMs + 1_000);
        },
      );
      try {
        await routes.get(apiRoutes.subscribe)?.(
          { body: { shareUsername } } as Request,
          { json } as unknown as Response,
        );
      } finally {
        clock.mockRestore();
      }
      expect(hoisted.persistAcceptedSubscriberTracking).toHaveBeenCalledWith(
        hoisted.redis,
        expect.objectContaining({ shareUsername }),
      );
      expect(hoisted.applySubscriberTracking).toHaveBeenCalledWith(
        hoisted.redis,
        expect.objectContaining({
          postId: "t3_post",
          subscribers: 101,
          userId: "t2_user",
          username: "TinyUser",
          shareUsername,
        }),
      );
      expect(hoisted.realtime.send).toHaveBeenCalledExactlyOnceWith(
        "subscriber_updates",
        {
          type: "sub",
          newSubscriberCount: 101,
          subscriberCountReadAtMs: countReadAtMs,
          ...(shareUsername ? { recentSubscriber: "TinyUser" } : {}),
        },
      );
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "subscribe",
          state: expect.objectContaining({
            postHeight,
            subreddit: expect.objectContaining({
              subscriberCountReadAtMs: countReadAtMs,
            }),
            recentSubscriber: shareUsername ? "TinyUser" : null,
          }),
        }),
      );
    },
  );

  it.each([true, false])(
    "preserves the stored Tiny sharing decision on replay without a new announcement (stored=%s)",
    async (shareUsername) => {
      hoisted.context.userId = "t2_user";
      const goalData = await hoisted.getSubGoalData();
      hoisted.getSubGoalData.mockResolvedValue({
        ...goalData,
        postKind: "subscribe-only-v1",
        postHeight: "tiny",
        goal: 0,
      });
      const pending = {
        operationId: "historical-tiny-operation",
        userId: "t2_user",
        postId: "t3_post",
        username: "TinyUser",
        subscribers: 101,
        timestamp: Date.now(),
        shareUsername,
        erasureGeneration: "",
        phase: "pending",
        attempts: 0,
      };
      hoisted.getSubscriptionAcceptanceEvidence.mockResolvedValue({
        postId: "t3_post",
        userId: "t2_user",
        acceptedAt: pending.timestamp,
        expiresAt: pending.timestamp + 120_000,
      });
      hoisted.getPendingSubscriberTracking.mockResolvedValue(pending);
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(apiRoutes.subscribe)?.(
        { body: { attemptId, shareUsername: !shareUsername } } as Request,
        { json } as unknown as Response,
      );
      expect(hoisted.applySubscriberTracking).toHaveBeenCalledWith(
        hoisted.redis,
        pending,
      );
      expect(hoisted.persistAcceptedSubscriberTracking).not.toHaveBeenCalled();
      expect(hoisted.reddit.subscribeToCurrentSubreddit).not.toHaveBeenCalled();
      expect(hoisted.realtime.send).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "subscribe",
          state: expect.objectContaining({ postHeight: "tiny" }),
        }),
      );
    },
  );

  it.each([
    { nsfw: true, expected: null, scenario: "NSFW" },
    { nsfw: undefined, expected: null, scenario: "unknown safety" },
    { nsfw: false, expected: "EarlierUser", scenario: "confirmed SFW" },
  ])(
    "returns the expected stored subscriber on Init and Refresh for $scenario",
    async ({ nsfw, expected }) => {
      const data = await hoisted.getSubGoalData();
      hoisted.getSubGoalData.mockResolvedValue({
        ...data,
        recentSubscriber: "EarlierUser",
      });
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        ...(nsfw === undefined ? {} : { nsfw }),
      });
      const routes = createRouteHarness();

      for (const route of [apiRoutes.init, apiRoutes.refresh]) {
        const json = vi.fn();
        await routes.get(route)!(
          {} as Request,
          { json } as unknown as Response,
        );
        expect(json).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            state: expect.objectContaining({ recentSubscriber: expected }),
          }),
        );
      }
    },
  );

  it.each([true, undefined])(
    "keeps Join responses and realtime updates private when NSFW status is %s",
    async (nsfw) => {
      hoisted.context.userId = "t2_user";
      const data = await hoisted.getSubGoalData();
      hoisted.getSubGoalData.mockResolvedValue({
        ...data,
        postHeight: "regular",
        recentSubscriber: "EarlierUser",
      });
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        ...(nsfw === undefined ? {} : { nsfw }),
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(apiRoutes.subscribe)?.(
        { body: { shareUsername: true } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.applySubscriberTracking).toHaveBeenCalledWith(
        hoisted.redis,
        expect.objectContaining({
          postId: "t3_post",
          subscribers: 101,
          userId: "t2_user",
          username: "TinyUser",
          shareUsername: false,
        }),
      );
      expect(json).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "subscribe",
          state: expect.objectContaining({ recentSubscriber: null }),
        }),
      );
      expect(hoisted.realtime.send).toHaveBeenCalledExactlyOnceWith(
        "subscriber_updates",
        {
          type: "sub",
          newSubscriberCount: 101,
          subscriberCountReadAtMs: expect.any(Number),
        },
      );
    },
  );

  it.each(["regular", "short", "tiny"])(
    "confirms an accepted Join on %s even if optional display data never arrives",
    async (postHeight) => {
      vi.useFakeTimers();
      try {
        hoisted.context.userId = "t2_user";
        hoisted.isTrackedSubscriber.mockResolvedValue(true);
        hoisted.getSubGoalData.mockResolvedValue({
          postKind:
            postHeight === "tiny" ? "subscribe-only-v1" : "subscriber-goal-v1",
          postHeight,
          goal: postHeight === "tiny" ? 0 : 250,
          language: "en",
          colorTheme: "red",
          completedTime: 0,
          afterSubscribeAction: {
            type: "top-post-day",
            buttonText: "Top posts",
            colorTheme: "red",
          },
        });
        const slow =
          postHeight === "tiny"
            ? hoisted.getCtaActivityMetric
            : hoisted.reddit.getCurrentUser;
        let finish!: (value: unknown) => void;
        slow.mockReturnValue(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const json = vi.fn();
        const pending = createRouteHarness().get(apiRoutes.subscribe)!(
          { body: { shareUsername: false, attemptId } } as Request,
          { json } as unknown as Response,
        );
        await vi.advanceTimersByTimeAsync(postHeight === "tiny" ? 49 : 749);
        expect(json).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(
          hoisted.reddit.subscribeToCurrentSubreddit,
        ).toHaveBeenCalledOnce();
        expect(hoisted.applySubscriberTracking).toHaveBeenCalledOnce();
        expect(slow).toHaveBeenCalledOnce();
        expect(json).toHaveBeenCalledOnce();
        const response = json.mock.calls[0]?.[0] as SubscribeResponse;
        expect(response).toMatchObject({
          type: "subscribe",
          state: {
            postHeight,
            subscribed: true,
            authenticated: true,
            subreddit: { subscribers: 101 },
          },
        });
        expect(response.state).not.toHaveProperty("detailsPending");
        if (postHeight === "tiny")
          expect(response.state).not.toHaveProperty("ctaActivity");
        else
          expect(response.state).toMatchObject({
            user: null,
            canViewStatistics: false,
            moderatorInstallPromoEligible: false,
          });
        finish({ username: "Alan-Foster", isModerator: true });
        await pending;
        await vi.advanceTimersByTimeAsync(1);
        expect(json).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("retains activity that becomes available during required Tiny Join tracking", async () => {
    vi.useFakeTimers();
    try {
      hoisted.context.userId = "t2_user";
      hoisted.isTrackedSubscriber.mockResolvedValue(true);
      hoisted.getSubGoalData.mockResolvedValue({
        postKind: "subscribe-only-v1",
        postHeight: "tiny",
        goal: 0,
        language: "en",
        colorTheme: "red",
        completedTime: 0,
      });
      const metric = { kind: "posts", count: 12, period: "week" };
      hoisted.getCtaActivityMetric.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return metric;
      });
      hoisted.observeDailySubscriberCount.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { growth: { count: 4, period: "today" } };
      });
      const json = vi.fn();
      const pending = createRouteHarness().get(apiRoutes.subscribe)!(
        { body: { attemptId } } as Request,
        { json } as unknown as Response,
      );
      await vi.advanceTimersByTimeAsync(199);
      expect(json).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          state: expect.objectContaining({ ctaActivity: metric }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not bypass the required username to confirm Join", async () => {
    vi.useFakeTimers();
    try {
      hoisted.context.userId = "t2_user";
      let finish!: (v: string) => void;
      hoisted.reddit.getCurrentUsername.mockReturnValueOnce(
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      );
      const json = vi.fn();
      const pending = createRouteHarness().get(apiRoutes.subscribe)!(
        { body: { attemptId } } as Request,
        { json } as unknown as Response,
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(hoisted.reddit.subscribeToCurrentSubreddit).not.toHaveBeenCalled();
      expect(json).not.toHaveBeenCalled();
      finish("TinyUser");
      await pending;
      expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps SFW Tiny usernames private while tracking, confirming, and broadcasting counts", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "tiny",
      autoCreateNextGoal: false,
      language: "en",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.subscribe)?.(
      { body: { shareUsername: true, attemptId } } as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as SubscribeResponse;
    expect(response.state).toMatchObject({
      postHeight: "tiny",
      promoSubreddit: "SubGoal",
      subscribed: true,
      authenticated: true,
      subreddit: {
        name: "ExampleSub",
        subscribers: 101,
        growth: { count: 5, period: "today" },
      },
    });
    expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
    expect(hoisted.reddit.getCurrentUsername).toHaveBeenCalledOnce();
    expect(hoisted.applySubscriberTracking).toHaveBeenCalledWith(
      hoisted.redis,
      expect.objectContaining({
        postId: "t3_post",
        subscribers: 101,
        userId: "t2_user",
        username: "TinyUser",
        shareUsername: false,
      }),
    );
    expect(hoisted.persistAcceptedSubscriberTracking).toHaveBeenCalledWith(
      hoisted.redis,
      expect.objectContaining({ shareUsername: false, attemptId }),
    );
    expect(hoisted.storeSubscriptionAttemptReceipt).toHaveBeenCalledWith(
      hoisted.redis,
      attemptId,
      "t3_post",
      "t2_user",
    );
    expect(hoisted.reddit.getCurrentSubreddit).toHaveBeenCalledOnce();
    expect(hoisted.observeDailySubscriberCount).toHaveBeenCalledWith(
      hoisted.redis,
      100,
      { displayedSubscribers: 101 },
    );
    expect(hoisted.isTrackedSubscriber).toHaveBeenCalledWith(
      hoisted.redis,
      "t2_user",
    );
    expect(hoisted.checkCompletionStatus).not.toHaveBeenCalled();
    expect(hoisted.realtime.send).toHaveBeenCalledWith("subscriber_updates", {
      type: "sub",
      newSubscriberCount: 101,
      subscriberCountReadAtMs: expect.any(Number),
    });
  });

  it.each([
    {
      label: "removed goal",
      post: { removedByCategory: "moderator" },
      crosspost: false,
    },
    {
      label: "removed crosspost source",
      post: { spam: true },
      crosspost: true,
    },
    {
      label: "deleted goal",
      post: { removedByCategory: "deleted" },
      crosspost: false,
    },
  ])(
    "refuses Join for a $label before subscribing or tracking",
    async ({ post, crosspost }) => {
      hoisted.context.userId = "t2_user";
      if (crosspost)
        hoisted.reddit.getPostById.mockResolvedValueOnce({
          crosspostParentId: "t3_source",
        });
      hoisted.reddit.getPostById.mockResolvedValueOnce(post);
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));

      await createRouteHarness().get(apiRoutes.subscribe)!(
        { body: { attemptId } } as Request,
        { status } as unknown as Response,
      );

      expect(hoisted.reddit.getPostById.mock.calls).toEqual(
        crosspost ? [["t3_post"], ["t3_source"]] : [["t3_post"]],
      );
      expect(status).toHaveBeenCalledExactlyOnceWith(400);
      expect(json).toHaveBeenCalledExactlyOnceWith({
        status: "error",
        messageKey: "errors.join.goalUnavailable",
        message: "This goal isn’t available right now.",
      });
      expect(hoisted.reddit.subscribeToCurrentSubreddit).not.toHaveBeenCalled();
      expect(hoisted.persistAcceptedSubscriberTracking).not.toHaveBeenCalled();
      expect(hoisted.storeSubscriptionAttemptReceipt).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["S6", Object.assign(new Error("Not Found"), { status: 404 })],
    [
      "S10",
      Object.assign(new Error("5 NOT_FOUND: post t3_post has been deleted"), {
        code: 5,
      }),
    ],
  ])(
    "refuses Join as not available right now on a %s miss, storing nothing (D13, #347)",
    async (_shape, error) => {
      hoisted.context.userId = "t2_user";
      hoisted.reddit.getPostById.mockRejectedValueOnce(error);
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));

      await createRouteHarness().get(apiRoutes.subscribe)!(
        { body: { attemptId } } as Request,
        { status } as unknown as Response,
      );

      expect(status).toHaveBeenCalledExactlyOnceWith(400);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ messageKey: "errors.join.goalUnavailable" }),
      );
      expect(hoisted.reddit.subscribeToCurrentSubreddit).not.toHaveBeenCalled();
      expect(hoisted.persistAcceptedSubscriberTracking).not.toHaveBeenCalled();
      expect(hoisted.storeSubscriptionAttemptReceipt).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(/subscribe_post_unavailable.*"postId":"t3_post"/),
      );
      info.mockRestore();
    },
  );

  it.each([
    [
      "S9 rate limit",
      Object.assign(new Error("Too Many Requests"), { status: 429 }),
    ],
    ["S4 permission", new Error("7 PERMISSION_DENIED: 403 Forbidden: private")],
    ["S7 transient", new Error("13 INTERNAL: upstream unavailable")],
  ])(
    "keeps Join working and warns when the goal check fails with %s (#399)",
    async (_shape, error) => {
      hoisted.context.userId = "t2_user";
      hoisted.reddit.getPostById.mockRejectedValueOnce(error);
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const json = vi.fn();

      await createRouteHarness().get(apiRoutes.subscribe)!(
        { body: { attemptId } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ type: "subscribe" }),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /subscribe_post_availability_unknown.*"postId":"t3_post".*"reason":"lookup_failed_fail_open"/,
        ),
      );
      warn.mockRestore();
    },
  );

  it.each(["lookup failure", "approved post"])(
    "continues Join after %s",
    async (scenario) => {
      hoisted.context.userId = "t2_user";
      if (scenario === "lookup failure") {
        hoisted.reddit.getPostById.mockRejectedValueOnce(
          new Error("lookup unavailable"),
        );
      } else {
        hoisted.reddit.getPostById.mockResolvedValueOnce({
          approved: true,
          removed: false,
          spam: false,
        });
      }
      const json = vi.fn();
      await createRouteHarness().get(apiRoutes.subscribe)!(
        { body: { attemptId } } as Request,
        { json } as unknown as Response,
      );
      expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
      expect(hoisted.storeSubscriptionAttemptReceipt).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ type: "subscribe" }),
      );
    },
  );

  it.each([
    { postKind: "subscriber-goal-v1", postHeight: "regular", offered: true },
    { postKind: "subscribe-only-v1", postHeight: "tiny", offered: false },
  ])(
    "marks a confirmed $postHeight join as Post-join eligible: $offered",
    async ({ offered, ...goal }) => {
      hoisted.context.userId = "t2_user";
      hoisted.getSubGoalData.mockResolvedValue({
        ...(await hoisted.getSubGoalData()),
        completedTime: 0,
        ...goal,
      });
      await createRouteHarness().get(apiRoutes.subscribe)?.(
        { body: { attemptId } } as Request,
        { json: vi.fn() } as unknown as Response,
      );
      expect(hoisted.recordStatisticsConfirmedJoin).toHaveBeenCalledWith(
        hoisted.redis,
        expect.objectContaining({
          attemptId,
          secondaryCtaEligible: true,
          postJoinCtaEligible: offered,
        }),
      );
    },
  );

  it("stores an exact-attempt receipt immediately after Reddit succeeds", async () => {
    hoisted.context.userId = "t2_user";
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.subscribe)?.(
      { body: { attemptId } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.storeSubscriptionAttemptReceipt).toHaveBeenCalledWith(
      hoisted.redis,
      attemptId,
      "t3_post",
      "t2_user",
    );
    expect(
      hoisted.reddit.subscribeToCurrentSubreddit.mock.invocationCallOrder[0],
    ).toBeLessThan(
      hoisted.storeSubscriptionAttemptReceipt.mock.invocationCallOrder[0]!,
    );
    expect(
      hoisted.storeSubscriptionAttemptReceipt.mock.invocationCallOrder[0],
    ).toBeLessThan(
      hoisted.applySubscriberTracking.mock.invocationCallOrder[0]!,
    );
  });

  it("returns a safe failure when an exact-attempt receipt cannot be stored", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.storeSubscriptionAttemptReceipt.mockRejectedValue(
      new Error("redis unavailable"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.subscribe)?.(
      { body: { attemptId } } as Request,
      { status } as unknown as Response,
    );

    expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledWith(503);
    expect(hoisted.applySubscriberTracking).not.toHaveBeenCalled();
  });

  it("surfaces ambiguity when Reddit accepts but durable tracking cannot be saved", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.persistAcceptedSubscriberTracking.mockRejectedValue(
      new Error("redis unavailable"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.subscribe)?.(
      { body: { attemptId } } as Request,
      { status } as unknown as Response,
    );

    expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(/^Reddit may have accepted the join/),
      }),
    );
    expect(hoisted.storeSubscriptionAttemptReceipt).not.toHaveBeenCalled();
    expect(hoisted.recordStatisticsConfirmedJoin).not.toHaveBeenCalled();
    expect(hoisted.applySubscriberTracking).not.toHaveBeenCalled();
  });

  it("replays durable acceptance after a receipt write fails without rejoining", async () => {
    hoisted.context.userId = "t2_user";
    const pending = {
      operationId: "op-winner",
      userId: "t2_user",
      postId: "t3_post",
      username: "TinyUser",
      subscribers: 101,
      timestamp: Date.now(),
      shareUsername: true,
      erasureGeneration: "",
      phase: "pending" as const,
      attempts: 0,
    };
    hoisted.persistAcceptedSubscriberTracking.mockResolvedValue({
      operation: pending,
      created: true,
    });
    hoisted.storeSubscriptionAttemptReceipt.mockRejectedValueOnce(
      new Error("receipt unavailable"),
    );
    const routes = createRouteHarness();
    const firstJson = vi.fn();
    const firstStatus = vi.fn(() => ({ json: firstJson }));
    await routes.get(apiRoutes.subscribe)?.(
      { body: { attemptId } } as Request,
      { status: firstStatus } as unknown as Response,
    );

    hoisted.storeSubscriptionAttemptReceipt.mockResolvedValue(undefined);
    hoisted.getSubscriptionAcceptanceEvidence.mockResolvedValue({
      postId: "t3_post",
      userId: "t2_user",
      acceptedAt: pending.timestamp,
      expiresAt: pending.timestamp + 120_000,
    });
    hoisted.getPendingSubscriberTracking.mockResolvedValue(pending);
    hoisted.reddit.getPostById.mockResolvedValue({ removed: true });
    const secondJson = vi.fn();
    await routes.get(apiRoutes.subscribe)?.(
      { body: { attemptId } } as Request,
      { json: secondJson } as unknown as Response,
    );

    expect(hoisted.reddit.getPostById).toHaveBeenCalledOnce();
    expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
    // Each delivery offers the same attempt; the store counts it once (#461).
    expect(
      hoisted.recordStatisticsConfirmedJoin.mock.calls.map(
        ([, options]) => options.attemptId,
      ),
    ).toEqual([attemptId, attemptId]);
    expect(hoisted.applySubscriberTracking).toHaveBeenCalledOnce();
    expect(secondJson).toHaveBeenCalledWith(
      expect.objectContaining({ type: "subscribe", postId: "t3_post" }),
    );
  });

  it("does not report Tiny success when subscriber history persistence fails", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.applySubscriberTracking.mockRejectedValue(
      new Error("redis unavailable"),
    );
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      goal: 0,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "tiny",
      autoCreateNextGoal: false,
      language: "en",
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { status } as unknown as Response,
    );

    expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
    expect(hoisted.applySubscriberTracking).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        message: expect.stringMatching(
          /^Could not join the community\. Reference: subscribe-/,
        ),
      }),
    );
    expect(hoisted.realtime.send).not.toHaveBeenCalled();
  });

  it("returns JSON service unavailable when Reddit subscription fails", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.reddit.subscribeToCurrentSubreddit.mockRejectedValue(
      new Error("reddit unavailable"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        message: expect.stringMatching(
          /^Could not join the community\. Reference: subscribe-/,
        ),
      }),
    );
    expect(hoisted.applySubscriberTracking).not.toHaveBeenCalled();
    expect(hoisted.realtime.send).not.toHaveBeenCalled();
  });

  it("does not duplicate Tiny tracking or realtime for an existing subscriber", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.applySubscriberTracking.mockResolvedValue("obsolete");
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      subredditDisplayName: "ExampleSub",
      colorTheme: "red",
      postHeight: "tiny",
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as SubscribeResponse;
    expect(response.state).toMatchObject({
      subscribed: true,
      subreddit: { subscribers: 100 },
    });
    expect(hoisted.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
    expect(hoisted.applySubscriberTracking).toHaveBeenCalledOnce();
    expect(hoisted.realtime.send).not.toHaveBeenCalled();
    expect(hoisted.checkCompletionStatus).not.toHaveBeenCalled();
  });

  it("keeps Tiny subscription success when realtime publication fails", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.realtime.send.mockRejectedValue(new Error("realtime unavailable"));
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      subredditDisplayName: "ExampleSub",
      colorTheme: "red",
      postHeight: "tiny",
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "subscribe",
        state: expect.objectContaining({ subscribed: true }),
      }),
    );
  });

  it.each([apiRoutes.refresh, apiRoutes.subscribe])(
    "does not run completion from a recovered target on %s",
    async (route) => {
      hoisted.context.userId = "t2_user";
      hoisted.isTrackedSubscriber.mockResolvedValue(true);
      hoisted.getSubGoalData.mockResolvedValue({
        postKind: "subscriber-goal-v1",
        goal: 99,
        fromSnapshot: true,
        recentSubscriber: null,
        completedTime: 0,
        subredditDisplayName: "ExampleSub",
        headerText: null,
        colorTheme: "red",
        postHeight: "regular",
        language: "en",
        afterSubscribeAction: { type: "disabled" },
      });
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(route)?.(
        { body: { shareUsername: true } } as Request,
        { json } as unknown as Response,
      );
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          state: expect.objectContaining({ goal: 99 }),
        }),
      );
      expect(hoisted.checkCompletionStatus).not.toHaveBeenCalled();
    },
  );

  it("keeps regular subscription success when completion checking fails", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.checkCompletionStatus.mockRejectedValue(
      new Error("completion unavailable"),
    );
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 101,
      recentSubscriber: null,
      completedTime: 0,
      subredditDisplayName: "ExampleSub",
      headerText: null,
      colorTheme: "red",
      postHeight: "regular",
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.subscribe)?.(
      { body: { shareUsername: true } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.checkCompletionStatus).toHaveBeenCalledOnce();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "subscribe",
        state: expect.objectContaining({
          subscribed: true,
          subreddit: expect.objectContaining({ subscribers: 101 }),
        }),
      }),
    );
  });

  it("records NSFW Tiny subscriptions without publicly sharing the username", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      nsfw: true,
    });
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      subredditDisplayName: "ExampleSub",
      colorTheme: "red",
      postHeight: "tiny",
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.applySubscriberTracking).toHaveBeenCalledWith(
      hoisted.redis,
      expect.objectContaining({
        postId: "t3_post",
        subscribers: 101,
        userId: "t2_user",
        username: "TinyUser",
        shareUsername: false,
      }),
    );
    expect(hoisted.realtime.send).toHaveBeenCalledWith("subscriber_updates", {
      type: "sub",
      newSubscriberCount: 101,
      subscriberCountReadAtMs: expect.any(Number),
    });
  });

  it("does not share a Tiny subscriber username when safety metadata is missing", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
    });
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      subredditDisplayName: "ExampleSub",
      colorTheme: "red",
      postHeight: "tiny",
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.applySubscriberTracking).toHaveBeenCalledWith(
      hoisted.redis,
      expect.objectContaining({
        postId: "t3_post",
        subscribers: 101,
        userId: "t2_user",
        username: "TinyUser",
        shareUsername: false,
      }),
    );
  });

  it("does not subscribe a Tiny viewer when their username cannot be resolved", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.reddit.getCurrentUsername.mockResolvedValue(null);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      subredditDisplayName: "ExampleSub",
      colorTheme: "red",
      postHeight: "tiny",
      language: "en",
      afterSubscribeAction: { type: "disabled" },
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        message: "Unable to resolve username.",
      }),
    );
    expect(hoisted.reddit.subscribeToCurrentSubreddit).not.toHaveBeenCalled();
    expect(hoisted.applySubscriberTracking).not.toHaveBeenCalled();
    expect(hoisted.realtime.send).not.toHaveBeenCalled();
  });

  function seedAutomaticCard(
    type: "top-post-day" | "newest-post" | "link" = "top-post-day",
  ) {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    const data = {
      postKind: "subscriber-goal-v1",
      postHeight: "regular",
      completedTime: 0,
      goal: 200,
      colorTheme: "red",
      language: "en",
      afterSubscribeAction: {
        type,
        buttonText: "A custom configured label",
        colorTheme: "blue",
        ...(type === "link" ? { url: "https://example.com/" } : {}),
      },
    };
    hoisted.getSubGoalData.mockResolvedValue(data);
    return data;
  }
  async function requestAction(query?: Record<string, unknown>) {
    const json = vi.fn();
    const res = { json, status: vi.fn(() => res) };
    await createRouteHarness().get(apiRoutes.afterSubscribeTarget)?.(
      { query } as Request,
      res as unknown as Response,
    );
    return res;
  }

  it.each(["top-post-day", "newest-post", "link"] as const)(
    "resolves only the automatic partner of configured %s",
    async (type) => {
      seedAutomaticCard(type);
      const target = {
        id: "t3_target",
        authorName: "CommunityMember",
        url: "https://www.reddit.com/r/ExampleSub/comments/target",
      };
      hoisted.reddit.getTopPosts.mockReturnValue({
        all: vi.fn(async () => [target]),
      });
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () => [target]),
      });
      const selector = type === "top-post-day" ? "newest-post" : "top-post-day";
      const res = await requestAction({
        automaticAction: selector,
        type: "link",
        url: "https://forged.example/",
      });
      expect(res.json).toHaveBeenCalledWith({ target: { url: target.url } });
      expect(hoisted.reddit.getTopPosts).toHaveBeenCalledTimes(
        selector === "top-post-day" ? 1 : 0,
      );
      expect(hoisted.reddit.getNewPosts).toHaveBeenCalledTimes(
        selector === "newest-post" ? 1 : 0,
      );
      expect(hoisted.recordCtaClick).not.toHaveBeenCalled();
      expect(hoisted.recordStatisticsCtaClick).not.toHaveBeenCalled();
    },
  );

  it.each([
    "link",
    "disabled",
    "",
    "top-post-day",
    ["newest-post", "newest-post"],
    ["newest-post"],
    { type: "newest-post" },
    42,
    null,
    undefined,
  ])(
    "rejects unsupported, mismatched or malformed automatic selector %j",
    async (selector) => {
      seedAutomaticCard();
      const res = await requestAction({ automaticAction: selector });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
      expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    },
  );

  it.each(["logged out", "untracked"])(
    "resolves automatic actions for %s viewers without requiring Join",
    async (viewer) => {
      seedAutomaticCard();
      if (viewer === "logged out") hoisted.context.userId = null;
      if (viewer === "untracked")
        hoisted.isTrackedSubscriber.mockResolvedValue(false);
      const target = {
        id: "t3_target",
        authorName: "CommunityMember",
        url: "https://www.reddit.com/r/ExampleSub/comments/target",
      };
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () => [target]),
      });
      const res = await requestAction({ automaticAction: "newest-post" });
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ target: { url: target.url } });
      expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
    },
  );

  it.each(["CTA-only", "Tiny", "completed", "blacklisted", "disabled"])(
    "rejects automatic actions for %s before any listing lookup",
    async (reason) => {
      const data = seedAutomaticCard();
      if (reason === "CTA-only") {
        data.postKind = "cta-only-v1";
        data.postHeight = "cta";
      }
      if (reason === "Tiny") {
        data.postKind = "subscribe-only-v1";
        data.postHeight = "tiny";
      }
      if (reason === "completed") data.completedTime = 1_000;
      if (reason === "disabled")
        hoisted.getSubGoalData.mockResolvedValue({
          ...data,
          afterSubscribeAction: { type: "disabled" },
        });
      if (reason === "blacklisted")
        hoisted.isSubredditBlacklisted.mockResolvedValue(true);
      const res = await requestAction({ automaticAction: "newest-post" });
      expect(res.status).toHaveBeenCalledWith(
        reason === "disabled" ? 400 : 403,
      );
      expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
      expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalledWith(
        expect.objectContaining({ target: expect.anything() }),
      );
    },
  );

  it.each(["automaticAction[]", "automaticAction[type]"])(
    "rejects malformed selector key %s before fetching listings",
    async (key) => {
      seedAutomaticCard();
      const res = await requestAction({ [key]: "newest-post" });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
      expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    },
  );

  it.each([true, undefined, "unknown"])(
    "permits automatic actions when the community NSFW flag is %j",
    async (nsfw) => {
      seedAutomaticCard();
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        name: "ExampleSub",
        nsfw,
      });
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () => [
          {
            id: "t3_recent",
            url: "https://reddit.com/r/ExampleSub/comments/recent",
          },
        ]),
      });
      const res = await requestAction({ automaticAction: "newest-post" });
      expect(res.json).toHaveBeenCalledWith({
        target: { url: "https://reddit.com/r/ExampleSub/comments/recent" },
      });
    },
  );

  it.each([false, true])(
    "filters app authors from configured and automatic Most Recent, except in promo (promo=%s)",
    async (promo) => {
      for (const automatic of [false, true]) {
        seedAutomaticCard(automatic ? "top-post-day" : "newest-post");
        hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
          name: promo ? "SubGoal" : "ExampleSub",
          nsfw: false,
        });
        hoisted.reddit.getNewPosts.mockReturnValue({
          all: vi.fn(async () => [
            {
              id: "t3_post",
              authorName: "CommunityMember",
              url: "https://reddit.com/current",
            },
            {
              id: "t3_app",
              authorName: "u/Subscriber-Goal",
              url: "https://reddit.com/app",
            },
            {
              id: "t3_user",
              authorName: "CommunityMember",
              url: "https://reddit.com/user",
            },
          ]),
        });
        const res = await requestAction(
          automatic ? { automaticAction: "newest-post" } : undefined,
        );
        expect(res.json).toHaveBeenCalledWith({
          target: {
            url: promo ? "https://reddit.com/app" : "https://reddit.com/user",
          },
        });
      }
      expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
    },
  );

  it("does not prefetch either dynamic target while loading a subscribed active card", async () => {
    seedAutomaticCard();
    const json = vi.fn();
    const res = { json, setHeader: vi.fn() };
    await createRouteHarness().get(apiRoutes.init)?.(
      { headers: {} } as Request,
      res as unknown as Response,
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        state: expect.objectContaining({ subscribed: true }),
      }),
    );
    expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
  });

  it("returns the current top-day post as a minimal navigation target", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 200,
      colorTheme: "red",
      postHeight: "regular",
      language: "en",
      afterSubscribeAction: {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "pink",
      },
    });
    const all = vi.fn().mockResolvedValue([
      {
        id: "t3_top",
        title: "Top post",
        url: "https://www.reddit.com/r/ExampleSub/comments/top",
        permalink: "/r/ExampleSub/comments/top",
        authorName: "ignored",
      },
    ]);
    hoisted.reddit.getTopPosts.mockReturnValue({ all });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.reddit.getTopPosts).toHaveBeenCalledWith({
      subredditName: "ExampleSub",
      timeframe: "day",
      limit: 25,
      pageSize: 25,
    });
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    expect(all).toHaveBeenCalledOnce();
    expect(json).toHaveBeenCalledWith({
      target: {
        url: "https://www.reddit.com/r/ExampleSub/comments/top",
        permalink: "/r/ExampleSub/comments/top",
      },
    });
  });

  it.each([true, false])(
    "checks day and week before Most Recent (eligible weekly post=%s)",
    async (hasWeeklyPost) => {
      hoisted.context.userId = "t2_user";
      hoisted.context.postId = "t3_current";
      hoisted.isTrackedSubscriber.mockResolvedValue(true);
      hoisted.getSubGoalData.mockResolvedValue({
        afterSubscribeAction: {
          type: "top-post-day",
          buttonText: "View the Top Post Today",
          colorTheme: "red",
        },
      });
      const weekly = {
        id: "t3_weekly",
        authorName: "CommunityMember",
        url: "https://www.reddit.com/r/ExampleSub/comments/weekly",
        permalink: "/r/ExampleSub/comments/weekly",
      };
      const latest = {
        id: "t3_latest",
        authorName: "CommunityMember",
        url: "https://www.reddit.com/r/ExampleSub/comments/latest",
        permalink: "/r/ExampleSub/comments/latest",
      };
      hoisted.reddit.getTopPosts
        .mockReturnValueOnce({
          all: vi.fn().mockResolvedValue([
            {
              id: "t3_current",
              authorName: "CommunityMember",
              url: "https://www.reddit.com/r/ExampleSub/comments/current",
            },
            {
              id: "t3_app",
              authorName: "subscriber-goal",
              url: "https://www.reddit.com/r/ExampleSub/comments/app",
            },
            {
              id: "t3_invalid",
              authorName: "CommunityMember",
              url: "not a URL",
            },
          ]),
        })
        .mockReturnValueOnce({
          all: vi.fn().mockResolvedValue(hasWeeklyPost ? [weekly] : []),
        });
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi
          .fn()
          .mockResolvedValue([{ ...latest, id: "t3_current" }, latest]),
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(apiRoutes.afterSubscribeTarget)?.(
        {} as Request,
        { json } as unknown as Response,
      );

      expect(
        hoisted.reddit.getTopPosts.mock.calls.map(
          ([options]) => options.timeframe,
        ),
      ).toEqual(["day", "week"]);
      expect(hoisted.reddit.getNewPosts).toHaveBeenCalledTimes(
        hasWeeklyPost ? 0 : 1,
      );
      expect(hoisted.getRecentCommunityPostIds).not.toHaveBeenCalled();
      const { url, permalink } = hasWeeklyPost ? weekly : latest;
      expect(json).toHaveBeenCalledExactlyOnceWith({
        target: { url, permalink },
        ...(hasWeeklyPost ? {} : { fallbackAction: "newest-post" }),
      });
    },
  );

  it("allows app-authored crossposts in the promo subreddit and skips the current post", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.context.postId = "t3_current";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_subgoal",
      name: "sUbGoAl",
      numberOfSubscribers: 100,
      nsfw: false,
    });
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribeAction: {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "red",
      },
    });
    hoisted.reddit.getTopPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([
        {
          id: "t3_current",
          authorName: "subscriber-goal",
          url: "https://www.reddit.com/r/SubGoal/comments/current",
          permalink: "/r/SubGoal/comments/current",
        },
        {
          id: "t3_crosspost",
          authorName: "/u/SUBSCRIBER-GOAL",
          crosspostParentId: "t3_source",
          url: "/r/SourceSub/comments/source",
          permalink: "/r/SubGoal/comments/crosspost",
        },
      ]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.reddit.getTopPosts).toHaveBeenCalledWith({
      subredditName: "sUbGoAl",
      timeframe: "day",
      limit: 25,
      pageSize: 25,
    });
    expect(hoisted.reddit.getTopPosts).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith({
      target: {
        url: "https://www.reddit.com/r/SubGoal/comments/crosspost",
        permalink: "/r/SubGoal/comments/crosspost",
      },
    });
  });

  it("skips app-authored posts outside the promo subreddit", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribeAction: {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "red",
      },
    });
    hoisted.reddit.getTopPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([
        {
          id: "t3_app_post",
          authorName: "Subscriber-Goal",
          url: "https://www.reddit.com/r/ExampleSub/comments/app",
          permalink: "/r/ExampleSub/comments/app",
        },
        {
          id: "t3_malformed",
          authorName: "AnotherMember",
          url: "not a URL",
          permalink: "https://example.com/not-a-reddit-post",
        },
        {
          id: "t3_other_post",
          authorName: "CommunityMember",
          url: "https://i.redd.it/image.png",
          permalink: "/r/ExampleSub/comments/other",
        },
      ]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.reddit.getTopPosts).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith({
      target: {
        url: "https://www.reddit.com/r/ExampleSub/comments/other",
        permalink: "/r/ExampleSub/comments/other",
      },
    });
  });

  it("returns the most recent eligible post regardless of age without trusting a client action", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscribe-only-v1",
      goal: 0,
      colorTheme: "red",
      postHeight: "tiny",
      language: "en",
      afterSubscribeAction: {
        type: "newest-post",
        buttonText: "View the Most Recent Post Today",
        colorTheme: "blue",
      },
    });
    const all = vi.fn().mockResolvedValue([
      {
        id: "t3_post",
        createdAt: new Date("2026-09-08T12:00:00.000Z"),
        url: "https://www.reddit.com/r/ExampleSub/comments/current",
      },
      {
        id: "t3_invalid",
        createdAt: new Date("2026-09-08T11:00:00.000Z"),
        url: "not a URL",
      },
      {
        id: "t3_old",
        createdAt: new Date("2026-09-07T23:59:59.999Z"),
        url: "https://www.reddit.com/r/ExampleSub/comments/old",
      },
      {
        id: "t3_newest",
        createdAt: new Date("2026-09-08T10:00:00.000Z"),
        url: "https://www.reddit.com/r/ExampleSub/comments/newest",
      },
    ]);
    hoisted.reddit.getNewPosts.mockReturnValue({ all });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledWith({
      subredditName: "ExampleSub",
      limit: 25,
      pageSize: 25,
    });
    expect(json).toHaveBeenCalledWith({
      target: {
        url: "https://www.reddit.com/r/ExampleSub/comments/old",
      },
    });
  });

  it.each([
    { type: "top-post-day", hasEligiblePost: true },
    { type: "newest-post", hasEligiblePost: true },
    { type: "top-post-day", hasEligiblePost: false },
    { type: "newest-post", hasEligiblePost: false },
  ])(
    "skips unavailable $type candidates and accepts NSFW-tagged posts (eligible post: $hasEligiblePost)",
    async ({ type, hasEligiblePost }) => {
      hoisted.context.userId = "t2_user";
      hoisted.isTrackedSubscriber.mockResolvedValue(true);
      hoisted.getSubGoalData.mockResolvedValue({
        afterSubscribeAction: { type },
      });
      const candidates = [
        { removedByCategory: "automod_filtered" },
        { removed: true },
        { spam: true },
        { removedByCategory: "deleted" },
        { authorName: "[deleted]" },
      ].map((flags, i) => ({
        id: "t3_excluded" + i,
        url: "https://www.reddit.com/comments/excluded" + i,
        ...flags,
      }));
      const targetUrl = "https://www.reddit.com/comments/eligible";
      const listing = {
        all: vi.fn().mockResolvedValue(
          hasEligiblePost
            ? [
                ...candidates,
                {
                  id: "t3_eligible",
                  url: targetUrl,
                  spoiler: true,
                  nsfw: true,
                },
              ]
            : candidates,
        ),
      };
      const fetchListing =
        type === "top-post-day"
          ? hoisted.reddit.getTopPosts
          : hoisted.reddit.getNewPosts;
      if (type === "top-post-day") {
        hoisted.reddit.getNewPosts.mockReturnValue({
          all: vi.fn().mockResolvedValue([]),
        });
      }
      fetchListing.mockReturnValue(listing);
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));

      await createRouteHarness().get(apiRoutes.afterSubscribeTarget)!(
        {} as Request,
        { json, status } as unknown as Response,
      );

      if (hasEligiblePost) {
        expect(json).toHaveBeenCalledExactlyOnceWith({
          target: { url: targetUrl },
        });
        expect(fetchListing).toHaveBeenCalledOnce();
      } else {
        expect(json).toHaveBeenCalledWith({
          target: { url: "https://www.reddit.com/r/ExampleSub/submit/" },
          fallbackAction: "create-post",
        });
        if (type === "top-post-day") {
          expect(
            fetchListing.mock.calls.map(([request]) => request.timeframe),
          ).toEqual(["day", "week"]);
        }
      }
    },
  );

  it("falls back to Create Post when Most Recent has no valid target", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribeAction: {
        type: "newest-post",
        buttonText: "View the Most Recent Post Today",
        colorTheme: "red",
      },
    });
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([
        {
          id: "t3_invalid",
          createdAt: new Date("2026-09-08T10:00:00.000Z"),
          url: "not a URL",
        },
        {
          id: "t3_post",
          createdAt: new Date("2026-09-07T23:59:59.999Z"),
          url: "https://www.reddit.com/r/ExampleSub/comments/current",
        },
      ]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { json, status } as unknown as Response,
    );

    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({
      target: { url: "https://www.reddit.com/r/ExampleSub/submit/" },
      fallbackAction: "create-post",
    });
  });

  it.each([
    ["an untracked signed-in viewer", "t2_user"],
    ["a logged-out viewer", null],
  ])(
    "opens View Top Post Today on an SFW goal for %s without requiring Join",
    async (_viewer, userId) => {
      hoisted.context.userId = userId;
      hoisted.isTrackedSubscriber.mockResolvedValue(false);
      hoisted.getSubGoalData.mockResolvedValue({
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        completedTime: 0,
        language: "en",
        afterSubscribeAction: {
          type: "top-post-day",
          buttonText: "View the Top Post Today",
          colorTheme: "blue",
        },
      });
      hoisted.reddit.getTopPosts.mockReturnValue({
        all: vi.fn().mockResolvedValue([
          {
            id: "t3_target",
            authorName: "member",
            url: "https://www.reddit.com/r/ExampleSub/comments/target",
            permalink: "/r/ExampleSub/comments/target",
          },
        ]),
      });
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));

      await createRouteHarness().get(apiRoutes.afterSubscribeTarget)?.(
        {} as Request,
        { json, status } as unknown as Response,
      );

      expect(status).not.toHaveBeenCalled();
      expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
      expect(hoisted.reddit.getTopPosts).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith({
        target: {
          url: "https://www.reddit.com/r/ExampleSub/comments/target",
          permalink: "/r/ExampleSub/comments/target",
        },
      });
    },
  );

  it("rejects a non-automatic dynamic target in a blacklisted subreddit before any listing lookup", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.isSubredditBlacklisted.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      postHeight: "regular",
      completedTime: 0,
      language: "en",
      afterSubscribeAction: {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "blue",
      },
    });
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await createRouteHarness().get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { json, status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error" }),
    );
    expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
  });

  it("allows anonymous CTA-only posts to resolve a dynamic target", async () => {
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "cta-only-v1",
      afterSubscribeAction: {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "blue",
      },
    });
    hoisted.reddit.getTopPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([
        {
          id: "t3_target",
          authorName: "member",
          url: "https://www.reddit.com/r/ExampleSub/comments/target",
          permalink: "/r/ExampleSub/comments/target",
        },
      ]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { status, json } as unknown as Response,
    );

    expect(status).not.toHaveBeenCalledWith(403);
    expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({
      target: {
        url: "https://www.reddit.com/r/ExampleSub/comments/target",
        permalink: "/r/ExampleSub/comments/target",
      },
    });
  });

  it("rejects subscription attempts for CTA-only posts before authentication", async () => {
    hoisted.getSubGoalData.mockResolvedValue({ postKind: "cta-only-v1" });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.subscribe)?.(
      { body: {} } as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        message: "This post does not support joining.",
      }),
    );
    expect(hoisted.reddit.subscribeToCurrentSubreddit).not.toHaveBeenCalled();
  });

  it("does not query Reddit for a persisted link action", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
  });

  it("falls back to Create Post when every timeframe contains only excluded candidates", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribeAction: {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "red",
      },
    });
    hoisted.reddit.getTopPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue(
        Array.from({ length: 25 }, (_, index) => ({
          id: `t3_app_${index}`,
          authorName: "subscriber-goal",
          url: `https://www.reddit.com/r/ExampleSub/comments/app_${index}`,
          permalink: `/r/ExampleSub/comments/app_${index}`,
        })),
      ),
    });
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { json, status } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      target: { url: "https://www.reddit.com/r/ExampleSub/submit/" },
      fallbackAction: "create-post",
    });
    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(
      hoisted.reddit.getTopPosts.mock.calls.map(
        ([options]) => options.timeframe,
      ),
    ).toEqual(["day", "week"]);
  });

  it("does not hide a top-post API failure behind a broader fallback", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribeAction: {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "red",
      },
    });
    hoisted.reddit.getTopPosts.mockImplementation(() => {
      throw new Error("listing unavailable");
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(503);
    expect(hoisted.reddit.getTopPosts).toHaveBeenCalledTimes(1);
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    expect(hoisted.reddit.getTopPosts).toHaveBeenCalledWith({
      subredditName: "ExampleSub",
      timeframe: "day",
      limit: 25,
      pageSize: 25,
    });
  });

  it("returns a service error when Reddit cannot resolve the target", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribeAction: {
        type: "newest-post",
        buttonText: "View the Most Recent Post Today",
        colorTheme: "red",
      },
    });
    hoisted.reddit.getNewPosts.mockImplementation(() => {
      throw new Error("listing unavailable");
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.afterSubscribeTarget)?.(
      {} as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        message: "The post target could not be loaded.",
      }),
    );
  });

  it.each([
    { nsfw: true, requested: "newest-post", fallbackAction: undefined },
    { nsfw: false, requested: "top-post-day", fallbackAction: "newest-post" },
    {
      nsfw: undefined,
      requested: "newest-post",
      fallbackAction: undefined,
    },
  ])(
    "uses the activity index for $requested when NSFW is $nsfw",
    async ({ nsfw, requested, fallbackAction }) => {
      hoisted.context.userId = "t2_user";
      hoisted.isTrackedSubscriber.mockResolvedValue(true);
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        name: "ExampleSub",
        nsfw,
      });
      hoisted.getSubGoalData.mockResolvedValue({
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        afterSubscribeAction: {
          type: nsfw === undefined ? "top-post-day" : requested,
          colorTheme: "blue",
        },
      });
      const listing = { all: vi.fn().mockResolvedValue([]) };
      hoisted.reddit.getNewPosts.mockReturnValue(listing);
      hoisted.reddit.getTopPosts.mockReturnValue(listing);
      const indexed = [
        "t3_removed",
        "t3_spam",
        "t3_deleted",
        "t3_hidden",
        "t3_other",
        "t3_external",
        "t3_valid",
      ];
      hoisted.getRecentCommunityPostIds.mockResolvedValue(indexed);
      hoisted.reddit.getPostById.mockImplementation(async (id) => {
        const regular = {
          id,
          subredditName: "ExampleSub",
          permalink: "/r/ExampleSub/comments/" + id.slice(3) + "/",
        };
        if (id === "t3_removed")
          return { ...regular, removedByCategory: "automod_filtered" };
        if (id === "t3_spam") return { ...regular, spam: true };
        if (id === "t3_deleted")
          throw Object.assign(new Error("missing"), { status: 404 });
        if (id === "t3_hidden") return { ...regular, hidden: true };
        if (id === "t3_other") return { ...regular, subredditName: "OtherSub" };
        if (id === "t3_external")
          return { ...regular, permalink: null, url: "https://example.com" };
        return { ...regular, nsfw: true };
      });

      const json = vi.fn();
      await createRouteHarness().get(apiRoutes.afterSubscribeTarget)!(
        {
          query: nsfw === undefined ? { automaticAction: "newest-post" } : {},
        } as Request,
        { json } as unknown as Response,
      );
      expect(json).toHaveBeenCalledExactlyOnceWith({
        target: {
          url: "https://www.reddit.com/r/ExampleSub/comments/valid/",
          permalink: "/r/ExampleSub/comments/valid/",
        },
        ...(fallbackAction ? { fallbackAction } : {}),
      });
      expect(hoisted.reddit.getPostById.mock.calls.flat()).toEqual(indexed);
      if (nsfw !== false)
        expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
    },
  );

  it("opens Create Post when Reddit denies access to both existing-post sources", async () => {
    seedAutomaticCard("newest-post");
    const denial = Object.assign(new Error("permission denied"), {
      status: 403,
    });
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn().mockRejectedValue(denial),
    });
    hoisted.getRecentCommunityPostIds.mockResolvedValue(["t3_inaccessible"]);
    hoisted.reddit.getPostById.mockRejectedValue(denial);
    const res = await requestAction();
    expect(res.json).toHaveBeenCalledExactlyOnceWith({
      target: { url: "https://www.reddit.com/r/ExampleSub/submit/" },
      fallbackAction: "create-post",
    });
  });

  it.each([
    ["S6", Object.assign(new Error("missing"), { status: 404 })],
    [
      "S10",
      Object.assign(
        new Error("5 NOT_FOUND: post t3_filtered has been deleted"),
        {
          code: 5,
        },
      ),
    ],
  ])(
    "skips an indexed %s miss with a log and still opens the next post (D13, #347)",
    async (_shape, error) => {
      hoisted.context.userId = "t2_user";
      hoisted.isTrackedSubscriber.mockResolvedValue(true);
      hoisted.getSubGoalData.mockResolvedValue({
        afterSubscribeAction: { type: "newest-post" },
      });
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn().mockResolvedValue([]),
      });
      hoisted.getRecentCommunityPostIds.mockResolvedValue([
        "t3_filtered",
        "t3_valid",
      ]);
      hoisted.reddit.getPostById.mockImplementation(async (id) => {
        if (id === "t3_filtered") throw error;
        return {
          id,
          subredditName: "ExampleSub",
          permalink: "/r/ExampleSub/comments/valid/",
        };
      });
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));

      await createRouteHarness().get(apiRoutes.afterSubscribeTarget)!(
        {} as Request,
        { json, status } as unknown as Response,
      );

      expect(status).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          target: expect.objectContaining({
            permalink: "/r/ExampleSub/comments/valid/",
          }),
        }),
      );
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          /dynamic_post_lookup_skipped.*"postId":"t3_filtered".*"reason":"post_unavailable"/,
        ),
      );
      info.mockRestore();
    },
  );

  it("retains the retry response when an indexed post lookup is inconclusive", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.isTrackedSubscriber.mockResolvedValue(true);
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribeAction: { type: "newest-post" },
    });
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn().mockResolvedValue([]),
    });
    hoisted.getRecentCommunityPostIds.mockResolvedValue(["t3_uncertain"]);
    hoisted.reddit.getPostById.mockRejectedValue(new Error("Reddit timed out"));
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    await createRouteHarness().get(apiRoutes.afterSubscribeTarget)!(
      {} as Request,
      { status } as unknown as Response,
    );
    expect(status).toHaveBeenCalledExactlyOnceWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ messageKey: "errors.api.postTargetFailed" }),
    );
  });

  it.each([true, undefined])(
    "publishes the NSFW pair when nsfw=%s and restores the saved pair in SFW",
    async (nsfw) => {
      seedAutomaticCard("top-post-day");
      const subreddit = {
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        nsfw,
      };
      hoisted.reddit.getCurrentSubreddit.mockImplementation(
        async () => subreddit,
      );
      const routes = createRouteHarness();
      const json = vi.fn();
      const init = () =>
        routes.get(apiRoutes.init)!(
          {} as Request,
          { json } as unknown as Response,
        );
      await init();
      expect(json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          state: expect.objectContaining({
            afterSubscribeAction: expect.objectContaining({
              type: "link",
              url: "https://www.reddit.com/r/ExampleSub/submit/",
            }),
            automaticAfterSubscribeAction: expect.objectContaining({
              type: "newest-post",
            }),
          }),
        }),
      );

      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn().mockResolvedValue([]),
      });
      const targetResult = await requestAction({
        automaticAction: "newest-post",
      });
      expect(targetResult.json).toHaveBeenCalledWith(
        expect.objectContaining({ fallbackAction: "create-post" }),
      );
      expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();

      subreddit.nsfw = false;
      await init();
      expect(json).toHaveBeenLastCalledWith(
        expect.objectContaining({
          state: expect.objectContaining({
            afterSubscribeAction: expect.objectContaining({
              type: "top-post-day",
            }),
            automaticAfterSubscribeAction: expect.objectContaining({
              type: "newest-post",
            }),
          }),
        }),
      );
    },
  );

  it.each([true, undefined])(
    "opens Most Recent before Join when nsfw=%s",
    async (nsfw) => {
      hoisted.context.userId = "t2_user";
      hoisted.isTrackedSubscriber.mockResolvedValue(false);
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        nsfw,
      });
      hoisted.getSubGoalData.mockResolvedValue({
        postKind: "subscriber-goal-v1",
        postHeight: "regular",
        afterSubscribeAction: {
          type: "newest-post",
          buttonText: "View the Most Recent Post",
          colorTheme: "blue",
        },
      });
      const topUrl = "https://www.reddit.com/r/ExampleSub/comments/top";
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi
          .fn()
          .mockResolvedValue([{ id: "t3_top", url: topUrl, nsfw: true }]),
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(apiRoutes.afterSubscribeTarget)?.(
        {} as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledWith({
        target: { url: topUrl },
      });
      expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
      expect(hoisted.reddit.getTopPosts).not.toHaveBeenCalled();
    },
  );

  it.each(["subscriber-goal-v1", "subscribe-only-v1"])(
    "records %s public activity without requiring Join",
    async (postKind) => {
      hoisted.getSubGoalData.mockResolvedValue({
        postKind,
        afterSubscribePreset: "discord",
        afterSubscribeAction: { type: "link" },
      });
      hoisted.isClickActivityPreset.mockReturnValue(true);
      hoisted.isTrackedSubscriber.mockResolvedValue(false);
      const routes = createRouteHarness();
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));
      const request = {
        header: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        body: { userId: "t2_forged", postId: "t3_forged" },
      } as unknown as Request;
      for (const [userId, identity] of [
        [null, "visitor:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
        ["t2_untracked", "user:t2_untracked"],
        ["t2_tracked", "user:t2_tracked"],
      ] as const) {
        hoisted.context.userId = userId;
        await routes.get(apiRoutes.ctaClick)?.(request, {
          json,
          status,
        } as unknown as Response);
        expect(hoisted.recordCtaClick).toHaveBeenLastCalledWith(
          hoisted.redis,
          "t3_post",
          identity,
          { nowMs: expect.any(Number) },
        );
        expect(json).toHaveBeenLastCalledWith({ status: "ok" });
      }
      expect(status).not.toHaveBeenCalled();
      expect(hoisted.recordCtaClick).toHaveBeenCalledTimes(3);
      expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      visitor: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
      identity: "visitor:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    },
    { visitor: undefined, identity: undefined },
    { visitor: "invalid", identity: undefined },
    { visitor: "t2_forged", identity: undefined },
  ])(
    "allows anonymous CTA-only navigation and records only usable visitor identity ($visitor)",
    async ({ visitor, identity }) => {
      hoisted.getSubGoalData.mockResolvedValue({
        postKind: "cta-only-v1",
        afterSubscribePreset: "discord",
        afterSubscribeAction: { type: "link" },
      });
      hoisted.isClickActivityPreset.mockReturnValue(true);
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(apiRoutes.ctaClick)?.(
        { header: () => visitor } as unknown as Request,
        { json } as unknown as Response,
      );
      if (identity)
        expect(hoisted.recordCtaClick).toHaveBeenCalledExactlyOnceWith(
          hoisted.redis,
          "t3_post",
          identity,
          { nowMs: expect.any(Number) },
        );
      else expect(hoisted.recordCtaClick).not.toHaveBeenCalled();
      expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith({ status: "ok" });
    },
  );

  it("logs an uncounted CTA once per reason without adding a click or exposing a viewer", async () => {
    const redis = new FakeRedisImpl();
    const activity = await vi.importActual<
      typeof import("../data/ctaActivity")
    >("../data/ctaActivity");
    hoisted.recordCtaClick.mockImplementation(
      (_redis, postId, identity, options) =>
        activity.recordCtaClick(redis as never, postId, identity, options),
    );
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "cta-only-v1",
      afterSubscribePreset: "discord",
      afterSubscribeAction: { type: "link" },
    });
    hoisted.isClickActivityPreset.mockReturnValue(true);
    resetDiagnosticOnceKeys();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const handler = createRouteHarness().get(apiRoutes.ctaClick);
      const respond = async (visitor?: string) => {
        const json = vi.fn();
        const status = vi.fn(() => ({ json }));
        await handler?.(
          { header: () => visitor } as unknown as Request,
          { json, status } as unknown as Response,
        );
        expect(status).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({ status: "ok" });
      };
      const visitor = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      await respond(visitor);
      expect(diagnosticLines(info, "cta_click_not_counted")).toEqual([]);
      await respond(visitor);
      await respond(visitor);
      await respond();
      await respond();

      const events = diagnosticLines(info, "cta_click_not_counted");
      expect(events).toEqual([
        expect.objectContaining({
          postId: "t3_post",
          reason: "already_claimed",
        }),
        expect.objectContaining({ postId: "t3_post", reason: "no_identity" }),
      ]);
      expect(JSON.stringify(events)).not.toContain(visitor);
      await expect(
        activity.getCtaActivityMetric(redis as never, "t3_post", "discord"),
      ).resolves.toMatchObject({ count: 1 });
    } finally {
      info.mockRestore();
      resetDiagnosticOnceKeys();
    }
  });

  it("logs the anonymous daily limit at the route and still counts a signed-in viewer", async () => {
    const redis = new FakeRedisImpl();
    const activity = await vi.importActual<
      typeof import("../data/ctaActivity")
    >("../data/ctaActivity");
    hoisted.recordCtaClick.mockImplementation(
      (_redis, postId, identity, options) =>
        activity.recordCtaClick(redis as never, postId, identity, options),
    );
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "cta-only-v1",
      afterSubscribePreset: "discord",
      afterSubscribeAction: { type: "link" },
    });
    hoisted.isClickActivityPreset.mockReturnValue(true);
    resetDiagnosticOnceKeys();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const handler = createRouteHarness().get(apiRoutes.ctaClick);
      const respond = async (visitor: string) => {
        const json = vi.fn();
        await handler?.(
          { header: () => visitor } as unknown as Request,
          { json, status: vi.fn(() => ({ json })) } as unknown as Response,
        );
        expect(json).toHaveBeenCalledWith({ status: "ok" });
      };
      const visitorAt = (index: number) =>
        `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, "0")}`;
      const limit = activity.anonymousCtaDailyLimit;
      for (let index = 0; index < limit; index++) {
        await respond(visitorAt(index));
      }
      expect(diagnosticLines(info, "cta_click_not_counted")).toEqual([]);

      await respond(visitorAt(limit));
      await respond(visitorAt(limit + 1));
      const events = diagnosticLines(info, "cta_click_not_counted");
      expect(events).toEqual([
        expect.objectContaining({
          postId: "t3_post",
          reason: "anonymous_limit",
        }),
      ]);
      expect(JSON.stringify(events)).not.toContain(visitorAt(limit));
      await expect(
        activity.getCtaActivityMetric(redis as never, "t3_post", "discord"),
      ).resolves.toMatchObject({ count: limit });

      hoisted.context.userId = "t2_member";
      await respond(visitorAt(limit + 2));
      await expect(
        activity.getCtaActivityMetric(redis as never, "t3_post", "discord"),
      ).resolves.toMatchObject({ count: limit + 1 });
      expect(diagnosticLines(info, "cta_click_not_counted")).toHaveLength(1);
    } finally {
      info.mockRestore();
      resetDiagnosticOnceKeys();
    }
  });

  it("uses the click bucket's UTC day when the diagnostic crosses midnight", async () => {
    const redis = new FakeRedisImpl();
    const activity = await vi.importActual<
      typeof import("../data/ctaActivity")
    >("../data/ctaActivity");
    const midnight = Date.UTC(2026, 11, 15);
    const visitor = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const identity = "visitor:" + visitor;
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "cta-only-v1",
      afterSubscribePreset: "discord",
      afterSubscribeAction: { type: "link" },
    });
    hoisted.isClickActivityPreset.mockReturnValue(true);
    hoisted.recordCtaClick.mockImplementation(
      (_redis, postId, viewer, options) =>
        activity.recordCtaClick(redis as never, postId, viewer, options),
    );
    resetDiagnosticOnceKeys();
    vi.useFakeTimers({ toFake: ["Date"] });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      vi.setSystemTime(midnight - 20);
      await activity.recordCtaClick(redis as never, "t3_post", identity);
      const handler = createRouteHarness().get(apiRoutes.ctaClick);
      const respond = async () => {
        const json = vi.fn();
        const status = vi.fn(() => ({ json }));
        await handler?.(
          { header: () => visitor } as unknown as Request,
          { json, status } as unknown as Response,
        );
        expect(status).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({ status: "ok" });
      };

      hoisted.recordCtaClick.mockImplementationOnce(
        async (_redis, postId, viewer, options) => {
          const outcome = await activity.recordCtaClick(
            redis as never,
            postId,
            viewer,
            options,
          );
          vi.setSystemTime(midnight);
          return outcome;
        },
      );
      await respond(); // Replayed into yesterday's claim before midnight.
      await respond(); // The first click in today's bucket is counted.
      await respond(); // Today's duplicate has its own diagnostic.
      expect(diagnosticLines(info, "cta_click_not_counted")).toEqual([
        expect.objectContaining({ reason: "already_claimed" }),
        expect.objectContaining({ reason: "already_claimed" }),
      ]);
      await expect(
        activity.getCtaActivityMetric(redis as never, "t3_post", "discord"),
      ).resolves.toMatchObject({ count: 2 });
    } finally {
      info.mockRestore();
      vi.useRealTimers();
      resetDiagnosticOnceKeys();
    }
  });

  it("uses the trusted signed-in identity on CTA-only posts even if the visitor header changes", async () => {
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "cta-only-v1",
      afterSubscribePreset: "wiki",
      afterSubscribeAction: { type: "link" },
    });
    hoisted.isClickActivityPreset.mockReturnValue(true);
    hoisted.context.userId = "t2_viewer";
    const routes = createRouteHarness();
    const json = vi.fn();
    for (const visitor of [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ]) {
      await routes.get(apiRoutes.ctaClick)?.(
        { header: () => visitor } as unknown as Request,
        { json } as unknown as Response,
      );
    }
    expect(hoisted.recordCtaClick).toHaveBeenCalledTimes(2);
    expect(
      hoisted.recordCtaClick.mock.calls.every(
        (call) => call[2] === "user:t2_viewer",
      ),
    ).toBe(true);
    expect(hoisted.isTrackedSubscriber).not.toHaveBeenCalled();
  });

  it("rejects click recording for post-activity CTAs", async () => {
    hoisted.getSubGoalData.mockResolvedValue({
      afterSubscribePreset: "create-post",
      afterSubscribeAction: {
        type: "link",
        buttonText: "Create a New Post",
        url: "https://www.reddit.com/r/ExampleSub/submit/",
        colorTheme: "blue",
      },
    });
    const routes = createRouteHarness();
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));

    await routes.get(apiRoutes.ctaClick)?.(
      {} as Request,
      { status } as unknown as Response,
    );

    expect(status).toHaveBeenCalledWith(400);
    expect(hoisted.recordCtaClick).not.toHaveBeenCalled();
  });

  describe("rejection diagnostics (R-W2-02)", () => {
    const goalAction = {
      type: "top-post-day",
      buttonText: "View the Top Post Today",
      colorTheme: "blue",
    } as const;
    const goal = (overrides: Record<string, unknown> = {}) => ({
      postKind: "subscriber-goal-v1",
      postHeight: "regular",
      completedTime: 0,
      language: "en",
      afterSubscribeAction: goalAction,
      ...overrides,
    });
    const signedIn = () => {
      hoisted.context.userId = "t2_private";
    };

    it.each([
      {
        route: apiRoutes.subscribe,
        reason: "post_id_missing",
        status: 400,
        setup: () => {
          hoisted.context.postId = undefined as unknown as string;
        },
      },
      {
        route: apiRoutes.subscribe,
        reason: "invalid_attempt_id",
        status: 400,
        body: { attemptId: "not-a-uuid" },
      },
      {
        route: apiRoutes.subscribe,
        reason: "cta_only_post",
        status: 400,
        setup: () =>
          hoisted.getSubGoalData.mockResolvedValue(
            goal({ postKind: "cta-only-v1" }),
          ),
      },
      { route: apiRoutes.subscribe, reason: "login_required", status: 401 },
      {
        route: apiRoutes.subscribe,
        reason: "username_unavailable",
        status: 400,
        setup: () => {
          signedIn();
          hoisted.reddit.getCurrentUsername.mockResolvedValue(undefined);
        },
      },
      {
        route: apiRoutes.subscribe,
        reason: "goal_unavailable",
        status: 400,
        setup: () => {
          signedIn();
          hoisted.reddit.getPostById.mockResolvedValue({
            removedByCategory: "moderator",
          });
        },
      },
      {
        route: apiRoutes.afterSubscribeTarget,
        reason: "invalid_selector",
        status: 400,
        query: { automaticAction: ["a", "b"] },
      },
      {
        route: apiRoutes.afterSubscribeTarget,
        reason: "post_id_missing",
        status: 400,
        setup: () => {
          hoisted.context.postId = undefined as unknown as string;
        },
      },
      {
        route: apiRoutes.afterSubscribeTarget,
        reason: "automatic_action_unavailable",
        status: 403,
        query: { automaticAction: "newest-post" },
        setup: () =>
          hoisted.getSubGoalData.mockResolvedValue(goal({ completedTime: 1 })),
      },
      {
        route: apiRoutes.afterSubscribeTarget,
        reason: "selector_mismatch",
        status: 400,
        query: { automaticAction: "top-post-day" },
        setup: () => hoisted.getSubGoalData.mockResolvedValue(goal()),
      },
      {
        route: apiRoutes.afterSubscribeTarget,
        reason: "action_not_dynamic",
        status: 400,
      },
      {
        route: apiRoutes.afterSubscribeTarget,
        reason: "subreddit_blacklisted",
        status: 403,
        setup: () => {
          hoisted.getSubGoalData.mockResolvedValue(goal());
          hoisted.isSubredditBlacklisted.mockResolvedValue(true);
        },
      },
      {
        route: apiRoutes.ctaClick,
        reason: "post_id_missing",
        status: 400,
        setup: () => {
          hoisted.context.postId = undefined as unknown as string;
        },
      },
      {
        route: apiRoutes.ctaClick,
        reason: "click_activity_unsupported",
        status: 400,
      },
    ])(
      "logs $route $reason once and keeps the $status response",
      async ({ route, reason, status: expectedStatus, setup, body, query }) => {
        setup?.();
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        const json = vi.fn();
        const status = vi.fn(() => ({ json }));

        await createRouteHarness().get(route)!(
          {
            body,
            query: query ?? {},
            header: () => undefined,
          } as unknown as Request,
          { json, status } as unknown as Response,
        );

        expect(status).toHaveBeenCalledExactlyOnceWith(expectedStatus);
        expect(json).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: "error" }),
        );
        const rejected = info.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.includes('"event":"api_request_rejected"'));
        expect(rejected).toHaveLength(1);
        const payload = JSON.parse(rejected[0]!.replace("[diagnostic] ", ""));
        expect(payload).toMatchObject({
          route,
          reason,
          status: expectedStatus,
        });
        expect(rejected[0]).not.toMatch(/t2_private|TinyUser|not-a-uuid/);
        expect(
          hoisted.reddit.subscribeToCurrentSubreddit,
        ).not.toHaveBeenCalled();
        expect(
          hoisted.persistAcceptedSubscriberTracking,
        ).not.toHaveBeenCalled();
        expect(hoisted.recordCtaClick).not.toHaveBeenCalled();
        info.mockRestore();
      },
    );
  });
});

describe("notification settings routes", () => {
  const createHarness = () => {
    let getHandler: RouteHandler | undefined;
    let postHandler: RouteHandler | undefined;
    const router = {
      get: (path: string, handler: RouteHandler) => {
        if (path === apiRoutes.notificationSettings) getHandler = handler;
      },
      post: (path: string, handler: RouteHandler) => {
        if (path === apiRoutes.notificationSettings) postHandler = handler;
      },
    } as unknown as Router;
    registerPublicApiRoutes(router);
    return { getHandler, postHandler };
  };

  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.context.userId = null;
    hoisted.notifications.isOptedIn.mockResolvedValue(false);
    hoisted.notifications.optInCurrentUser.mockResolvedValue({ success: true });
    hoisted.notifications.optOutCurrentUser.mockResolvedValue({
      success: true,
    });
  });

  it("returns a disabled signed-out state without calling Devvit", async () => {
    const { getHandler } = createHarness();
    const json = vi.fn();
    await getHandler?.({} as Request, { json } as unknown as Response);
    expect(json).toHaveBeenCalledWith({
      type: "notification-settings",
      authenticated: false,
      enabled: false,
    });
    expect(hoisted.notifications.isOptedIn).not.toHaveBeenCalled();
  });

  it("reads the current Devvit opt-in state", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.notifications.isOptedIn.mockResolvedValue(true);
    const { getHandler } = createHarness();
    const json = vi.fn();
    await getHandler?.({} as Request, { json } as unknown as Response);
    expect(hoisted.notifications.isOptedIn).toHaveBeenCalledWith("t2_user");
    expect(json).toHaveBeenCalledWith({
      type: "notification-settings",
      authenticated: true,
      enabled: true,
    });
  });

  it("opts in and confirms the authoritative state", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.notifications.isOptedIn
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const { postHandler } = createHarness();
    const json = vi.fn();
    await postHandler?.(
      { body: { enabled: true } } as Request,
      { json } as unknown as Response,
    );
    expect(hoisted.notifications.optInCurrentUser).toHaveBeenCalledOnce();
    expect(hoisted.notifications.optOutCurrentUser).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({
      type: "notification-settings",
      authenticated: true,
      enabled: true,
    });
  });

  it("does not repeat an already-satisfied mutation", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.notifications.isOptedIn.mockResolvedValue(true);
    const { postHandler } = createHarness();
    await postHandler?.(
      { body: { enabled: true } } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    expect(hoisted.notifications.optInCurrentUser).not.toHaveBeenCalled();
    expect(hoisted.notifications.optOutCurrentUser).not.toHaveBeenCalled();
  });

  it.each([
    {
      fault: "a rejected opt-out",
      enabled: false,
      arrange: () => {
        hoisted.notifications.isOptedIn.mockResolvedValue(true);
        hoisted.notifications.optOutCurrentUser.mockResolvedValue({
          success: false,
          message: "Opt-out rejected.",
        });
      },
    },
    {
      fault: "a thrown opt-in",
      enabled: true,
      arrange: () => {
        hoisted.notifications.isOptedIn.mockResolvedValue(false);
        hoisted.notifications.optInCurrentUser.mockRejectedValue(
          new Error("transport"),
        );
      },
    },
    {
      fault: "an accepted opt-in that reads back unchanged",
      enabled: true,
      arrange: () => {
        hoisted.notifications.isOptedIn.mockResolvedValue(false);
        hoisted.notifications.optInCurrentUser.mockResolvedValue({
          success: true,
        });
      },
    },
  ])(
    "reports $fault as a failed update, never as saved",
    async ({ enabled, arrange }) => {
      hoisted.context.userId = "t2_private";
      arrange();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { postHandler } = createHarness();
        const json = vi.fn();
        const status = vi.fn(() => ({ json }));
        await postHandler?.(
          { body: { enabled } } as Request,
          { json, status } as unknown as Response,
        );
        expect(status).toHaveBeenCalledWith(503);
        expect(json).toHaveBeenCalledOnce();
        expect(json).toHaveBeenCalledWith(
          expect.objectContaining({
            messageKey: "errors.notifications.update",
          }),
        );
        expect(json).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "notification-settings" }),
        );
        const failures = diagnosticLines(error, "api_request_failed");
        expect(failures).toEqual([
          expect.objectContaining({
            route: apiRoutes.notificationSettings,
            workflow: "notification_settings",
            phase: "write",
            status: 503,
          }),
        ]);
        expect(JSON.stringify(failures)).not.toContain("t2_private");
      } finally {
        error.mockRestore();
      }
    },
  );

  it("reports a failed preference read instead of showing a default", async () => {
    hoisted.context.userId = "t2_user";
    hoisted.notifications.isOptedIn.mockRejectedValue(new Error("transport"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { getHandler } = createHarness();
      const json = vi.fn();
      const status = vi.fn(() => ({ json }));
      await getHandler?.(
        {} as Request,
        { json, status } as unknown as Response,
      );
      expect(status).toHaveBeenCalledWith(503);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ messageKey: "errors.notifications.load" }),
      );
      expect(diagnosticLines(error, "api_request_failed")).toEqual([
        expect.objectContaining({ phase: "read", status: 503 }),
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("logs each rejected mutation once without the user ID (R-W2-02)", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { postHandler } = createHarness();
    const respond = () =>
      ({ status: vi.fn(() => ({ json: vi.fn() })) }) as unknown as Response;
    await postHandler?.({ body: { enabled: true } } as Request, respond());
    hoisted.context.userId = "t2_private";
    await postHandler?.(
      { body: { enabled: "yes" } } as unknown as Request,
      respond(),
    );

    const rejected = info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('"event":"api_request_rejected"'));
    expect(rejected).toHaveLength(2);
    expect(rejected[0]).toContain('"reason":"login_required"');
    expect(rejected[1]).toContain('"reason":"invalid_enabled"');
    expect(rejected.join("\n")).not.toContain("t2_private");
    expect(hoisted.notifications.optInCurrentUser).not.toHaveBeenCalled();
    expect(hoisted.notifications.optOutCurrentUser).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it("rejects logged-out and malformed mutations", async () => {
    const { postHandler } = createHarness();
    const loggedOutJson = vi.fn();
    const loggedOutStatus = vi.fn(() => ({ json: loggedOutJson }));
    await postHandler?.(
      { body: { enabled: true } } as Request,
      { status: loggedOutStatus } as unknown as Response,
    );
    expect(loggedOutStatus).toHaveBeenCalledWith(401);

    hoisted.context.userId = "t2_user";
    const invalidJson = vi.fn();
    const invalidStatus = vi.fn(() => ({ json: invalidJson }));
    await postHandler?.(
      { body: { enabled: "yes" } } as unknown as Request,
      { status: invalidStatus } as unknown as Response,
    );
    expect(invalidStatus).toHaveBeenCalledWith(400);
  });

  it("handles concurrent notification setting mutations without corrupting state", async () => {
    const { postHandler } = createHarness();
    hoisted.context.userId = "t2_user";
    hoisted.notifications.isOptedIn.mockResolvedValue(false);
    hoisted.notifications.optInCurrentUser
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const resA = {
        json: vi.fn(),
        status: vi.fn(() => ({ json: vi.fn() })),
      } as unknown as Response;
      const resB = {
        json: vi.fn(),
        status: vi.fn(() => ({ json: vi.fn() })),
      } as unknown as Response;
      await Promise.all([
        postHandler?.({ body: { enabled: true } } as Request, resA),
        postHandler?.({ body: { enabled: true } } as Request, resB),
      ]);
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
