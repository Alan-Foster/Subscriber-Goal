// @vitest-environment jsdom
import { act, StrictMode, useState } from "react";
import type { connectRealtime, disconnectRealtime } from "@devvit/web/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prohibitedContentMessage } from "../../shared/contentPolicy";
import type {
  SubscriberGoalState,
  SubscribeOnlyState,
  SubGoalState,
} from "../../shared/types/api";
import { useSubGoalRealtime } from "./subGoal/useSubGoalRealtime";
import { useSubGoalLoading } from "./subGoal/useSubGoalLoading";

const hoisted = vi.hoisted(() => ({
  connectRealtime:
    vi.fn<(...args: Parameters<typeof connectRealtime>) => void>(),
  disconnectRealtime: vi.fn<typeof disconnectRealtime>(),
  requestJsonWithRetry: vi.fn(),
  journeyHeaders: vi.fn(() => ({})),
}));

vi.mock("@devvit/web/client", () => ({
  connectRealtime: hoisted.connectRealtime,
  disconnectRealtime: hoisted.disconnectRealtime,
}));

vi.mock("../utils/fetchWithRetry", () => ({
  requestJsonWithRetry: hoisted.requestJsonWithRetry,
}));

vi.mock("../analytics/goalJourneyAnalytics", () => ({
  goalJourneyAnalytics: {
    journeyHeaders: hoisted.journeyHeaders,
  },
}));

import {
  reconcileSubscriptionStatus,
  isSubGoalState,
  requestSubscribeJson,
  useSubGoal,
} from "./useSubGoal";
import { installClientDiagnosticReporter } from "../utils/clientDiagnosticReporter";

const tinyState: SubscribeOnlyState = {
  colorTheme: "red",
  postHeight: "tiny",
  promoSubreddit: "SubGoal",
  language: "en",
  afterSubscribeAction: { type: "disabled" },
  subscribed: false,
  authenticated: true,
  subreddit: {
    name: "ExampleSub",
    subscribers: 123,
    growth: { count: 4, period: "today" },
  },
};

const regularState: SubscriberGoalState = {
  colorTheme: "red",
  postHeight: "regular",
  language: "en",
  afterSubscribeAction: { type: "disabled" },
  goal: 200,
  recentSubscriber: null,
  completedTime: null,
  headerText: null,
  subscribed: false,
  moderatorInstallPromoEligible: false,
  canViewStatistics: false,
  user: { id: "t2_user", username: "ExampleUser" },
  appSettings: { promoSubreddit: "SubGoal" },
  subreddit: {
    id: "t5_example",
    name: "ExampleSub",
    icon: "",
    subscribers: 100,
    isNsfw: false,
  },
};

const attemptId = "123e4567-e89b-42d3-a456-426614174000";

const Harness = () => {
  const { prohibited, state } = useSubGoal();
  return (
    <div>{prohibited ? "prohibited" : (state?.postHeight ?? "loading")}</div>
  );
};

const NoticeHarness = () => {
  const { notice, state } = useSubGoal();
  return (
    <div>
      <span data-state>{state?.postHeight ?? "loading"}</span>
      <span data-notice>{notice ?? "welcome"}</span>
    </div>
  );
};

const LoadingHarness = () => {
  const [state, setState] = useState<SubGoalState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { loading } = useSubGoalLoading({
    state,
    setState,
    setError,
    prohibited: false,
    loadError: "Could not load goal",
  });
  return (
    <output>
      {loading ? "loading" : (error ?? state?.postHeight ?? "empty")}
    </output>
  );
};

const ignoreAnnouncement = () => {};

const RealtimeHarness = ({
  postHeight = "regular",
}: {
  postHeight?: "regular" | "short";
}) => {
  const [, setState] = useState<SubGoalState | null>(regularState);
  useSubGoalRealtime(postHeight, ignoreAnnouncement, setState);
  return <span>{postHeight}</span>;
};

const SubscribeHarness = () => {
  const { state, subscribe, submitting } = useSubGoal();
  const [result, setResult] = useState("idle");
  return (
    <button
      disabled={submitting}
      onClick={() => {
        void subscribe().then((value) => {
          setResult(value.error ?? (value.state ? "success" : "missing"));
        });
      }}
    >
      {state && "subscribed" in state && state.subscribed
        ? `subscribed:${result}`
        : `unsubscribed:${result}`}
    </button>
  );
};

