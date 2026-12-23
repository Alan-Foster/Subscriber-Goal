// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubGoalState, SubscribeOnlyState } from "../../shared/types/api";
import { tinySubscriptionConfirmationPhaseDurationMs } from "./components/TinySubscriptionConfirmation";

const hoisted = vi.hoisted(() => ({
  createState: () => ({
    goal: 1000,
    recentSubscriber: null,
    completedTime: null,
    headerText: null,
    colorTheme: "red",
    postHeight: "regular",
    language: "en",
    afterSubscribeAction: { type: "disabled" },
    subscribed: false,
    moderatorInstallPromoEligible: false,
    canViewStatistics: false,
    user: { id: "t2_user", username: "alice" },
    appSettings: {
      promoSubreddit: "SubGoal",
    },
    subreddit: {
      id: "t5_test",
      name: "ExampleSub",
      icon: "/icon.png",
      subscribers: 123,
      isNsfw: false,
    },
  }),
  createTinyState: (subscribed = false): SubscribeOnlyState => ({
    colorTheme: "red",
    postHeight: "tiny",
    promoSubreddit: "SubGoal",
    language: "en",
    afterSubscribeAction: { type: "disabled" },
    subscribed,
    authenticated: true,
    subreddit: {
      name: "ExampleSub",
      subscribers: 123,
      growth: { count: 4, period: "today" },
    },
  }),
  state: undefined as unknown as SubGoalState,
  subscribe: vi.fn(),
  requestSubscribeJson: vi.fn(),
  setError: vi.fn(),
  showNotice: vi.fn(),
  navigateTo: vi.fn(),
  showToast: vi.fn(),
  showLoginPrompt: vi.fn(),
  prohibited: false,
  notificationSettingsEntryEnabled: true,
  recordStatisticsEvent: vi.fn(),
}));

hoisted.state = hoisted.createState() as SubGoalState;

vi.mock("@devvit/web/client", () => ({
  context: {},
  navigateTo: hoisted.navigateTo,
  showToast: hoisted.showToast,
  showLoginPrompt: hoisted.showLoginPrompt,
}));

vi.mock("../hooks/useSubGoal", () => ({
  requestSubscribeJson: hoisted.requestSubscribeJson,
  useSubGoal: () => ({
    state: hoisted.state,
    loading: false,
    submitting: false,
    subscribe: hoisted.subscribe,
    setError: hoisted.setError,
    notice: null,
    showNotice: hoisted.showNotice,
    prohibited: hoisted.prohibited,
  }),
}));

vi.mock("../analytics/statisticsAnalytics", () => ({
  recordStatisticsEvent: hoisted.recordStatisticsEvent,
}));

vi.mock("./notificationFeatureFlags", () => ({
  get NOTIFICATION_SETTINGS_ENTRY_ENABLED() {
    return hoisted.notificationSettingsEntryEnabled;
  },
}));

import { App } from "./App";
import * as statisticsView from "./pages/loadStatisticsView";

