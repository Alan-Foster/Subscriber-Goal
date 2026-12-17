// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installClientDiagnosticReporter } from "../utils/clientDiagnosticReporter";
import { onTestFinished, afterEach, beforeEach, expect, it, vi } from "vitest";
import { getSubGoalPostMessages } from "../../shared/subGoalPostI18n";
import { ClientErrorBoundary } from "../ClientErrorBoundary";
import * as analytics from "../analytics/statisticsAnalytics";
import { App } from "./App";
import { SubscribeOnlyApp } from "../subscribe-only/SubscribeOnlyApp";
vi.mock("@devvit/web/client", () => ({
  connectRealtime: vi.fn(),
  disconnectRealtime: vi.fn(),
  context: { postId: "t3_view" },
  showToast: vi.fn(),
  navigateTo: vi.fn(),
  showLoginPrompt: vi.fn(),
}));
vi.mock("@devvit/analytics/client/reddit", () => ({
  telemetry: {
    appReady: vi.fn(async () => ({
      receipt: { status: "JOURNEY_RECEIPT_VALID", message: "recorded" },
    })),
  },
}));
vi.mock("../hooks/useWideViewport", () => ({ useWideViewport: () => true }));
const request = vi.fn<typeof fetch>();
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", request.mockReset());
  vi.useFakeTimers();
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function reply(
  postHeight: string,
  subscribers = 123,
  type = "init",
  language = "en",
) {
  const state = {
    postHeight,
    language,
    colorTheme: "red",
    subscribed: false,
    authenticated: true,
    promoSubreddit: "SubGoal",
    afterSubscribeAction:
      postHeight === "cta"
        ? {
            type: "link",
            url: "https://www.reddit.com/r/ExampleSub/",
            buttonText: "Visit community",
            colorTheme: "red",
          }
        : { type: "disabled" },
    goal: 1000,
    recentSubscriber: null,
    completedTime: null,
    headerText: null,
    moderatorInstallPromoEligible: false,
    canViewStatistics: false,
    user: { id: "t2_view", username: "Reader" },
    appSettings: { promoSubreddit: "SubGoal" },
    subreddit: {
      name: "ExampleSub",
      subscribers,
      growth: { count: 4, period: "today" },
      id: "t5_example",
      icon: "/icon.png",
      isNsfw: false,
    },
  };
  return Response.json({ type, postId: "t3_view", state });
}
async function mount(height: string) {
  await act(async () =>
    root.render(height === "regular" ? <App /> : <SubscribeOnlyApp />),
  );
}
it.each(["regular", "tiny", "cta"])(
  "13A %s displays a validated refresh",
  async (height) => {
    request
      .mockResolvedValueOnce(reply(height))
      .mockResolvedValueOnce(reply(height, 154, "refresh"));
    await mount(height);
    expect(container.textContent).toContain("123");
    await act(async () =>
      vi.advanceTimersByTimeAsync(height === "regular" ? 30000 : 60000),
    );
    expect(container.textContent).toContain("154");
  },
);
it.each(["regular", "tiny", "cta"])(
  "13A %s keeps the validated view during gateway and protocol failures",
  async (height) => {
    const warn = vi.spyOn(console, "warn");
    const interval = height === "regular" ? 30000 : 60000;
    request
      .mockResolvedValueOnce(reply(height))
      .mockResolvedValueOnce(
        new Response("<html>Bad Gateway</html>", { status: 502 }),
      )
      .mockResolvedValueOnce(Response.json({ state: {} }))
      .mockResolvedValueOnce(reply(height, 154, "refresh"));
    await mount(height);
    const good = container.textContent;
    expect(good).toContain("123");
    for (const n of [1, 2]) {
      await act(async () => vi.advanceTimersByTimeAsync(interval * n));
      expect(container.textContent).toBe(good);
      expect(warn.mock.calls.flat().join(" ")).toContain("refresh");
    }
    await act(async () => vi.advanceTimersByTimeAsync(interval * 4));
    expect(container.textContent).toContain("154");
  },
);
it.each(["regular", "tiny"])(
  "13A %s exits loading on invalid startup and recovers",
  async (height) => {
    request.mockImplementation(async () =>
      Response.json({ type: "init", state: {} }),
    );
    await mount(height);
    await act(async () => vi.advanceTimersByTimeAsync(8500));
    expect(container.textContent).toContain(
      getSubGoalPostMessages("en").loadError,
    );
    request.mockResolvedValue(reply(height));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain("123");
  },
);