const RealtimeSubscribeHarness = () => {
  const { state, subscribe, notice } = useSubGoal();
  return (
    <>
      <button onClick={() => void subscribe({ attemptId })}>Subscribe</button>
      <output>
        {state && "subscribed" in state && state.subscribed
          ? "joined"
          : "viewer"}
        {":"}
        {state?.subreddit.subscribers}
        {":"}
        {notice ?? "welcome"}
      </output>
    </>
  );
};

describe("useSubGoal tiny behavior", () => {
  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    hoisted.requestJsonWithRetry.mockResolvedValue({
      data: { type: "init", postId: "t3_tiny", state: tinyState },
      error: null,
      aborted: false,
    });
  });

  afterEach(() => vi.useRealTimers());

  it("13A ends loading after an unexpected init rejection and recovers", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry.mockRejectedValueOnce(
      new Error("unexpected init"),
    );
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LoadingHarness />));
      expect(container.textContent).toBe("Could not load goal");
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(container.textContent).toBe("tiny");
    } finally {
      await act(async () => root.unmount());
    }
  });
  it("retries failed initialization on a timer and clears the error after recovery", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry
      .mockResolvedValueOnce({
        data: null,
        error: "Initial request failed",
        aborted: false,
      })
      .mockResolvedValueOnce({ data: null, error: null, aborted: false });
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LoadingHarness />));
      expect(container.textContent).toBe("Initial request failed");
      await act(async () => vi.advanceTimersByTimeAsync(4_999));
      expect(hoisted.requestJsonWithRetry).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container.textContent).toBe("Could not load goal");
      expect(hoisted.requestJsonWithRetry).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(container.textContent).toBe("tiny");
      expect(hoisted.requestJsonWithRetry).toHaveBeenCalledTimes(3);
      expect(hoisted.requestJsonWithRetry.mock.calls[2]?.[2]).toMatchObject({
        maxDurationMs: 10_000,
      });
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(hoisted.requestJsonWithRetry).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("clears the scheduled initialization recovery on unmount", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry.mockResolvedValueOnce({
      data: null,
      error: "Initial request failed",
      aborted: false,
    });
    const installTimer = vi.spyOn(window, "setTimeout");
    const clearTimer = vi.spyOn(window, "clearTimeout");
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(<LoadingHarness />));
      const timerCall = installTimer.mock.calls.findIndex(
        ([, delay]) => delay === 5_000,
      );
      const timer = installTimer.mock.results[timerCall]?.value;
      expect(timer).toBeDefined();
      await act(async () => root.render(null));
      expect(clearTimer.mock.calls.some(([id]) => id === timer)).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(hoisted.requestJsonWithRetry).toHaveBeenCalledOnce();
    } finally {
      installTimer.mockRestore();
      clearTimer.mockRestore();
      await act(async () => root.unmount());
    }
  });

  it("stops retrying initialization after the recovery window expires", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry.mockResolvedValue({
      data: null,
      error: "Unavailable",
      aborted: false,
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<LoadingHarness />));
      await act(async () => vi.advanceTimersByTimeAsync(35_000));
      expect(container.textContent).toBe("Unavailable");
      expect(hoisted.requestJsonWithRetry).toHaveBeenCalledTimes(7);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("starts the five-second welcome window only after regular state renders", async () => {
    vi.useFakeTimers();
    let resolveInit:
      | ((value: {
          data: { type: "init"; postId: string; state: SubscriberGoalState };
          error: null;
          aborted: false;
        }) => void)
      | undefined;
    hoisted.requestJsonWithRetry.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInit = resolve;
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<NoticeHarness />));

    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(container.querySelector("[data-state]")?.textContent).toBe(
      "loading",
    );
    await act(async () => {
      resolveInit?.({
        data: {
          type: "init",
          postId: "t3_regular",
          state: { ...regularState, recentSubscriber: "alice" },
        },
        error: null,
        aborted: false,
      });
      await Promise.resolve();
    });

    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "welcome",
    );
    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "welcome",
    );
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "u/alice just joined!",
    );
    await act(async () => vi.advanceTimersByTimeAsync(2800));
    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "welcome",
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps the latest initial update and announces later realtime events immediately", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry.mockResolvedValueOnce({
      data: {
        type: "init",
        postId: "t3_regular",
        state: { ...regularState, recentSubscriber: "alice" },
      },
      error: null,
      aborted: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<NoticeHarness />);
      await Promise.resolve();
    });
    const onMessage = hoisted.connectRealtime.mock.calls[0]?.[0]?.onMessage as
      ((data: unknown) => void) | undefined;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      onMessage?.({
        type: "sub",
        newSubscriberCount: 101,
        subscriberCountReadAtMs: 1_000,
        recentSubscriber: "bob",
      });
      await vi.advanceTimersByTimeAsync(1000);
      onMessage?.({
        type: "sub",
        newSubscriberCount: 102,
        subscriberCountReadAtMs: 2_000,
        recentSubscriber: "carol",
      });
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "u/carol just joined!",
    );

    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => {
      onMessage?.({
        type: "sub",
        newSubscriberCount: 103,
        subscriberCountReadAtMs: 3_000,
        recentSubscriber: "dave",
      });
    });
    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "u/dave just joined!",
    );
    await act(async () => vi.advanceTimersByTimeAsync(2799));
    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "u/dave just joined!",
    );
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await act(async () => {
      onMessage?.({
        type: "sub",
        newSubscriberCount: 103,
        subscriberCountReadAtMs: 4_000,
        recentSubscriber: "dave",
      });
    });
    expect(container.querySelector("[data-notice]")?.textContent).toBe(
      "welcome",
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("cleans up initial and polling timers when a regular goal unmounts", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry.mockResolvedValueOnce({
      data: {
        type: "init",
        postId: "t3_regular",
        state: { ...regularState, recentSubscriber: "alice" },
      },
      error: null,
      aborted: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<NoticeHarness />);
      await Promise.resolve();
    });

    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await act(async () => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    container.remove();
  });

  it("keeps one request and connection through a subscribe, realtime notice, and unmount", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry.mockResolvedValueOnce({
      data: { type: "init", postId: "t3_goal", state: regularState },
      error: null,
      aborted: false,
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: "subscribe",
          postId: "t3_goal",
          state: { ...regularState, subscribed: true },
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    const root = createRoot(container);
    document.body.append(container);

    try {
      await act(async () => root.render(<RealtimeSubscribeHarness />));
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      await act(async () => container.querySelector("button")?.click());
      expect(container.querySelector("output")?.textContent).toBe(
        "joined:100:welcome",
      );
      const onMessage = hoisted.connectRealtime.mock.calls[0]?.[0]
        ?.onMessage as ((data: unknown) => void) | undefined;
      const message = {
        type: "sub",
        newSubscriberCount: 101,
        subscriberCountReadAtMs: 5_000,
        recentSubscriber: "bob",
      };
      await act(async () => onMessage?.(message));
      expect(container.querySelector("output")?.textContent).toBe(
        "joined:101:u/bob just joined!",
      );
      await act(async () => vi.advanceTimersByTimeAsync(1_400));
      await act(async () => onMessage?.(message));
      await act(async () => vi.advanceTimersByTimeAsync(1_400));
      expect(container.querySelector("output")?.textContent).toBe(
        "joined:101:welcome",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(hoisted.requestJsonWithRetry).toHaveBeenCalledExactlyOnceWith(
      "/api/init",
      expect.any(Object),
      expect.any(Object),
    );
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "/api/subscribe",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ attemptId }),
      }),
    );
    expect(hoisted.connectRealtime).toHaveBeenCalledOnce();
    expect(hoisted.disconnectRealtime).toHaveBeenCalledExactlyOnceWith(
      "subscriber_updates",
    );
  });

  it("orders realtime counts by when they were read and ignores invalid payloads (#436)", async () => {
    vi.useFakeTimers();
    hoisted.requestJsonWithRetry.mockResolvedValueOnce({
      data: {
        type: "init",
        postId: "t3_goal",
        state: {
          ...regularState,
          subreddit: {
            ...regularState.subreddit,
            subscriberCountReadAtMs: 1_000,
          },
        },
      },
      error: null,
      aborted: false,
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    document.body.append(container);
    const shown = () =>
      container.querySelector("output")?.textContent?.split(":")[1];

    try {
      await act(async () => root.render(<RealtimeSubscribeHarness />));
      const onMessage = hoisted.connectRealtime.mock.calls[0]?.[0]
        ?.onMessage as ((data: unknown) => void) | undefined;
      const receiveCount = (count: number, subscriberCountReadAtMs: number) =>
        act(async () =>
          onMessage?.({
            type: "sub",
            newSubscriberCount: count,
            subscriberCountReadAtMs,
          }),
        );
      expect(shown()).toBe("100");

      for (const invalid of [
        null,
        {},
        "sub",
        {
          type: "sub",
          newSubscriberCount: "105",
          subscriberCountReadAtMs: 2_000,
        },
        {
          type: "other",
          newSubscriberCount: 105,
          subscriberCountReadAtMs: 2_000,
        },
        {
          type: "sub",
          newSubscriberCount: 105,
          subscriberCountReadAtMs: "2000",
        },
        { type: "sub", newSubscriberCount: 105 },
        {
          type: "sub",
          newSubscriberCount: Number.NaN,
          subscriberCountReadAtMs: 2_000,
        },
      ]) {
        await act(async () => onMessage?.(invalid));
      }
      expect(shown()).toBe("100");
      await receiveCount(108, 999);
      expect(shown()).toBe("100");

      await receiveCount(103, 2_000);
      expect(shown()).toBe("103");
      await receiveCount(101, 1_500);
      expect(shown()).toBe("103");
      // A fresh reading can be lower after members leave.
      await receiveCount(101, 3_000);
      expect(shown()).toBe("101");
      await receiveCount(109, 2_500);
      expect(shown()).toBe("101");
      await receiveCount(109, 3_000);
      expect(shown()).toBe("101");
      await receiveCount(104, 4_000);
      expect(shown()).toBe("104");

      // A poll can finish after the event even though it read the count first.
      hoisted.requestJsonWithRetry.mockResolvedValueOnce({
        data: {
          type: "refresh",
          postId: "t3_goal",
          state: {
            ...regularState,
            subscribed: true,
            subreddit: {
              ...regularState.subreddit,
              subscribers: 95,
              subscriberCountReadAtMs: 3_999,
            },
          },
        },
        error: null,
        aborted: false,
      });
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(shown()).toBe("104");
      expect(container.querySelector("output")?.textContent).toMatch(
        /^joined:/,
      );

      // A stored fallback count has no read time and can't replace a read one.
      hoisted.requestJsonWithRetry.mockResolvedValueOnce({
        data: {
          type: "refresh",
          postId: "t3_goal",
          state: {
            ...regularState,
            subscribed: false,
            subreddit: { ...regularState.subreddit, subscribers: 74 },
          },
        },
        error: null,
        aborted: false,
      });
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(container.querySelector("output")?.textContent).toMatch(
        /^viewer:104:/,
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("polls Tiny aggregate state every minute without connecting realtime", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(container.textContent).toBe("tiny");
    expect(hoisted.connectRealtime).not.toHaveBeenCalled();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60000);

    hoisted.requestJsonWithRetry.mockResolvedValueOnce({
      data: {
        type: "refresh",
        postId: "t3_tiny",
        state: {
          ...tinyState,
          subreddit: {
            ...tinyState.subreddit,
            subscribers: 130,
            growth: { count: 11, period: "today" },
          },
        },
      },
      error: null,
      aborted: false,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(hoisted.requestJsonWithRetry).toHaveBeenLastCalledWith(
      "/api/refresh",
      undefined,
      { maxDurationMs: 0, validate: expect.any(Function) },
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it("backs off failed refresh cycles and resets after success", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    hoisted.requestJsonWithRetry
      .mockResolvedValueOnce({
        data: null,
        error: "temporarily unavailable",
        aborted: false,
      })
      .mockResolvedValueOnce({
        data: null,
        error: "still unavailable",
        aborted: false,
      })
      .mockResolvedValueOnce({
        data: { type: "refresh", postId: "t3_tiny", state: tinyState },
        error: null,
        aborted: false,
      });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(setTimeoutSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      120000,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120000);
    });
    expect(setTimeoutSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      240000,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(240000);
    });
    expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 60000);

    expect(hoisted.requestJsonWithRetry).toHaveBeenCalledTimes(4);
    await act(async () => root.unmount());
    container.remove();
  });

  it("disconnects the realtime channel on unmount", async () => {
    hoisted.requestJsonWithRetry.mockResolvedValue({
      data: { type: "init", postId: "t3_regular", state: regularState },
      error: null,
      aborted: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<Harness />));
    expect(hoisted.connectRealtime).toHaveBeenCalledOnce();
    expect(hoisted.disconnectRealtime).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    expect(hoisted.disconnectRealtime).toHaveBeenCalledExactlyOnceWith(
      "subscriber_updates",
    );
    container.remove();
  });

  it("keeps one active realtime connection after a StrictMode remount", async () => {
    let active: (() => void) | null = null;
    const closeChannel = () => {
      active = null;
    };
    const disconnectFirst = vi.fn(closeChannel);
    const disconnectSecond = vi.fn(closeChannel);
    const openChannel = vi
      .fn<() => () => void>()
      .mockReturnValueOnce(disconnectFirst)
      .mockReturnValueOnce(disconnectSecond);
    // The installed SDK reuses the current connection until its channel is disconnected.
    hoisted.connectRealtime.mockImplementation(() => {
      active ??= openChannel();
    });
    hoisted.disconnectRealtime.mockImplementation(() => active?.());

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <StrictMode>
            <RealtimeHarness />
          </StrictMode>,
        ),
      );
      expect(hoisted.connectRealtime).toHaveBeenCalledTimes(2);
      expect(openChannel).toHaveBeenCalledTimes(2);
      expect(disconnectFirst).toHaveBeenCalledOnce();
      expect(disconnectSecond).not.toHaveBeenCalled();
      expect(active).toBe(disconnectSecond);
    } finally {
      await act(async () => root.unmount());
    }
    expect(disconnectFirst).toHaveBeenCalledOnce();
    expect(disconnectSecond).toHaveBeenCalledOnce();
    expect(active).toBeNull();
  });

  it("logs synchronous realtime connection errors and can connect on the next effect run", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    hoisted.connectRealtime.mockImplementationOnce(() => {
      throw new Error("invalid channel");
    });
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(<RealtimeHarness />));
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('"event":"realtime_connection_failed"'),
      );
      await act(async () =>
        root.render(<RealtimeHarness postHeight="short" />),
      );
      expect(hoisted.connectRealtime).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      errorSpy.mockRestore();
    }
    expect(hoisted.disconnectRealtime).toHaveBeenCalledExactlyOnceWith(
      "subscriber_updates",
    );
  });

  it("reports a realtime connection failure to the server once (R-W2-01)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn((_body: string) => Promise.resolve());
    const uninstall = installClientDiagnosticReporter({ send });
    hoisted.connectRealtime.mockImplementation(() => {
      throw new Error("invalid channel");
    });
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(<RealtimeHarness />));
      await act(async () =>
        root.render(<RealtimeHarness postHeight="short" />),
      );
    } finally {
      await act(async () => root.unmount());
      uninstall();
    }

    expect(hoisted.connectRealtime).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(([body]) => JSON.parse(body))).toEqual([
      {
        level: "error",
        event: "realtime_connection_failed",
        workflow: "realtime",
        phase: "connect",
        errorName: "Error",
      },
    ]);
  });

  it("marks a prohibited initialization as terminal without scheduling recovery", async () => {
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    hoisted.requestJsonWithRetry.mockResolvedValue({
      data: null,
      error: prohibitedContentMessage,
      aborted: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(container.textContent).toBe("prohibited");
    expect(hoisted.requestJsonWithRetry).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 5000);

    await act(async () => root.unmount());
    container.remove();
    setTimeoutSpy.mockRestore();
  });

  it("reconciles a non-JSON subscribe failure as success without retrying POST", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("failed to call devvit application: rpc unavailable", {
          status: 503,
          headers: { "content-type": "text/plain" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "refresh",
            postId: "t3_tiny",
            state: { ...tinyState, subscribed: true },
            subscriptionAttemptConfirmed: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    hoisted.requestJsonWithRetry.mockResolvedValueOnce({
      data: { type: "init", postId: "t3_tiny", state: tinyState },
      error: null,
      aborted: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscribeHarness />);
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("button")?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toBe("subscribed:success");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/subscribe",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\/refresh\?attemptId=/),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);

    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("times out one hanging POST, reconciles for 30 seconds, and re-enables the button", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockImplementation((_input, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              type: "refresh",
              postId: "t3_tiny",
              state: tinyState,
              subscriptionAttemptConfirmed: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      });
    vi.stubGlobal("fetch", fetchMock);
    hoisted.requestJsonWithRetry.mockResolvedValue({
      data: { type: "init", postId: "t3_tiny", state: tinyState },
      error: null,
      aborted: false,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscribeHarness />);
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("button")?.click();
      await Promise.resolve();
    });
    expect(container.querySelector("button")?.disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });

    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
    expect(container.querySelector("button")?.disabled).toBe(false);
    expect(container.textContent).toContain("unsubscribed:");

    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("aborts a pending subscription POST on unmount without error-level noise", async () => {
    let requestSignal: AbortSignal | undefined;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_input, init?: RequestInit) => {
        requestSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          requestSignal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscribeHarness />);
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("button")?.click();
      await Promise.resolve();
      root.unmount();
      await Promise.resolve();
    });

    expect(requestSignal?.aborted).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps prior state and permits another attempt after reconciliation times out", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("<html>gateway error</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              type: "refresh",
              postId: "t3_tiny",
              state: tinyState,
              subscriptionAttemptConfirmed: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    hoisted.requestJsonWithRetry
      .mockResolvedValueOnce({
        data: { type: "init", postId: "t3_tiny", state: tinyState },
        error: null,
        aborted: false,
      })
      .mockResolvedValue({
        data: { type: "refresh", postId: "t3_tiny", state: tinyState },
        error: null,
        aborted: false,
      });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscribeHarness />);
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("button")?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("button")?.disabled).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });

    expect(container.textContent).toBe(
      "unsubscribed:We couldn’t confirm whether you joined. Check the community before trying again.",
    );
    expect(container.querySelector("button")?.disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(11);
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);

    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("cancels scheduled reconciliation polls when unmounted", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("failed to call devvit application: unavailable", {
          status: 503,
        }),
      )
      .mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              type: "refresh",
              postId: "t3_tiny",
              state: tinyState,
              subscriptionAttemptConfirmed: false,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscribeHarness />);
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("button")?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(30000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([400, 401])(
    "surfaces a definite %s API error without reconciliation",
    async (status) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ status: "error", message: "Cannot subscribe." }),
            { status, headers: { "content-type": "application/json" } },
          ),
        );
      vi.stubGlobal("fetch", fetchMock);
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(<SubscribeHarness />);
        await Promise.resolve();
      });
      await act(async () => {
        container.querySelector("button")?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.textContent).toBe("unsubscribed:Cannot subscribe.");
      expect(fetchMock).toHaveBeenCalledOnce();
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    },
  );

  it("reconciles a malformed successful subscribe payload", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "refresh",
            postId: "t3_tiny",
            state: { ...tinyState, subscribed: true },
            subscriptionAttemptConfirmed: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscribeHarness />);
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("button")?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toBe("subscribed:success");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
});