describe("App", () => {
  const statisticsMetric = {
    value: 1,
    previousValue: 0,
    absoluteChange: 1,
    percentChange: null,
    comparisonStatus: "new",
  } as const;
  const statisticsReport = {
    schemaVersion: 2,
    subreddit: { name: "ExampleSub" },
    period: {
      hours: 24,
      generatedAt: "2026-11-02T12:00:00.000Z",
      start: "2026-11-01T13:00:00.000Z",
      end: "2026-11-02T12:00:00.000Z",
      previousStart: "2026-10-31T13:00:00.000Z",
      previousEnd: "2026-11-01T13:00:00.000Z",
      bucketGranularitySeconds: 3600,
    },
    metrics: {
      traffic: {
        impressions: statisticsMetric,
        viewingSessions: statisticsMetric,
      },
      visitors: {
        unique: statisticsMetric,
        new: statisticsMetric,
        returning: statisticsMetric,
        returningRate: statisticsMetric,
      },
      joins: {
        clicks: statisticsMetric,
        uniqueClickSessions: statisticsMetric,
        confirmed: statisticsMetric,
        clickSuccessRate: statisticsMetric,
        ctr: statisticsMetric,
      },
      ctas: {
        clicks: statisticsMetric,
        uniqueClickSessions: statisticsMetric,
        eligibleSessions: statisticsMetric,
        ctr: statisticsMetric,
        byLabel: [],
      },
      membership: {
        appTrackedSubscribedSessions: statisticsMetric,
        joinEligibleSessions: statisticsMetric,
      },
      postJoin: {
        clicks: statisticsMetric,
        uniqueClickSessions: statisticsMetric,
        eligibleSessions: statisticsMetric,
        ctr: statisticsMetric,
      },
      ctaOnly: {
        clicks: statisticsMetric,
        uniqueClickSessions: statisticsMetric,
        eligibleSessions: statisticsMetric,
        ctr: statisticsMetric,
      },
      interactions: {
        uniqueSessions: statisticsMetric,
        eligibleSessions: statisticsMetric,
        ctr: statisticsMetric,
      },
      legacy: { unclassifiedCtaClicks: statisticsMetric },
    },
    coverage: {
      trafficAndVisitors: {
        firstKnownAt: "2026-10-01T00:00:00.000Z",
        inferredFromLegacyData: false,
        current: { status: "complete", coveredHours: 24, requestedHours: 24 },
        previous: { status: "complete", coveredHours: 24, requestedHours: 24 },
      },
      sessionsAndInteractions: {
        firstKnownAt: "2026-10-01T00:00:00.000Z",
        inferredFromLegacyData: false,
        current: { status: "complete", coveredHours: 24, requestedHours: 24 },
        previous: { status: "complete", coveredHours: 24, requestedHours: 24 },
      },
      ctrInvariants: {
        firstKnownAt: "2026-10-01T00:00:00.000Z",
        inferredFromLegacyData: false,
        current: { status: "complete", coveredHours: 24, requestedHours: 24 },
        previous: { status: "complete", coveredHours: 24, requestedHours: 24 },
      },
      postJoin: {
        firstKnownAt: "2026-10-01T00:00:00.000Z",
        inferredFromLegacyData: false,
        current: { status: "complete", coveredHours: 24, requestedHours: 24 },
        previous: { status: "complete", coveredHours: 24, requestedHours: 24 },
      },
    },
    methodology: {
      formulas: {},
      uniqueCounting: "approximate",
      newVisitorDefinition: "new",
      returningVisitorDefinition: "returning",
      anonymousIdentity: "browser based.",
      membership: "App-tracked membership.",
      retentionDays: 30,
      dedupeWindowHours: 48,
      approximationLimits: "approximate bitmaps",
      sessionDefinition: "hourly",
      ctrCoverageDefinition: "repaired",
    },
  };
  const useWideViewportWithoutReducedMotion = () => {
    window.matchMedia = vi.fn(
      (query: string) =>
        ({
          matches: query === "(min-width: 640px)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
  };

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    hoisted.recordStatisticsEvent.mockReturnValue(
      "11111111-1111-4111-8111-111111111111",
    );
    hoisted.state = hoisted.createState() as SubGoalState;
    hoisted.prohibited = false;
    hoisted.notificationSettingsEntryEnabled = true;
    hoisted.subscribe.mockResolvedValue({ state: hoisted.state, error: null });
    hoisted.requestSubscribeJson.mockResolvedValue({
      type: "notification-settings",
      authenticated: true,
      enabled: true,
    });
    Reflect.deleteProperty(window, "matchMedia");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, "matchMedia");
  });

  it.each(["regular", "short"] as const)(
    "shows native authentication controls for logged-out %s goals",
    async (postHeight) => {
      hoisted.state = {
        ...hoisted.createState(),
        postHeight,
        user: null,
      } as SubGoalState;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<App />));

      expect(container.textContent).toContain("Sign Up");
      expect(container.textContent).toContain("Log In");
      expect(container.textContent).not.toContain("Join r/ExampleSub");

      await act(async () => {
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent === "Log In")
          ?.click();
      });
      expect(hoisted.showLoginPrompt).toHaveBeenCalledTimes(1);
      expect(hoisted.subscribe).not.toHaveBeenCalled();
      expect(hoisted.showToast).not.toHaveBeenCalledWith(
        "Please log in to join.",
      );

      await act(async () => root.unmount());
      container.remove();
    },
  );

  it("opens the subreddit from the title and ignores progress clicks when logged out", async () => {
    hoisted.state = { ...hoisted.createState(), user: null } as SubGoalState;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "r/ExampleSub")
        ?.click();
    });
    await act(async () => {
      container.querySelector<HTMLElement>('[role="progressbar"]')?.click();
    });

    expect(hoisted.navigateTo.mock.calls).toEqual([
      ["https://www.reddit.com/r/ExampleSub/"],
    ]);
    expect(hoisted.showLoginPrompt).not.toHaveBeenCalled();
    expect(hoisted.recordStatisticsEvent).not.toHaveBeenCalled();
    expect(hoisted.subscribe).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps the report module out of ineligible and unopened goals", async () => {
    const load = vi.spyOn(statisticsView, "loadStatisticsView");
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<App />));
      expect(container.querySelector('[aria-label="Statistics"]')).toBeNull();
      hoisted.state = {
        ...hoisted.createState(),
        canViewStatistics: true,
      } as SubGoalState;
      await act(async () => root.render(<App />));
      expect(
        container.querySelector('[aria-label="Statistics"]'),
      ).not.toBeNull();
      expect(load).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      load.mockRestore();
    }
  });

  it("shows the private statistics page only when eligible and returns to main", async () => {
    hoisted.state = {
      ...hoisted.createState(),
      canViewStatistics: true,
    } as SubGoalState;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(statisticsReport), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Statistics"]')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => vi.dynamicImportSettled());
    expect(
      container.querySelector('[data-statistics-page="true"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Unique visitors");
    expect(container.textContent).toContain("Returning visitors");
    expect(container.textContent).not.toContain("New visitors");
    expect(container.textContent).toContain("CTR invariant coverage:");
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Statistics JSON"]',
      )?.value,
    ).toContain('"new"');
    const exportControls = container.querySelector(
      '[data-statistics-export-controls="true"]',
    );
    expect(exportControls?.querySelector("button")?.textContent).toBe(
      "Copy statistics",
    );
    expect(container.textContent).not.toContain("Export CSV");

    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent?.includes("Return"))
        ?.click();
    });
    expect(container.querySelector('[data-statistics-page="true"]')).toBeNull();
    expect(container.textContent).toContain("Show my username when I join");

    await act(async () => root.unmount());
    container.remove();
  });

  it("opens notification settings and returns without triggering confetti", async () => {
    vi.stubGlobal(
      "fetch",
      // Settings load twice, and a response body can only be read once.
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: "notification-settings",
              authenticated: true,
              enabled: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Notifications"]')
        ?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Notification Settings");
    expect(container.querySelector(".confetti-piece")).toBeNull();

    const returnButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Return"),
    );
    await act(async () => returnButton?.click());
    expect(container.textContent).toContain("Show my username when I join");
    expect(container.querySelector(".confetti-piece")).toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Notifications"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Return to previous page"]',
        )
        ?.click();
    });
    expect(container.textContent).toContain("Show my username when I join");
    expect(container.querySelector(".confetti-piece")).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps short notification controls guarded from confetti and navigation", async () => {
    hoisted.state = {
      ...hoisted.createState(),
      postHeight: "short",
    } as SubGoalState;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_input, init?: RequestInit) =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              type: "notification-settings",
              authenticated: true,
              enabled: init?.method === "POST",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        ),
      ),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Notifications"]')
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-notification-layout="short"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[role="switch"]')
        ?.click();
      await Promise.resolve();
    });
    expect(container.querySelector(".confetti-piece")).toBeNull();
    expect(hoisted.navigateTo).not.toHaveBeenCalled();

    const returnButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Return"),
    );
    await act(async () => returnButton?.click());
    expect(container.textContent).toContain("Show my username when I join");
    expect(container.querySelector(".confetti-piece")).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  it("opts in explicitly, confirms briefly, then returns to the goal", async () => {
    vi.useFakeTimers();
    const subscribedState = {
      ...hoisted.createState(),
      subscribed: true,
      subreddit: { ...hoisted.createState().subreddit, subscribers: 124 },
    } as SubGoalState;
    hoisted.subscribe.mockResolvedValue({
      state: subscribedState,
      error: null,
    });
    hoisted.requestSubscribeJson.mockResolvedValue({
      data: {
        type: "notification-settings",
        authenticated: true,
        enabled: true,
      },
      error: null,
      status: 200,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    await act(async () => {
      subscribeButton?.click();
      await Promise.resolve();
    });

    const notificationButton = container.querySelector<HTMLButtonElement>(
      '[data-goal-notification-action="true"] button',
    );
    expect(notificationButton?.textContent).toContain("Get Notified at 1000");
    expect(hoisted.requestSubscribeJson).not.toHaveBeenCalled();
    await act(async () => {
      notificationButton?.click();
      notificationButton?.click();
      await Promise.resolve();
    });

    expect(hoisted.requestSubscribeJson).toHaveBeenCalledOnce();
    expect(
      JSON.parse(String(hoisted.requestSubscribeJson.mock.calls[0]?.[1]?.body)),
    ).toEqual({ enabled: true });
    expect(
      container.querySelector('[data-notification-confirmation="true"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Thanks for Joining!");
    expect(container.textContent).toContain("Notifications Enabled!");
    expect(container.textContent).toContain(
      "You’ll be notified when the goal is met.",
    );
    expect(hoisted.showToast).not.toHaveBeenCalledWith({
      text: "Notifications enabled.",
      appearance: "success",
    });

    await act(async () => vi.advanceTimersByTime(1749));
    expect(
      container.querySelector('[data-notification-confirmation="true"]'),
    ).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(
      container.querySelector('[data-notification-confirmation="true"]'),
    ).toBeNull();
    expect(container.textContent).toContain("Show my username when I join");

    await act(async () => root.unmount());
    container.remove();
  });

  it("cleans up the notification confirmation timer when unmounted", async () => {
    vi.useFakeTimers();
    hoisted.subscribe.mockResolvedValue({
      state: { ...hoisted.createState(), subscribed: true },
      error: null,
    });
    hoisted.requestSubscribeJson.mockResolvedValue({
      data: {
        type: "notification-settings",
        authenticated: true,
        enabled: true,
      },
      error: null,
      status: 200,
    });
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    await act(async () => subscribeButton?.click());
    setTimeoutSpy.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-goal-notification-action="true"] button',
        )
        ?.click();
      await Promise.resolve();
    });
    const confirmationTimerIndex = setTimeoutSpy.mock.calls.findLastIndex(
      ([, delay]) => delay === tinySubscriptionConfirmationPhaseDurationMs,
    );
    const confirmationTimerId =
      setTimeoutSpy.mock.results[confirmationTimerIndex]?.value;
    clearTimeoutSpy.mockClear();

    await act(async () => root.unmount());
    container.remove();

    expect(confirmationTimerId).toBeDefined();
    expect(
      clearTimeoutSpy.mock.calls.some(
        ([timerId]) => timerId === confirmationTimerId,
      ),
    ).toBe(true);
  });

  it.each([true, false])(
    "shows the automatic pair only after confirmed Join and return from Thanks (confirmed=%s)",
    async (confirmed) => {
      const configured = {
        type: "top-post-day" as const,
        buttonText: "Featured pick",
        colorTheme: "blue" as const,
      };
      hoisted.state = {
        ...hoisted.createState(),
        afterSubscribeAction: configured,
      } as SubGoalState;
      hoisted.subscribe.mockImplementation(async () => {
        hoisted.state = {
          ...hoisted.state,
          subscribed: confirmed,
        } as SubGoalState;
        return { state: hoisted.state, error: null };
      });
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<App />));
      expect(container.textContent).not.toContain("View the Most Recent Post");
      const join = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Join r/ExampleSub",
      );
      await act(async () => join?.click());
      expect(container.textContent).not.toContain("View the Most Recent Post");
      const back = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Return to Previous Page"]',
      );
      expect(back).not.toBeNull();
      await act(async () => back?.click());
      const labels = Array.from(
        container.querySelectorAll(
          '[data-subgoal-action-area="two-actions"] button',
        ),
      ).map((button) => button.textContent);
      expect(labels).toEqual(
        confirmed
          ? ["Featured pick", "View the Most Recent Post"]
          : ["Featured pick", "Join r/ExampleSub"],
      );
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes("after-subscribe-target"),
        ),
      ).toBe(false);
      await act(async () => root.unmount());
      container.remove();
    },
  );

  it("returns from Thanks without changing notification settings", async () => {
    hoisted.subscribe.mockResolvedValue({
      state: { ...hoisted.createState(), subscribed: true },
      error: null,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    await act(async () => subscribeButton?.click());
    const returnButton = Array.from(container.querySelectorAll("button")).find(
      (button) =>
        button.textContent === "Return" &&
        button.getAttribute("aria-label") === "Return to Previous Page",
    );
    await act(async () => returnButton?.click());

    expect(hoisted.requestSubscribeJson).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Show my username when I join");

    await act(async () => root.unmount());
    container.remove();
  });

  it("restores the default Thanks CTA when notification UI is disabled", async () => {
    hoisted.notificationSettingsEntryEnabled = false;
    const subscribedState = {
      ...hoisted.createState(),
      subscribed: true,
      afterSubscribeAction: {
        type: "link",
        buttonText: "Join the Discord",
        url: "https://discord.com/invite/example",
        colorTheme: "pink",
      },
    } as SubGoalState;
    hoisted.subscribe.mockImplementation(async () => {
      hoisted.state = subscribedState;
      return { state: subscribedState, error: null };
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    expect(
      container.querySelector('button[aria-label="Notifications"]'),
    ).toBeNull();
    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    await act(async () => subscribeButton?.click());

    expect(container.textContent).toContain("Join the Discord");
    expect(container.textContent).toContain("Return");
    expect(
      container.querySelector('[data-goal-notification-action="true"]'),
    ).toBeNull();
    expect(hoisted.requestSubscribeJson).not.toHaveBeenCalled();
    expect(
      container
        .querySelector('[data-app-interaction-shell="true"]')
        ?.getAttribute("data-sg-theme"),
    ).toBe("pink");

    await act(async () => root.unmount());
    container.remove();
  });

  it("shows the moderator install promotion after a new subscription and opens the app page", async () => {
    const subscribedState = {
      ...hoisted.createState(),
      subscribed: true,
      moderatorInstallPromoEligible: true,
      afterSubscribeAction: {
        type: "link",
        buttonText: "Join the Discord",
        url: "https://discord.com/invite/example",
        colorTheme: "pink",
      },
    } as SubGoalState;
    hoisted.subscribe.mockImplementation(async () => {
      hoisted.state = subscribedState;
      return { state: subscribedState, error: null };
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    await act(async () => subscribeButton?.click());

    expect(container.textContent).toContain("Hi u/alice,");
    expect(container.textContent).toContain("Install SubGoal Now");
    expect(container.textContent).toContain("Install Subscriber Goal Now");
    expect(container.textContent).toContain(
      "Add Subscriber Goal to your own subreddits now!",
    );
    expect(container.textContent).not.toContain("Join the Discord");
    expect(
      container.querySelector('[data-goal-notification-action="true"]'),
    ).toBeNull();

    const installButtons = container.querySelectorAll<HTMLButtonElement>(
      '[data-moderator-install-promo-action="true"] button',
    );
    expect(installButtons).toHaveLength(1);
    const installButton = installButtons.item(0);
    expect(installButton?.getAttribute("data-sg-theme")).toBe("green");
    expect(
      container
        .querySelector('[data-app-interaction-shell="true"]')
        ?.getAttribute("data-sg-theme"),
    ).toBe("red");
    await act(async () => installButton?.click());
    expect(hoisted.navigateTo).toHaveBeenCalledWith(
      "https://developers.reddit.com/apps/subscriber-goal",
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("does not show the promotion merely because an existing subscriber is a moderator", async () => {
    hoisted.state = {
      ...hoisted.createState(),
      subscribed: true,
      moderatorInstallPromoEligible: true,
    } as SubGoalState;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));

    expect(container.textContent).not.toContain("Install Subscriber Goal Now");
    expect(container.textContent).not.toContain(
      "Add Subscriber Goal to your own subreddits now!",
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps the Thanks-page prompt available when opt-in fails", async () => {
    hoisted.subscribe.mockResolvedValue({
      state: { ...hoisted.createState(), subscribed: true },
      error: null,
    });
    hoisted.requestSubscribeJson.mockResolvedValue({
      data: null,
      error: "Notification settings could not be updated.",
      status: 503,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<App />));

    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    await act(async () => {
      subscribeButton?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-goal-notification-action="true"] button',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-goal-notification-action="true"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-goal-notification-action="true"] button')
        ?.getAttribute("aria-invalid"),
    ).toBe("true");
    expect(hoisted.showToast).toHaveBeenCalledWith(
      "Notification settings could not be updated.",
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("renders the prohibited message instead of post content", () => {
    hoisted.state = null as unknown as SubGoalState;
    hoisted.prohibited = true;

    const html = renderToStaticMarkup(<App />);

    expect(html).toContain("This content is prohibited");
    expect(html).not.toContain("Unable to load Subscriber Goal data.");
  });

  it("defaults username sharing to enabled on SFW subreddits", () => {
    const html = renderToStaticMarkup(<App />);

    expect(html).toContain("Show my username when I join");
    expect(html).toContain('checked=""');
    expect(html).toContain("sg-goal-frame");
    expect(html).toContain('data-sg-theme="red"');
  });

  it("uses the compact shell height for short posts", () => {
    hoisted.state.postHeight = "short";
    const html = renderToStaticMarkup(<App />);

    expect(html).toContain("h-[234px]");
    expect(html).toContain("sg-goal-frame");
    expect(html).toContain('alt="Subreddit icon"');
  });

  it("uses the tiny shell height for tiny posts", () => {
    hoisted.state = hoisted.createTinyState();
    const html = renderToStaticMarkup(<App />);

    expect(html).toContain("h-[100px]");
    expect(html).toContain("sg-goal-frame");
    expect(html).not.toContain('alt="Subreddit icon"');
  });

  it("shows light confetti for background pointer input", async () => {
    useWideViewportWithoutReducedMotion();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    const shell = container.querySelector<HTMLElement>(
      '[data-app-interaction-shell="true"]',
    );
    await act(async () => {
      shell?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });

    expect(
      container
        .querySelector('[data-celebration-effect="confetti"]')
        ?.getAttribute("data-confetti-piece-count"),
    ).toBe("28");
    expect(container.querySelectorAll(".confetti-piece")).toHaveLength(28);

    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps staggered light effects on independent timelines", async () => {
    vi.useFakeTimers();
    useWideViewportWithoutReducedMotion();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    const shell = container.querySelector(
      '[data-app-interaction-shell="true"]',
    );
    await act(async () => {
      shell?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      vi.advanceTimersByTime(1000);
      shell?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(
      container.querySelectorAll('[data-celebration-effect="confetti"]'),
    ).toHaveLength(2);
    expect(container.querySelectorAll(".confetti-piece")).toHaveLength(56);

    await act(async () => vi.advanceTimersByTime(600));
    expect(
      container.querySelectorAll('[data-celebration-effect="confetti"]'),
    ).toHaveLength(1);
    expect(container.querySelectorAll(".confetti-piece")).toHaveLength(28);

    await act(async () => vi.advanceTimersByTime(1000));
    expect(
      container.querySelector('[data-celebration-effect="confetti"]'),
    ).toBeNull();

    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("does not show light confetti for interactive controls", async () => {
    useWideViewportWithoutReducedMotion();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    const shell = container.querySelector<HTMLElement>(
      '[data-app-interaction-shell="true"]',
    );
    const disabledButton = document.createElement("button");
    disabledButton.disabled = true;
    const nestedButtonContent = document.createElement("span");
    disabledButton.append(nestedButtonContent);
    const link = document.createElement("a");
    link.href = "https://example.com/";
    link.addEventListener("click", (event) => event.preventDefault());
    const roleButton = document.createElement("div");
    roleButton.setAttribute("role", "button");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const markedControl = document.createElement("div");
    markedControl.dataset.celebrationInteractive = "true";
    const controls = [
      disabledButton,
      document.createElement("button"),
      link,
      document.createElement("input"),
      document.createElement("select"),
      document.createElement("textarea"),
      document.createElement("label"),
      roleButton,
      editable,
      markedControl,
    ];
    controls.forEach((control) => shell?.append(control));

    const subredditIcon = container.querySelector(
      'img[alt="Subreddit icon"][data-celebration-interactive="true"]',
    );

    for (const target of [...controls, nestedButtonContent]) {
      await act(async () => {
        target?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        target?.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            detail: 0,
          }),
        );
      });
      expect(
        container.querySelector('[data-celebration-effect="confetti"]'),
      ).toBeNull();
    }

    await act(async () => {
      subredditIcon?.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true }),
      );
    });
    expect(
      container.querySelector('[data-celebration-effect="confetti"]'),
    ).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  it("shows light confetti for a keyboard background click", async () => {
    useWideViewportWithoutReducedMotion();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    await act(async () => {
      container
        .querySelector('[data-app-interaction-shell="true"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    expect(container.querySelectorAll(".confetti-piece")).toHaveLength(28);

    await act(async () => root.unmount());
    container.remove();
  });

  it("uses a static accent flash when reduced motion is requested", async () => {
    window.matchMedia = vi.fn(
      (query: string) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    await act(async () => {
      const shell = container.querySelector(
        '[data-app-interaction-shell="true"]',
      );
      shell?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      shell?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });

    expect(
      container.querySelectorAll('[data-celebration-effect="flash"]'),
    ).toHaveLength(2);
    expect(container.querySelector(".confetti-piece")).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  it.each(["regular", "short"] as const)(
    "shows continuous ambient confetti on an already-completed %s goal",
    async (postHeight) => {
      useWideViewportWithoutReducedMotion();
      hoisted.state = {
        ...hoisted.createState(),
        postHeight,
        completedTime: Date.now(),
        subscribed: true,
        afterSubscribeAction: {
          type: "link",
          buttonText: "Join the Discord",
          url: "https://discord.com/invite/example",
          colorTheme: "blue",
        },
      } as SubGoalState;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      await act(async () => root.render(<App />));

      expect(container.textContent).toContain("reached 1000 subscribers");
      expect(
        container
          .querySelector('[data-celebration-effect="ambient-confetti"]')
          ?.getAttribute("data-confetti-piece-count"),
      ).toBe("30");
      expect(
        container.querySelectorAll(".ambient-confetti-piece"),
      ).toHaveLength(30);
      expect(
        container.querySelector('[data-celebration-effect="confetti"]'),
      ).toBeNull();
      expect(
        container
          .querySelector('[data-app-interaction-shell="true"]')
          ?.getAttribute("data-sg-theme"),
      ).toBe("red");

      await act(async () => root.unmount());
      container.remove();
    },
  );

  it("keeps active click feedback when continuous completion confetti starts", async () => {
    useWideViewportWithoutReducedMotion();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    await act(async () => {
      container
        .querySelector('[data-app-interaction-shell="true"]')
        ?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(
      container
        .querySelector('[data-celebration-effect="confetti"]')
        ?.getAttribute("data-confetti-piece-count"),
    ).toBe("28");

    hoisted.state = {
      ...hoisted.createState(),
      completedTime: Date.now(),
    } as SubGoalState;
    await act(async () => root.render(<App />));
    expect(
      Array.from(
        container.querySelectorAll('[data-celebration-effect="confetti"]'),
      ).map((effect) => effect.getAttribute("data-confetti-piece-count")),
    ).toEqual(["28"]);
    expect(container.querySelectorAll(".confetti-piece")).toHaveLength(28);
    expect(container.querySelectorAll(".ambient-confetti-piece")).toHaveLength(
      30,
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("does not duplicate ambient confetti during completed-state refreshes", async () => {
    useWideViewportWithoutReducedMotion();
    const completedTime = Date.now();
    hoisted.state = {
      ...hoisted.createState(),
      completedTime,
    } as SubGoalState;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    hoisted.state = { ...hoisted.state };
    await act(async () => root.render(<App />));

    expect(
      container.querySelectorAll(
        '[data-celebration-effect="ambient-confetti"]',
      ),
    ).toHaveLength(1);
    expect(container.querySelectorAll(".ambient-confetti-piece")).toHaveLength(
      30,
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps the Subscribe burst when a subscription completes the goal", async () => {
    useWideViewportWithoutReducedMotion();
    const completedState = {
      ...hoisted.createState(),
      completedTime: Date.now(),
      subscribed: true,
      subreddit: {
        ...hoisted.createState().subreddit,
        subscribers: 1000,
      },
    } as SubGoalState;
    hoisted.subscribe.mockResolvedValue({
      state: completedState,
      error: null,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));
    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    await act(async () => {
      subscribeButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });

    expect(
      container
        .querySelector('[data-celebration-effect="confetti"]')
        ?.getAttribute("data-confetti-piece-count"),
    ).toBe("70");
    expect(container.querySelectorAll(".ambient-confetti-piece")).toHaveLength(
      30,
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("does not show ambient completion confetti for reduced motion", async () => {
    window.matchMedia = vi.fn(
      (query: string) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    hoisted.state = {
      ...hoisted.createState(),
      completedTime: Date.now(),
    } as SubGoalState;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<App />));

    expect(
      container.querySelector('[data-celebration-effect="ambient-confetti"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-celebration-effect="flash"]'),
    ).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  it("subscribes without a username payload and renders only the tiny confirmation", async () => {
    useWideViewportWithoutReducedMotion();
    hoisted.state = hoisted.createTinyState();
    hoisted.subscribe.mockResolvedValue({
      state: hoisted.createTinyState(true),
      error: null,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<App />);
    });

    expect(container.textContent).toContain("r/SubGoal");

    const subscribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent === "Join r/ExampleSub");
    expect(subscribeButton).toBeDefined();

    await act(async () => {
      subscribeButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });

    expect(hoisted.subscribe).toHaveBeenCalledWith({
      attemptId: "11111111-1111-4111-8111-111111111111",
    });
    expect(container.textContent).toContain("Joined r/ExampleSub");
    expect(container.textContent).toContain("r/SubGoal");
    expect(
      container.querySelector('button[aria-label*="r/SubGoal"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain("Return to Previous Page");
    expect(container.textContent).not.toContain("subscribers in the community");
    expect(hoisted.showNotice).not.toHaveBeenCalled();
    expect(
      container
        .querySelector('[data-celebration-effect="confetti"]')
        ?.getAttribute("data-confetti-piece-count"),
    ).toBe("70");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("navigates to the persisted HTTPS CTA after subscription", async () => {
    hoisted.state = {
      ...hoisted.createState(),
      subscribed: true,
      afterSubscribeAction: {
        type: "link",
        buttonText: "Join the Discord",
        url: "https://discord.com/invite/example",
        colorTheme: "pink",
      },
    } as SubGoalState;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<App />);
    });
    const cta = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Join the Discord",
    );
    expect(cta?.getAttribute("data-sg-theme")).toBe("pink");
    expect(
      container
        .querySelector('[data-app-interaction-shell="true"]')
        ?.getAttribute("data-sg-theme"),
    ).toBe("pink");

    await act(async () => {
      cta?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    expect(hoisted.navigateTo).toHaveBeenCalledWith(
      "https://discord.com/invite/example",
    );

    await act(async () => root.unmount());
    container.remove();
  });
});