it("13A contains a render exception and reports its source", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  function Broken(): never {
    throw new Error("render fault");
  }
  await act(async () =>
    root.render(
      <ClientErrorBoundary root="goal_app">
        <Broken />
      </ClientErrorBoundary>,
    ),
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    getSubGoalPostMessages("en").loadError,
  );
  expect(error.mock.calls.flat().join(" ")).toContain("client_render_failed");
});
it("13A caps repeated refresh delays and stops on unmount", async () => {
  request
    .mockResolvedValueOnce(reply("regular"))
    .mockImplementation(
      async () =>
        new Response("Failed to call devvit application", { status: 503 }),
    );
  await mount("regular");
  let expected = 1;
  for (const delay of [30, 60, 120, 240, 480, 900, 900]) {
    await act(async () => vi.advanceTimersByTimeAsync(delay * 1000 - 1));
    expect(request).toHaveBeenCalledTimes(expected);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(request).toHaveBeenCalledTimes(++expected);
    expect(container.textContent).toContain("123");
  }
  await act(async () => root.render(null));
  await act(async () => vi.advanceTimersByTimeAsync(900000));
  expect(request).toHaveBeenCalledTimes(expected);
});

it("13A warns about a structured refresh failure without changing the view", async () => {
  const warn = vi.spyOn(console, "warn");
  request
    .mockResolvedValueOnce(reply("regular"))
    .mockResolvedValueOnce(
      Response.json({ status: "error", message: "temporary" }, { status: 503 }),
    );
  await mount("regular");
  const good = container.textContent;
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(container.textContent).toBe(good);
  expect(warn.mock.calls.flat().join(" ")).toMatch(
    /client_request_failed.*refresh/,
  );
});

it.each(["regular", "tiny", "cta"])(
  "13A %s recovers when init throws before fetch",
  async (height) => {
    vi.spyOn(analytics, "statisticsRequestHeaders").mockImplementationOnce(
      () => {
        throw new Error("unexpected headers");
      },
    );
    const error = vi.spyOn(console, "error");
    request.mockResolvedValueOnce(reply(height));
    await mount(height);
    expect(error.mock.calls.flat().join(" ")).toContain(
      "client_async_handler_failed",
    );
    expect(container.textContent).toContain(
      getSubGoalPostMessages("en").loadError,
    );
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain("123");
  },
);
it("13A does not restart init when the loaded post changes language", async () => {
  request
    .mockResolvedValueOnce(reply("regular", 123, "init", "es"))
    .mockResolvedValueOnce(reply("regular", 999, "init", "es"));
  await mount("regular");
  expect(request).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("123");
});

it("keeps Join available without a username and retains the last view during failed refresh", async () => {
  const initial = await reply("regular").json();
  initial.state.authenticated = true;
  initial.state.user = null;
  request
    .mockResolvedValueOnce(Response.json(initial))
    .mockResolvedValueOnce(Response.json({ status: "error" }, { status: 503 }));
  await mount("regular");
  expect(container.textContent).toContain("Join");
  expect(container.textContent).not.toContain("Log In");
  const previous = container.textContent;
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(container.textContent).toBe(previous);
});
it("omits unknown activity and retains the known statistic through a failed refresh", async () => {
  const fresh = await reply("cta", 154, "refresh").json();
  fresh.state.ctaActivity = { kind: "posts", count: 42, period: "week" };
  request
    .mockResolvedValueOnce(reply("cta"))
    .mockResolvedValueOnce(Response.json(fresh))
    .mockResolvedValueOnce(Response.json({ status: "error" }, { status: 503 }));
  await mount("cta");
  const activity = () =>
    container.querySelector("[data-compact-activity]")?.textContent;
  expect(activity()).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(activity()).toContain("42");
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(activity()).toContain("42");
});
it("keeps recovering when startup and the first retry both throw", async () => {
  const headers = vi.spyOn(analytics, "statisticsRequestHeaders");
  headers
    .mockImplementationOnce(() => {
      throw Error("init failed");
    })
    .mockImplementationOnce(() => {
      throw Error("recovery failed");
    });
  request.mockResolvedValueOnce(reply("regular"));
  await mount("regular");
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(container.textContent).toContain("123");
});

it("shows login controls for a confirmed logged-out regular viewer", async () => {
  const initial = await reply("regular").json();
  initial.state.authenticated = false;
  initial.state.user = null;
  request.mockResolvedValueOnce(Response.json(initial));
  await mount("regular");
  expect(container.textContent).toContain("Log In");
});