describe("reconcileSubscriptionStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("polls every second through five seconds and stops when confirmed", async () => {
    const attemptTimes: number[] = [];
    const fetchMock = vi.fn().mockImplementation(() => {
      attemptTimes.push(Date.now());
      const subscribed = attemptTimes.length === 6;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            type: "refresh",
            postId: "t3_tiny",
            state: { ...tinyState, subscribed },
            subscriptionAttemptConfirmed: subscribed,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const reconciliation = reconcileSubscriptionStatus(attemptId);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(reconciliation).resolves.toMatchObject({
      outcome: "confirmed",
      state: { subscribed: true },
    });
    expect(attemptTimes).toEqual([0, 1000, 2000, 3000, 4000, 5000]);
  });

  it("backs off to five seconds after the initial window", async () => {
    const attemptTimes: number[] = [];
    const fetchMock = vi.fn().mockImplementation(() => {
      attemptTimes.push(Date.now());
      const subscribed = attemptTimes.length === 8;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            type: "refresh",
            postId: "t3_tiny",
            state: { ...tinyState, subscribed },
            subscriptionAttemptConfirmed: subscribed,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const reconciliation = reconcileSubscriptionStatus(attemptId);
    await vi.advanceTimersByTimeAsync(15000);

    await expect(reconciliation).resolves.toMatchObject({
      outcome: "confirmed",
    });
    expect(attemptTimes).toEqual([
      0, 1000, 2000, 3000, 4000, 5000, 10000, 15000,
    ]);
  });

  it("continues through transient and unconfirmed results until timeout", async () => {
    const attemptTimes: number[] = [];
    const fetchMock = vi.fn().mockImplementation(() => {
      attemptTimes.push(Date.now());
      if (attemptTimes.length === 1) {
        return Promise.reject(new TypeError("network unavailable"));
      }
      if (attemptTimes.length === 2) {
        return Promise.resolve(
          new Response("<html>bad gateway</html>", { status: 502 }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            type: "refresh",
            postId: "t3_tiny",
            state: tinyState,
            subscriptionAttemptConfirmed: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const reconciliation = reconcileSubscriptionStatus(attemptId);
    await vi.advanceTimersByTimeAsync(30000);

    await expect(reconciliation).resolves.toEqual({
      outcome: "timeout",
      state: null,
    });
    expect(attemptTimes).toEqual([
      0, 1000, 2000, 3000, 4000, 5000, 10000, 15000, 20000, 25000,
    ]);
  });

  it("cancels pending polling when externally aborted", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          type: "refresh",
          postId: "t3_tiny",
          state: tinyState,
          subscriptionAttemptConfirmed: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const reconciliation = reconcileSubscriptionStatus(
      attemptId,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    await vi.runAllTimersAsync();

    await expect(reconciliation).resolves.toEqual({
      outcome: "aborted",
      state: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("skips missed checkpoints after suspension without a request burst", async () => {
    let resolveFirstRequest: ((response: Response) => void) | undefined;
    const attemptTimes: number[] = [];
    const fetchMock = vi.fn().mockImplementation(() => {
      attemptTimes.push(Date.now());
      if (attemptTimes.length === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstRequest = resolve;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            type: "refresh",
            postId: "t3_tiny",
            state: tinyState,
            subscriptionAttemptConfirmed: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const reconciliation = reconcileSubscriptionStatus(attemptId);
    await Promise.resolve();
    vi.setSystemTime(20_000);
    resolveFirstRequest?.(
      new Response(
        JSON.stringify({
          type: "refresh",
          postId: "t3_tiny",
          state: tinyState,
          subscriptionAttemptConfirmed: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(attemptTimes).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(attemptTimes).toEqual([0, 25_000]);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(reconciliation).resolves.toMatchObject({ outcome: "timeout" });
  });

  it("does not start another request once wall-clock time reaches the deadline", async () => {
    let resolveRequest: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const reconciliation = reconcileSubscriptionStatus(attemptId);
    await Promise.resolve();
    vi.setSystemTime(30_000);
    resolveRequest?.(
      new Response(
        JSON.stringify({
          type: "refresh",
          postId: "t3_tiny",
          state: tinyState,
          subscriptionAttemptConfirmed: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await expect(reconciliation).resolves.toEqual({
      outcome: "timeout",
      state: null,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not confirm from historical subscribed state alone", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            type: "refresh",
            postId: "t3_tiny",
            state: { ...tinyState, subscribed: true },
            subscriptionAttemptConfirmed: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const reconciliation = reconcileSubscriptionStatus(attemptId);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(reconciliation).resolves.toMatchObject({ outcome: "timeout" });
  });
});

describe("sub goal state field groups", () => {
  it.each([
    [
      "subreddit identity",
      { subreddit: { ...regularState.subreddit, id: "" } },
    ],
    [
      "subreddit count",
      { subreddit: { ...regularState.subreddit, subscribers: Infinity } },
    ],
    [
      "subreddit NSFW flag",
      { subreddit: { ...regularState.subreddit, isNsfw: undefined } },
    ],
    ["goal threshold", { goal: 0 }],
    ["completion time", { completedTime: -1 }],
    ["subscriber label", { recentSubscriber: 7 }],
    ["statistics capability", { canViewStatistics: null }],
    [
      "automatic action",
      {
        automaticAfterSubscribeAction: {
          type: "link",
          colorTheme: "red",
          buttonText: "Open",
          url: "mailto:test@example.com",
        },
      },
    ],
    ["viewer", { user: { id: "t2_user", username: "" } }],
    ["app settings", { appSettings: { promoSubreddit: "" } }],
    ["shared CTA tracking flag", { trackCtaClicks: "false" }],
  ])("rejects an invalid regular %s", (_label, fields) => {
    expect(isSubGoalState({ ...regularState, ...fields })).toBe(false);
  });

  it("accepts the nullable regular fields and CTA without viewer fields", () => {
    expect(
      isSubGoalState({
        ...regularState,
        postHeight: "short",
        user: null,
        goal: null,
        completedTime: 0,
        automaticAfterSubscribeAction: null,
      }),
    ).toBe(true);
    const {
      subscribed: _subscribed,
      authenticated: _authenticated,
      ...compact
    } = tinyState;
    expect(isSubGoalState({ ...compact, postHeight: "cta" })).toBe(true);
    expect(isSubGoalState(compact)).toBe(false);
  });

  it.each([
    { promoSubreddit: "" },
    { authenticated: undefined },
    {
      subreddit: {
        ...tinyState.subreddit,
        growth: { count: 0, period: "year" },
      },
    },
    { ctaActivity: { kind: "clicks", count: -1, period: "week" } },
  ])("rejects invalid compact fields %j", (fields) => {
    expect(isSubGoalState({ ...tinyState, ...fields })).toBe(false);
  });
});

describe("requestSubscribeJson", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("accepts complete state and rejects malformed variants", () => {
    expect(isSubGoalState(tinyState)).toBe(true);
    expect(isSubGoalState({ ...tinyState, language: "hi" })).toBe(true);
    expect(isSubGoalState({ ...tinyState, language: "pa" })).toBe(true);
    expect(isSubGoalState({ ...tinyState, language: "mr" })).toBe(true);
    expect(isSubGoalState({ ...tinyState, language: "pt" })).toBe(true);
    expect(isSubGoalState({ ...regularState, language: "pt" })).toBe(true);
    expect(isSubGoalState({ ...tinyState, language: "invalid" })).toBe(false);
    expect(
      isSubGoalState({
        ...tinyState,
        subreddit: { ...tinyState.subreddit, subscribers: Number.NaN },
      }),
    ).toBe(false);
    expect(
      isSubGoalState({ ...tinyState, afterSubscribeAction: { type: "link" } }),
    ).toBe(false);
    expect(isSubGoalState({ postHeight: "cta", subreddit: {} })).toBe(false);
  });

  it("parses successful JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(
      requestSubscribeJson<{ ok: boolean }>("/api/subscribe"),
    ).resolves.toEqual({
      data: { ok: true },
      error: null,
      errorKind: null,
      status: 200,
    });
  });

  it("extracts a valid JSON API error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ status: "error", message: "Please log in." }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          },
        ),
      ),
    );

    await expect(requestSubscribeJson("/api/subscribe")).resolves.toEqual({
      data: null,
      error: "Please log in.",
      errorKind: "api",
      status: 401,
    });
  });

  it.each([
    ["gateway", "failed to call devvit application: rpc unavailable"],
    ["protocol", "<html>bad gateway</html>"],
    ["protocol", ""],
    ["protocol", "{malformed"],
  ] as const)(
    "classifies %s non-JSON responses without exposing their bodies",
    async (kind, body) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(body, {
            status: 503,
            headers: { "content-type": "text/plain" },
          }),
        ),
      );

      const result = await requestSubscribeJson("/api/subscribe");
      expect(result).toEqual({
        data: null,
        error: "Could not join the community.",
        errorKind: kind,
        status: 503,
      });
      expect(result.error).not.toMatch(
        /Unexpected token|rpc unavailable|bad gateway|malformed/,
      );
    },
  );

  it.each([
    new TypeError("fetch failed"),
    new DOMException("Timed out", "AbortError"),
  ])("returns a safe network error for %s", async (error) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));

    await expect(requestSubscribeJson("/api/subscribe")).resolves.toEqual({
      data: null,
      error: "Could not join the community.",
      errorKind: "network",
      status: null,
    });
  });

  it("classifies the bounded mutation timeout without an error-level log", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        (_input, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      ),
    );

    const request = requestSubscribeJson(
      "/api/subscribe",
      undefined,
      undefined,
      { timeoutMs: 10_000 },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(request).resolves.toMatchObject({
      error: "Could not join the community.",
      errorKind: "timeout",
      status: null,
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("treats external cancellation as expected control flow", async () => {
    const controller = new AbortController();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        (_input, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      ),
    );

    const request = requestSubscribeJson("/api/subscribe", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(request).resolves.toEqual({
      data: null,
      error: null,
      errorKind: "aborted",
      status: null,
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