function expectCount(height: string, count: number) {
  if (height === "regular") {
    expect(
      container
        .querySelector('[role="progressbar"]')
        ?.getAttribute("aria-valuenow"),
    ).toBe(String(count));
  } else {
    expect(
      container.querySelector("[data-subscriber-count]")?.textContent,
    ).toContain(count + " subscribers");
  }
}

it.each(["regular", "tiny", "cta"])(
  "updates only the %s count across failed and recovered polls",
  async (height) => {
    const poll = (count: number) => reply(height, count, "refresh");
    const delay = height === "regular" ? 30000 : 60000;
    request
      .mockResolvedValueOnce(reply(height))
      .mockResolvedValueOnce(poll(154))
      .mockResolvedValueOnce(
        Response.json({ status: "error" }, { status: 503 }),
      )
      .mockResolvedValueOnce(poll(168));
    await mount(height);
    expectCount(height, 123);
    for (const [ms, n] of [
      [delay, 154],
      [delay, 154],
      [delay * 2, 168],
    ] as const) {
      await act(async () => vi.advanceTimersByTimeAsync(ms));
      expectCount(height, n);
    }
  },
);

it.each(["regular", "tiny", "cta"])(
  "reports exhausted %s startup and retries only on user request",
  async (height) => {
    const warn = vi.spyOn(console, "warn");
    const reports: string[] = [];
    onTestFinished(
      installClientDiagnosticReporter({
        send: async (body) => {
          reports.push(body);
        },
      }),
    );
    request.mockImplementation(async () =>
      Response.json(
        { status: "error", message: "unavailable" },
        { status: 503 },
      ),
    );
    await mount(height);
    // Flush the initial request so React starts the separate recovery effect.
    await act(async () => vi.advanceTimersByTimeAsync(8500));
    expect(container.textContent).toContain(
      getSubGoalPostMessages("en").loadError,
    );
    await act(async () => vi.advanceTimersByTimeAsync(80000));
    const exhausted = () =>
      warn.mock.calls
        .flat()
        .filter((x) => String(x).includes("client_init_recovery_exhausted"));
    expect(exhausted()).toHaveLength(1);
    expect(reports.map((body) => JSON.parse(body))).toContainEqual({
      level: "warn",
      event: "client_init_recovery_exhausted",
      workflow: "init_recovery",
      phase: "exhausted",
    });
    const before = request.mock.calls.length;
    expect(before).toBeGreaterThan(1);
    request.mockImplementation(async () => reply(height));
    await act(async () => vi.advanceTimersByTimeAsync(600000));
    expect(request).toHaveBeenCalledTimes(before);
    const button = container.querySelector("button");
    expect(button?.textContent).toBe("Try again");
    await act(async () => {
      button?.click();
      button?.click();
    });
    expect(request).toHaveBeenCalledTimes(before + 1);
    const ids = request.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("X-SG-Event-ID"),
    );
    expect(ids[0]).toBeTruthy();
    expect(new Set(ids).size).toBe(1);
    expectCount(height, 123);
    expect(exhausted()).toHaveLength(1);
  },
);

it.each(["regular", "tiny", "cta"])(
  "never retries prohibited %s startup",
  async (height) => {
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    request.mockImplementation(async () =>
      Response.json(
        {
          status: "error",
          message: "This content is prohibited",
          messageKey: "errors.content.prohibited",
        },
        { status: 403 },
      ),
    );
    await mount(height);
    await act(async () => vi.advanceTimersByTimeAsync(80000));
    expect(container.textContent).toContain("This content is prohibited");
    expect(container.querySelector("button")).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.flat().join(" ")).toMatch(
      /client_request_failed.*non_retryable_status.*403/,
    );
    expect(warn.mock.calls.flat().join(" ")).not.toContain(
      "client_init_recovery_exhausted",
    );
  },
);

it.each(["success", "unmount", "exhaustion"])(
  "handles repeated pre-fetch errors through %s",
  async (outcome) => {
    const headers = vi
      .spyOn(analytics, "statisticsRequestHeaders")
      .mockImplementation(() => {
        throw new Error("headers unavailable");
      });
    const warn = vi.spyOn(console, "warn");
    await mount("regular");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(headers).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
    if (outcome === "unmount") await act(async () => root.render(null));
    if (outcome === "success") {
      headers.mockRestore();
      request.mockResolvedValueOnce(reply("regular"));
    }
    await act(async () => vi.advanceTimersByTimeAsync(40000));
    expect(
      warn.mock.calls
        .flat()
        .join(" ")
        .includes("client_init_recovery_exhausted"),
    ).toBe(outcome === "exhaustion");
    if (outcome === "unmount") expect(headers).toHaveBeenCalledTimes(2);
    if (outcome === "success") expectCount("regular", 123);
    if (outcome === "exhaustion")
      expect(container.querySelector("button")?.textContent).toBe("Try again");
  },
);

it.each(["regular", "tiny", "cta"])(
  "reports a failed %s init attempt before recovery",
  async (height) => {
    const warn = vi.spyOn(console, "warn");
    request
      .mockRejectedValueOnce(new TypeError("network"))
      .mockResolvedValueOnce(reply(height));
    await mount(height);
    expect(warn.mock.calls.flat().join(" ")).toMatch(
      /client_request_attempt_failed.*init.*attempt/,
    );
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(request).toHaveBeenCalledTimes(2);
    expectCount(height, 123);
  },
);

it.each(["fetch", "backoff"])(
  "cancels recovery during %s on unmount",
  async (stage) => {
    vi.spyOn(analytics, "statisticsRequestHeaders").mockImplementationOnce(
      () => {
        throw new Error("initial headers unavailable");
      },
    );
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    request.mockImplementation(async (_, init) => {
      if (stage === "backoff")
        return Response.json(
          { status: "error", message: "busy" },
          { status: 503 },
        );
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });
    await mount("regular");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(request).toHaveBeenCalledTimes(1);
    const signal = request.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    if (stage === "backoff")
      expect(warn.mock.calls.flat().join(" ")).toContain(
        "client_request_retry",
      );
    warn.mockClear();
    error.mockClear();
    await act(async () => root.render(null));
    if (stage === "fetch") expect(signal?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(request).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  },
);

it("keeps a prohibition at the recovery deadline distinct from exhaustion", async () => {
  const warn = vi.spyOn(console, "warn");
  const headers = vi.spyOn(analytics, "statisticsRequestHeaders");
  // Fail the initial load and the five retries before the 30-second boundary.
  for (let i = 0; i < 6; i++)
    headers.mockImplementationOnce(() => {
      throw new Error("headers unavailable");
    });
  request.mockImplementation(async () =>
    Response.json(
      {
        status: "error",
        message: "This content is prohibited",
        messageKey: "errors.content.prohibited",
      },
      { status: 403 },
    ),
  );
  await mount("regular");
  await act(async () => vi.advanceTimersByTimeAsync(29999));
  expect(request).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(container.textContent).toContain("This content is prohibited");
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(request).toHaveBeenCalledTimes(1);
  expect(container.querySelector("button")).toBeNull();
  expect(warn.mock.calls.flat().join(" ")).not.toContain(
    "client_init_recovery_exhausted",
  );
});

it.each(["regular", "tiny", "cta"])(
  "offers %s retry only after automatic recovery stops",
  async (height) => {
    const warn = vi.spyOn(console, "warn");
    request.mockImplementation(async () =>
      Response.json({ status: "error", message: "busy" }, { status: 503 }),
    );
    await mount(height);
    const exhausted = () =>
      warn.mock.calls
        .flat()
        .join(" ")
        .includes("client_init_recovery_exhausted");
    let failedWhileRecovering = 0;
    for (let second = 0; second < 60 && !exhausted(); second++) {
      expect(container.querySelector("button")).toBeNull();
      if (
        container.textContent?.includes(getSubGoalPostMessages("en").loadError)
      )
        failedWhileRecovering++;
      await act(async () => vi.advanceTimersByTimeAsync(1000));
    }
    // The error was on screen without a button while recovery was running.
    expect(failedWhileRecovering).toBeGreaterThan(0);
    expect(exhausted()).toBe(true);
    expect(container.querySelector("button")?.textContent).toBe("Try again");
  },
);

it.each([
  ["regular", "fetch"],
  ["regular", "backoff"],
  ["tiny", "fetch"],
  ["tiny", "backoff"],
  ["cta", "fetch"],
  ["cta", "backoff"],
])("cancels the first %s load during %s on unmount", async (height, stage) => {
  const warn = vi.spyOn(console, "warn");
  const error = vi.spyOn(console, "error");
  request.mockImplementation(async (_, init) => {
    if (stage === "backoff")
      return Response.json(
        { status: "error", message: "busy" },
        { status: 503 },
      );
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  });
  await mount(height);
  expect(request).toHaveBeenCalledTimes(1);
  const signal = request.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  if (stage === "backoff")
    expect(warn.mock.calls.flat().join(" ")).toContain("client_request_retry");
  warn.mockClear();
  error.mockClear();
  await act(async () => root.render(null));
  if (stage === "fetch") expect(signal?.aborted).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(request).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});
