// @vitest-environment jsdom
import { navigateTo, showLoginPrompt, showToast } from "@devvit/web/client";
import { telemetry } from "@devvit/analytics/client/reddit";
import {
  isInitResponse,
  isRefreshResponse,
} from "../hooks/subGoal/stateValidation";
import * as goalView from "./GoalAppView";
import * as compactView from "./components/TinyActionLayout";
import { mountClientRoot } from "../mountClientRoot";
import { setDiagnosticReporter } from "../../shared/diagnostics";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installClientDiagnosticReporter } from "../utils/clientDiagnosticReporter";
import { onTestFinished, afterEach, beforeEach, expect, it, vi } from "vitest";
import { getSubGoalPostMessages } from "../../shared/subGoalPostI18n";
import { ClientErrorBoundary } from "../ClientErrorBoundary";
import * as analytics from "../analytics/statisticsAnalytics";
import { App } from "./App";
import { SubscribeOnlyApp } from "../subscribe-only/SubscribeOnlyApp";
const clientContext = vi.hoisted(
  (): { postId: string; subredditName: string; postData: unknown } => ({
    postId: "t3_view",
    subredditName: "ExampleSub",
    postData: undefined,
  }),
);
vi.mock("@devvit/web/client", () => ({
  connectRealtime: vi.fn(),
  disconnectRealtime: vi.fn(),
  context: clientContext,
  showToast: vi.fn(),
  navigateTo: vi.fn(),
  showLoginPrompt: vi.fn(),
}));
const receipt = vi.hoisted(
  () => ({ status: "JOURNEY_RECEIPT_VALID", message: "recorded" }) as const,
);
vi.mock("@devvit/analytics/client/reddit", () => ({
  telemetry: {
    // Join reaches the Journey SDK before sending its HTTP request.
    appReady: vi.fn(async () => ({ receipt })),
    startJourney: vi.fn(async () => ({ journeyId: "journey-1", receipt })),
    getActiveJourneyId: () => "journey-1",
    interaction: async () => ({ receipt }),
    progress: async () => ({ receipt }),
    endJourney: async () => ({ receipt }),
  },
}));

const request = vi.fn<typeof fetch>();
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", request.mockReset());
  vi.useFakeTimers();
  viewport(true);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  clientContext.postData = undefined;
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
const goal = {
  v: 1,
  target: 250,
  headerText: "¡Bienvenidos!",
  postHeight: "regular",
  language: "es",
  colorTheme: "blue",
  afterSubscribeAction: { type: "disabled" },
  afterSubscribePreset: null,
};
const postData = { postKind: "subscriber-goal-v1", goal };

function holdInit(data: unknown) {
  clientContext.postData = data;
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  return finish;
}

it.each([
  ["regular", 320],
  ["short", 234],
] as const)(
  "previews the %s goal before init and yields to live data",
  async (postHeight, height) => {
    const finish = holdInit({ ...postData, goal: { ...goal, postHeight } });
    await mount("regular");
    const frame = () => container.querySelector(".sg-goal-frame");
    expect(frame()?.className).toContain(`h-[${height}px]`);
    expect(frame()?.getAttribute("data-sg-theme")).toBe("blue");
    expect(container.textContent).toContain("¡Bienvenidos!");
    expect(container.textContent).toContain("… / 250 suscriptores");
    expect(container.querySelector("button, a, [role=progressbar]")).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => finish(reply(postHeight)));
    expect(frame()?.className).toContain(`h-[${height}px]`);
    expect(frame()?.getAttribute("data-sg-theme")).toBe("red");
    expect(container.textContent).not.toContain("¡Bienvenidos!");
    expect(container.textContent).toContain("123");
    expect(container.textContent).toContain("1000");
  },
);

it.each([
  ["tiny", "subscribe-only-v1"],
  ["cta", "cta-only-v1"],
])(
  "previews the %s theme without enabling an action",
  async (postHeight, postKind) => {
    const finish = holdInit({
      postKind,
      goal: {
        ...goal,
        postHeight,
        target: null,
        headerText: null,
        afterSubscribeAction: {
          type: "top-post-day",
          buttonText: "View",
          colorTheme: "blue",
        },
        afterSubscribePreset: "top-post-day",
      },
    });
    await mount(postHeight);
    expect(
      container.querySelector('[data-sg-theme="blue"]')?.className,
    ).toContain("h-[100px]");
    expect(container.querySelector("button, a")).toBeNull();
    await act(async () => finish(reply(postHeight)));
    expect(container.querySelector('[data-sg-theme="red"]')).not.toBeNull();
    expect(container.querySelector("button")).not.toBeNull();
  },
);

it.each([
  undefined,
  { postKind: postData.postKind },
  { ...postData, postKind: "cta-only-v1" },
  ...[
    { v: 2 },
    { target: -1 },
    { target: 1.5 },
    { headerText: 42 },
    { colorTheme: "unknown" },
    { language: "unknown" },
    { postHeight: "invalid" },
    { afterSubscribeAction: { type: "link" } },
    { afterSubscribePreset: "invalid" },
  ].map((fields) => ({ ...postData, goal: { ...goal, ...fields } })),
])(
  "keeps the original loading outline for missing or invalid snapshots %#",
  async (data) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    holdInit(data);
    await mount("regular");
    const logs = warn.mock.calls.flat().join(" ");
    const invalid = data && "goal" in data && data.goal.v === 1;
    expect(logs.includes("client_invalid_goal_snapshot")).toBe(
      Boolean(invalid),
    );
    expect(logs).not.toContain("¡Bienvenidos!");
    expect(container.querySelector('[data-sg-theme="loading"]')).not.toBeNull();
    expect(container.textContent).toBe("");
  },
);

it("uses the context community name when the goal has no custom header", async () => {
  holdInit({ ...postData, goal: { ...goal, headerText: null } });
  await mount("regular");
  expect(container.textContent).toContain("r/ExampleSub");
  expect(container.textContent).toContain("250 suscriptores");
});

it("does not show a full goal on the compact entry point", async () => {
  holdInit(postData);
  await mount("tiny");
  expect(
    container.querySelector('[data-sg-theme="loading"]')?.className,
  ).toContain("h-[100px]");
  expect(container.textContent).toBe("");
});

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
    await act(async () => vi.advanceTimersByTimeAsync(10_500));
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
    await act(async () => vi.advanceTimersByTimeAsync(10_500));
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
    clientContext.postData = postData;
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
    expect(container.textContent).not.toContain("¡Bienvenidos!");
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
  expect(container.textContent).not.toContain("¡Bienvenidos!");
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

function viewport(wide: boolean) {
  const media = Object.assign(new EventTarget(), {
    matches: wide,
    media: "(min-width: 640px)",
  });
  vi.stubGlobal("matchMedia", (query: string) =>
    query === media.media
      ? media
      : Object.assign(new EventTarget(), { matches: false, media: query }),
  );
  return async (matches: boolean) => {
    await act(async () => {
      media.matches = matches;
      media.dispatchEvent(Object.assign(new Event("change"), { matches }));
    });
  };
}
function control(name: string) {
  const button = Array.from(container.querySelectorAll("button")).find((el) =>
    name === "Join"
      ? el.hasAttribute("data-subgoal-primary-cta")
      : el.textContent === name || el.getAttribute("aria-label") === name,
  );
  if (!button) throw new Error("Missing button " + name);
  return button;
}
it("accepts missing display metrics only for a valid standalone CTA init", async () => {
  const body = await reply("cta").json();
  body.state.subreddit = {
    name: "ExampleSub",
    subscribers: null,
    growth: null,
  };
  expect(isInitResponse(body)).toBe(true);
  expect(isRefreshResponse({ ...body, type: "refresh" })).toBe(false);
  for (const patch of [
    { postHeight: "tiny" },
    {
      afterSubscribeAction: {
        ...body.state.afterSubscribeAction,
        url: "javascript:void(0)",
      },
    },
    { subreddit: { ...body.state.subreddit, subscribers: 123 } },
  ]) {
    expect(
      isInitResponse({ ...body, state: { ...body.state, ...patch } }),
    ).toBe(false);
  }
});

it("waits for validated CTA init, navigates once and fills hidden counts on the normal poll", async () => {
  const resize = viewport(false);
  vi.mocked(navigateTo).mockClear();
  const finish = holdInit(undefined);
  await mount("cta");
  expect(container.textContent).not.toContain("Visit community");
  expect(request).toHaveBeenCalledTimes(1);
  expect(
    new Headers(request.mock.calls[0]?.[1]?.headers).get("X-SG-CTA-Display"),
  ).toBe("button-only");
  const body = await reply("cta").json();
  body.state.subreddit = {
    name: "ExampleSub",
    subscribers: null,
    growth: null,
  };
  request.mockImplementation(async (url) =>
    url === "/api/refresh" ? reply("cta", 154, "refresh") : Response.json({}),
  );
  await act(async () => {
    finish(Response.json(body));
  });
  await act(async () => control("Visit community").click());
  expect(navigateTo).toHaveBeenCalledWith(
    "https://www.reddit.com/r/ExampleSub/",
  );
  await resize(true);
  expect(container.querySelector("[data-subscriber-count]")?.textContent).toBe(
    "",
  );
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expectCount("cta", 154);
  expect(navigateTo).toHaveBeenCalledTimes(1);
  expect(
    request.mock.calls.filter(([url]) => url === "/api/init"),
  ).toHaveLength(1);
});
it.each([true, false])(
  "enables wide CTA before metrics and accepts only matching data (matching %s)",
  async (matching) => {
    vi.mocked(navigateTo).mockClear();
    const body = await reply("cta").json();
    body.state.subreddit = {
      name: "ExampleSub",
      display: "wide",
      subscribers: 123,
      growth: null,
    };
    let finish!: (response: Response) => void;
    request
      .mockResolvedValueOnce(Response.json(body))
      .mockImplementation(async (url) =>
        url === "/api/refresh"
          ? new Promise<Response>((resolve) => {
              finish = resolve;
            })
          : Response.json({}),
      );
    await mount("cta");
    expect(
      new Headers(request.mock.calls[0]?.[1]?.headers).get("X-SG-CTA-Display"),
    ).toBe("wide");
    expectCount("cta", 123);
    expect(container.querySelector("[data-compact-activity]")).toBeNull();
    await act(async () => control("Visit community").click());
    expect(navigateTo).toHaveBeenCalledTimes(1);
    const fresh = await reply("cta", 154, "refresh").json();
    if (!matching) fresh.postId = "t3_other";
    fresh.state.ctaActivity = { kind: "posts", count: 9, period: "week" };
    fresh.state.afterSubscribeAction.buttonText = "Changed";
    await act(async () => finish(Response.json(fresh)));
    expect(Boolean(container.querySelector("[data-compact-activity]"))).toBe(
      matching,
    );
    expect(control("Visit community").matches(":disabled")).toBe(false);
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(
      request.mock.calls.filter(([url]) => url === "/api/refresh"),
    ).toHaveLength(1);
  },
);
it.each([0, 154])(
  "fills an unknown wide count only with a confirmed value (%i)",
  async (count) => {
    const body = await reply("cta").json();
    body.state.subreddit = {
      name: "ExampleSub",
      display: "wide",
      subscribers: null,
      growth: null,
    };
    body.state.ctaActivity = { kind: "posts", count: 9, period: "week" };
    request
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(reply("cta", count, "refresh"));
    await mount("cta");
    if (count) expectCount("cta", count);
    else
      expect(
        container.querySelector("[data-subscriber-count]")?.textContent,
      ).toBe("");
    expect(request).toHaveBeenCalledTimes(2);
    expect(control("Visit community").matches(":disabled")).toBe(false);
  },
);

it("uses ready wide CTA statistics without a second request", async () => {
  const body = await reply("cta").json();
  body.state.subreddit = {
    name: "ExampleSub",
    display: "wide",
    subscribers: 123,
    growth: null,
  };
  body.state.ctaActivity = { kind: "posts", count: 9, period: "week" };
  request.mockResolvedValueOnce(Response.json(body));
  await mount("cta");
  expectCount("cta", 123);
  expect(container.querySelector("[data-compact-activity]")).not.toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});
async function tinyInit(wide: boolean) {
  const body = await reply("tiny").json();
  body.state.subreddit = {
    name: "ExampleSub",
    display: wide ? "wide" : "button-only",
    subscribers: wide ? 123 : null,
    growth: null,
  };
  return body;
}
it("limits deferred Tiny data to validated init and requires viewer status", async () => {
  const body = await tinyInit(true);
  expect(isInitResponse(body)).toBe(true);
  expect(isRefreshResponse({ ...body, type: "refresh" })).toBe(false);
  for (const patch of [
    { authenticated: undefined },
    { subscribed: null },
    { subreddit: { ...body.state.subreddit, subscribers: -1 } },
  ]) {
    expect(
      isInitResponse({ ...body, state: { ...body.state, ...patch } }),
    ).toBe(false);
  }
});
it("lets Tiny join once before metrics and ignores a late pre-Join response", async () => {
  const finish = holdInit(undefined);
  await mount("tiny");
  expect(
    container.querySelector("button:not(:disabled)[data-subgoal-primary-cta]"),
  ).toBeNull();
  expect(
    new Headers(request.mock.calls[0]?.[1]?.headers).get("X-SG-Tiny-Display"),
  ).toBe("wide");
  let fill!: (value: Response) => void;
  request.mockImplementation(async (url) =>
    url === "/api/refresh"
      ? new Promise<Response>((resolve) => {
          fill = resolve;
        })
      : url === "/api/subscribe"
        ? joined("tiny")
        : Response.json({}),
  );
  await act(async () => finish(Response.json(await tinyInit(true))));
  expectCount("tiny", 123);
  expect(container.querySelector("[data-compact-activity]")).toBeNull();
  await act(async () => {
    control("Join").click();
    control("Join").click();
  });
  expect(container.textContent).toContain("Joined r/ExampleSub");
  await act(async () => fill(reply("tiny", 99, "refresh")));
  expect(container.textContent).toContain("Joined r/ExampleSub");
  expect(posts()).toHaveLength(1);
  const clicks = request.mock.calls
    .filter(([url]) => url === "/api/statistics-event")
    .map(([, init]) => requestBody(init))
    .filter((event) => event.type === "join_click");
  expect(clicks).toHaveLength(1);
  expect(posts()[0]?.attemptId).toBe(clicks[0].eventId);
});
it("keeps narrow Tiny login available without requesting metrics", async () => {
  viewport(false);
  vi.mocked(showLoginPrompt).mockClear();
  const body = await tinyInit(false);
  body.state.authenticated = false;
  request
    .mockResolvedValueOnce(Response.json(body))
    .mockResolvedValue(Response.json({}));
  await mount("tiny");
  expect(request).toHaveBeenCalledTimes(1);
  expect(
    new Headers(request.mock.calls[0]?.[1]?.headers).get("X-SG-Tiny-Display"),
  ).toBe("button-only");
  await act(async () => control("Log In").click());
  expect(showLoginPrompt).toHaveBeenCalledTimes(1);
  expect(posts()).toEqual([]);
});
it.each([true, false])(
  "shows Tiny growth with one conditional refresh only if pending (%s)",
  async (pending) => {
    const body = pending ? await tinyInit(true) : await reply("tiny").json();
    request
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(reply("tiny", 154, "refresh"));
    await mount("tiny");
    expectCount("tiny", pending ? 154 : 123);
    expect(container.querySelector("[data-compact-activity]")).not.toBeNull();
    expect(request).toHaveBeenCalledTimes(pending ? 2 : 1);
    expect(control("Join").matches(":disabled")).toBe(false);
  },
);
async function pendingGoal(height: string) {
  const body = await reply(height).json();
  body.state.detailsPending = true;
  body.state.subreddit.subscribers = null;
  body.state.user = null;
  return body;
}
it.each(["regular", "short"])(
  "lets %s Join preserve consent and ignore a late detail response",
  async (height) => {
    const initial = await pendingGoal(height);
    expect(isInitResponse(initial)).toBe(true);
    expect(isRefreshResponse({ ...initial, type: "refresh" })).toBe(false);
    let fill!: (response: Response) => void;
    request
      .mockResolvedValueOnce(Response.json(initial))
      .mockImplementation(async (url) =>
        url === "/api/refresh"
          ? new Promise<Response>((resolve) => {
              fill = resolve;
            })
          : url === "/api/subscribe"
            ? joined(height)
            : Response.json({}),
      );
    await mount("regular");
    expect(
      new Headers(request.mock.calls[0]?.[1]?.headers).get("X-SG-Goal-Display"),
    ).toBe("progressive");
    expect(container.querySelector("[aria-valuenow]")).toBeNull();
    expect(container.textContent).not.toContain("0 / 1,000");
    const share = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(share?.checked).toBe(true);
    await act(async () => share?.click());
    await act(async () => control("Join").click());
    expect(posts()).toEqual([
      expect.objectContaining({ shareUsername: false }),
    ]);
    await act(async () => fill(reply(height, 99, "refresh")));
    expect(container.textContent).toContain("Thanks for Joining!");
    expect(posts()).toHaveLength(1);
  },
);
it("fills regular progress without changing the Join action or replaying init", async () => {
  request
    .mockResolvedValueOnce(Response.json(await pendingGoal("regular")))
    .mockResolvedValueOnce(reply("regular", 154, "refresh"));
  await mount("regular");
  expectCount("regular", 154);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "/api/init",
    "/api/refresh",
  ]);
  expect(control("Join").matches(":disabled")).toBe(false);
});
it("rejects unsafe deferred goals and honors completion confirmed by the fill", async () => {
  const body = await pendingGoal("regular");
  for (const patch of [
    { authenticated: undefined },
    { subscribed: null },
    { canViewStatistics: true },
    { moderatorInstallPromoEligible: true },
    { completedTime: 12345 },
  ]) {
    expect(
      isInitResponse({ ...body, state: { ...body.state, ...patch } }),
    ).toBe(false);
  }
  const fresh = await reply("regular", 1000, "refresh").json();
  fresh.state.completedTime = 12345;
  request
    .mockResolvedValueOnce(Response.json(body))
    .mockResolvedValueOnce(Response.json(fresh));
  await mount("regular");
  expect(
    container.querySelector('[data-completion-text-background="headline"]'),
  ).not.toBeNull();
  expect(posts()).toHaveLength(0);
});
async function joined(height = "regular") {
  const body = await reply(height, 124, "subscribe").json();
  body.state.subscribed = true;
  return Response.json(body);
}
it("16H confirms Join through a real button and subscribe response", async () => {
  vi.mocked(showToast).mockClear();
  request
    .mockResolvedValueOnce(reply("regular"))
    .mockImplementation(async (url) =>
      url === "/api/subscribe" ? joined() : Response.json({}),
    );
  await mount("regular");
  await act(async () => control("Join").click());
  expect(container.textContent).toContain("Thanks for Joining!");
  expect(showToast).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith({
    text: getSubGoalPostMessages("en").subscribeSuccessToast,
    appearance: "success",
  });
});
it.each(["tiny", "cta"])(
  "16I updates the mounted %s layout on resize",
  async (height) => {
    const resize = viewport(false);
    vi.mocked(navigateTo).mockClear();
    request
      .mockResolvedValueOnce(reply(height))
      .mockImplementation(async (url) =>
        url === "/api/subscribe" ? joined(height) : Response.json({}),
      );
    await mount(height);
    const action = height === "tiny" ? "Join" : "Visit community";
    expect(container.textContent).toContain(action);
    expect(container.querySelector("[data-subscriber-count]")).toBeNull();
    // :disabled includes controls disabled by an ancestor fieldset.
    expect(control(action).matches(":disabled")).toBe(false);
    await resize(true);
    expectCount(height, 123);
    expect(control(action).matches(":disabled")).toBe(false);
    await resize(false);
    expect(container.querySelector("[data-subscriber-count]")).toBeNull();
    expect(container.textContent).toContain(action);
    expect(control(action).matches(":disabled")).toBe(false);

    await resize(true);
    await act(async () => control(action).click());
    if (height === "tiny") {
      expect(posts()).toHaveLength(1);
      expect(container.textContent).toContain("Joined r/ExampleSub");
      expect(navigateTo).not.toHaveBeenCalled();
    } else {
      expect(navigateTo).toHaveBeenCalledTimes(1);
      expect(navigateTo).toHaveBeenCalledWith(
        "https://www.reddit.com/r/ExampleSub/",
      );
      expect(posts()).toEqual([]);
    }
  },
);

function requestBody(init?: RequestInit) {
  if (typeof init?.body !== "string")
    throw new Error("Expected a JSON request body");
  return JSON.parse(init.body);
}
function posts() {
  return request.mock.calls
    .filter(([url]) => url === "/api/subscribe")
    .map(([, init]) => {
      expect(init?.method).toBe("POST");
      return requestBody(init);
    });
}
const icon = 'img[alt="Subreddit icon"]';
const title = '[data-subgoal-header-label="true"]';
it.each([
  ["title", title, true, 1],
  ["title", title, false, 1],
  ["icon", icon, true, 1],
  ["icon", icon, false, 1],
  ["header space", '[data-subgoal-header="true"]', true, 0],
  ["progress bar", '[role="progressbar"]', true, 0],
  ["progress bar", '[role="progressbar"]', false, 0],
])(
  "16H never subscribes from the %s (%s, authenticated=%s)",
  async (_, selector, authenticated, visits) => {
    vi.mocked(showLoginPrompt).mockClear();
    vi.mocked(navigateTo).mockClear();
    const initial = await reply("regular").json();
    initial.state.authenticated = authenticated;
    initial.state.headerText = "Help us grow!";
    if (!authenticated) initial.state.user = null;
    request
      .mockResolvedValueOnce(Response.json(initial))
      .mockImplementation(async () => Response.json({}));
    await mount("regular");
    const target = container.querySelector<HTMLElement>(selector);
    if (!target) throw new Error("Missing " + selector);
    await act(async () => target.click());
    expect(posts()).toEqual([]);
    expect(showLoginPrompt).not.toHaveBeenCalled();
    expect(
      request.mock.calls.filter(([url]) => url === "/api/statistics-event"),
    ).toEqual([]);
    expect(vi.mocked(navigateTo).mock.calls).toEqual(
      visits ? [["https://www.reddit.com/r/ExampleSub/"]] : [],
    );
    expect(container.textContent).toContain(authenticated ? "Join" : "Log In");
  },
);
it.each([
  ["regular", "en", "Subscriber goal progress"],
  ["short", "es", "Progreso hacia la meta de suscriptores"],
])(
  "16H starts a Journey from Join but not the named %s progress bar (%s)",
  async (postHeight, language, name) => {
    vi.mocked(telemetry.startJourney).mockClear();
    const initial = await reply("regular", 123, "init", language).json();
    initial.state.postHeight = postHeight;
    request
      .mockResolvedValueOnce(Response.json(initial))
      .mockImplementation(async (url) =>
        url === "/api/subscribe" ? joined() : Response.json({}),
      );
    await mount("regular");
    const bar = container.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-label")).toBe(name);
    await act(async () => bar.click());
    await act(async () => (bar.firstElementChild as HTMLElement).click());
    await act(async () => (bar.nextElementSibling as HTMLElement).click());
    expect(telemetry.startJourney).not.toHaveBeenCalled();
    await act(async () => control("Join").click());
    expect(telemetry.startJourney).toHaveBeenCalled();
    expect(posts()).toHaveLength(1);
  },
);
it.each(["Log In", "Sign Up"])(
  "16H logged-out %s only opens login",
  async (name) => {
    vi.mocked(showLoginPrompt).mockClear();
    const initial = await reply("regular").json();
    initial.state.authenticated = false;
    initial.state.user = null;
    request
      .mockResolvedValueOnce(Response.json(initial))
      .mockImplementation(async () => Response.json({}));
    await mount("regular");
    await act(async () => control(name).click());
    expect(showLoginPrompt).toHaveBeenCalledTimes(1);
    expect(posts()).toEqual([]);
    expect(container.textContent).toContain("Log In");
  },
);
it.each(["share", "nsfw", "opt-out"])(
  "16H submits once through Join (%s) and waits for confirmation",
  async (policy) => {
    const initial = await reply("regular").json();
    initial.state.subreddit.isNsfw = policy === "nsfw";
    let confirm!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      confirm = resolve;
    });
    request
      .mockResolvedValueOnce(Response.json(initial))
      .mockImplementation(async (url) =>
        url === "/api/subscribe" ? pending : Response.json({}),
      );
    await mount("regular");
    const checkbox = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    if (policy === "nsfw") expect(checkbox).toBeNull();
    if (policy === "opt-out") await act(async () => checkbox!.click());
    document.body.append(container);
    onTestFinished(() => container.remove());
    const button = control("Join");
    button.focus();
    expect(document.activeElement).toBe(button);
    expect(button.tabIndex).toBe(0);
    expect(button.disabled).toBe(false);
    await act(async () => {
      button.click();
      button.click();
    });
    expect(button.disabled).toBe(true);
    await act(async () => button.click());
    // The title link must not interrupt a pending join.
    expect(control("r/ExampleSub").disabled).toBe(true);
    expect(container.textContent).not.toContain("Thanks for Joining!");
    expect(posts()).toEqual([
      { shareUsername: policy === "share", attemptId: expect.any(String) },
    ]);
    const click = request.mock.calls.find(
      ([url]) => url === "/api/statistics-event",
    );
    expect(requestBody(click?.[1])).toMatchObject({
      type: "join_click",
      eventId: posts()[0].attemptId,
    });
    await act(async () => confirm(await joined()));
    expect(container.textContent).toContain("Thanks for Joining!");
    expect(posts()).toHaveLength(1);
  },
);
it("16H allows a fresh Join after explicit rejection", async () => {
  vi.mocked(showToast).mockClear();
  let reject = true;
  request
    .mockResolvedValueOnce(reply("regular"))
    .mockImplementation(async (url) => {
      if (url !== "/api/subscribe") return Response.json({});
      return reject
        ? Response.json(
            { status: "error", message: "Rejected" },
            { status: 400 },
          )
        : joined();
    });
  await mount("regular");
  await act(async () => control("Join").click());
  expect(showToast).toHaveBeenCalledWith("Rejected");
  expect(container.textContent).not.toContain("Thanks for Joining!");
  reject = false;
  await act(async () => control("Join").click());
  expect(container.textContent).toContain("Thanks for Joining!");
  expect(posts()).toHaveLength(2);
  expect(posts()[1].attemptId).not.toBe(posts()[0].attemptId);
});

it.each(["regular", "tiny", "cta"])(
  "16I retains translated %s content until a valid refresh",
  async (height) => {
    const delay = height === "regular" ? 30000 : 60000;
    const label =
      height === "cta" ? "123 suscriptores" : "Unirse a r/ExampleSub";
    request
      .mockResolvedValueOnce(reply(height, 123, "init", "es"))
      .mockResolvedValueOnce(
        Response.json({ status: "error" }, { status: 503 }),
      )
      .mockResolvedValueOnce(reply(height, 154, "refresh", "en"))
      .mockResolvedValueOnce(reply(height, 168, "refresh", "de"));
    await mount(height);
    expect(container.textContent).toContain(label);
    await act(async () => vi.advanceTimersByTimeAsync(delay));
    expect(container.textContent).toContain(label);
    await act(async () => vi.advanceTimersByTimeAsync(delay * 2));
    expect(container.textContent).not.toContain(label);
    expect(container.textContent).toContain(
      height === "cta" ? "154 subscribers" : "Join r/ExampleSub",
    );
    expectCount(height, 154);
    // A successful poll must respect a non-default language too.
    await act(async () => vi.advanceTimersByTimeAsync(delay));
    if (height === "regular") expectCount(height, 168);
    else
      expect(
        container.querySelector("[data-subscriber-count]")?.textContent,
      ).toBe("168 Abonnenten");
    if (height !== "cta")
      expect(control("Join").textContent).toContain("r/ExampleSub beitreten");
  },
);
it.each(["regular", "tiny", "cta"])(
  "16I keeps the %s action without matchMedia across polls",
  async (height) => {
    vi.stubGlobal("matchMedia", undefined);
    request
      .mockResolvedValueOnce(reply(height))
      .mockResolvedValueOnce(reply(height, 154, "refresh"));
    await mount(height);
    const name = height === "cta" ? "Visit community" : "Join";
    const action = () =>
      Array.from(container.querySelectorAll("button")).find((el) =>
        el.textContent?.includes(name),
      );
    expect(action()?.disabled).toBe(false);
    await act(async () =>
      vi.advanceTimersByTimeAsync(height === "regular" ? 30000 : 60000),
    );
    expect(request.mock.calls[1]?.[0]).toBe("/api/refresh");
    expect(action()?.disabled).toBe(false);
    if (height === "regular") expectCount(height, 154);
    else expect(container.querySelector("[data-tiny-wide-layout]")).toBeNull();
  },
);
it("16I keeps a long regular title accessible at the minimum font size", async () => {
  document.body.append(container);
  onTestFinished(() => container.remove());
  const initial = await reply("regular").json();
  const title = "A very long community title with more text than can fit";
  initial.state.headerText = title;
  for (const key of ["clientWidth", "scrollWidth"] as const) {
    vi.spyOn(HTMLElement.prototype, key, "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.hasAttribute("data-subgoal-header-label")
        ? key === "clientWidth"
          ? 100
          : 600
        : 0;
    });
  }
  request.mockResolvedValueOnce(Response.json(initial));
  await mount("regular");
  const label = control(title).querySelector<HTMLElement>(
    "[data-subgoal-header-label]",
  );
  expect(label?.style.fontSize).toBe("12px");
  expect(label?.classList.contains("truncate")).toBe(true);
  expect(label?.textContent).toBe(title);
});
it.each(
  ["regular", "tiny", "cta"].flatMap(
    (height) =>
      [
        [height, "init"],
        [height, "refresh"],
      ] as const,
  ),
)("16I contains a %s view crash on %s", async (height, stage) => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const fail = (): never => {
    throw new Error("render fault");
  };
  const workflow = height === "regular" ? "goal_app" : "subscribe_only_app";
  request.mockImplementation(async (url) =>
    url === "/api/client-diagnostic"
      ? Response.json({})
      : reply(height, 123, url === "/api/refresh" ? "refresh" : "init"),
  );
  const breakView = () => {
    if (height === "regular")
      vi.spyOn(goalView, "GoalAppView").mockImplementation(fail);
    else vi.spyOn(compactView, "TinyActionLayout").mockImplementation(fail);
  };
  if (stage === "init") breakView();
  await act(async () => root.unmount());
  onTestFinished(() => setDiagnosticReporter(undefined));
  await act(async () => {
    root = mountClientRoot(
      container,
      height === "regular" ? App : SubscribeOnlyApp,
      workflow,
    );
  });
  if (stage === "refresh") {
    expectCount(height, 123);
    breakView();
    await act(async () =>
      vi.advanceTimersByTimeAsync(height === "regular" ? 30000 : 60000),
    );
  }
  expect(request.mock.calls.some(([url]) => url === "/api/" + stage)).toBe(
    true,
  );
  const reports = request.mock.calls
    .filter(([url]) => url === "/api/client-diagnostic")
    .map(([, init]) => requestBody(init));
  expect(reports).toContainEqual(
    expect.objectContaining({
      event: "client_render_failed",
      workflow,
      phase: "render",
    }),
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    getSubGoalPostMessages("en").loadError,
  );
  const events = error.mock.calls
    .flat()
    .filter((x) => String(x).includes("client_render_failed"));
  expect(events).toHaveLength(1);
  expect(String(events[0])).toContain(workflow);
});

it.each(["tiny", "cta"])(
  "16I wraps overflowing %s action labels while retaining both statistics",
  async (height) => {
    document.body.append(container);
    onTestFinished(() => container.remove());
    const body = await reply(height).json();
    body.state.ctaActivity = { kind: "posts", count: 42, period: "week" };
    if (height === "cta")
      body.state.afterSubscribeAction.buttonText =
        "Extremely long compact call to action requiring wrapping";
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.dataset.tinyWideLayout ? 650 : 0;
      },
    );
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.dataset.subscriptionButtonLabel ? 850 : 100;
      },
    );
    request.mockResolvedValueOnce(Response.json(body));
    await mount(height);
    const label = container.querySelector<HTMLElement>(
      "[data-subscription-button-label]",
    );
    expect(label?.style.whiteSpace).toBe("normal");
    expect(label?.style.overflowWrap).toBe("anywhere");
    expect(label?.textContent).toContain(
      height === "cta" ? body.state.afterSubscribeAction.buttonText : "Join",
    );
    expectCount(height, 123);
    expect(
      container.querySelector("[data-compact-activity]")?.textContent,
    ).toContain(height === "cta" ? "42" : "4");
  },
);

it("prevents overlapping refresh polls from regressing validated state", async () => {
  let resolveSlowRefresh!: (response: Response) => void;
  const slowRefresh = new Promise<Response>((resolve) => {
    resolveSlowRefresh = resolve;
  });
  request
    .mockResolvedValueOnce(reply("regular", 123))
    .mockImplementationOnce(() => slowRefresh)
    .mockResolvedValueOnce(reply("regular", 130, "refresh"));
  await mount("regular");
  expectCount("regular", 123);

  // First refresh starts and stays in flight; advancing another interval must not start a concurrent overlapping poll.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(request).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveSlowRefresh(reply("regular", 125, "refresh"));
    await Promise.resolve();
  });
  expectCount("regular", 125);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expectCount("regular", 130);
});

// Use the real retry loop and simulate a server that finishes after cancellation.
function delayedInit(
  height: string,
  delayMs: number,
  count = 123,
): typeof fetch {
  return (_, init) =>
    new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
      setTimeout(() => resolve(reply(height, count)), delayMs);
    });
}

it.each(["regular", "tiny", "cta"])(
  "loads a two-second %s init in one request",
  async (height) => {
    request.mockImplementation(delayedInit(height, 2_000));
    await mount(height);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expectCount(height, 123);
    expect(request).toHaveBeenCalledOnce();
  },
);

it.each(["startup", "recovery"])(
  "gives a slow retry time to finish during %s",
  async (phase) => {
    if (phase === "recovery") {
      request.mockResolvedValueOnce(
        Response.json(
          { status: "error", message: "bad request" },
          { status: 400 },
        ),
      );
    }
    request
      .mockImplementationOnce(delayedInit("tiny", 12_000, 99))
      .mockImplementation(delayedInit("tiny", 4_900, 154));
    await mount("tiny");
    if (phase === "recovery")
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
    const first = request.mock.calls.at(-1)?.[1]?.signal;
    await act(async () => vi.advanceTimersByTimeAsync(4_999));
    expect(first?.aborted).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(first?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(5_200));
    expectCount("tiny", 154);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expectCount("tiny", 154);
    expect(request).toHaveBeenCalledTimes(phase === "recovery" ? 3 : 2);
    const ids = request.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("X-SG-Event-ID"),
    );
    expect(ids[0]).toBeTruthy();
    expect(new Set(ids).size).toBe(1);
  },
);

it("ends a hanging init and bounded recovery with a manual retry", async () => {
  request.mockImplementation(delayedInit("tiny", 120_000));
  await mount("tiny");
  await act(async () => vi.advanceTimersByTimeAsync(10_500));
  expect(container.textContent).toContain(
    getSubGoalPostMessages("en").loadError,
  );
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(35_000));
  expect(container.querySelector("button")?.textContent).toBe("Try again");
  const attempts = request.mock.calls.length;
  expect(attempts).toBeGreaterThan(2);
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(request).toHaveBeenCalledTimes(attempts);
  expect(container.querySelector("button")?.textContent).toBe("Try again");
});
it.each(["regular", "short", "tiny", "cta"])(
  "starts one %s init before render and adopts it through Strict Mode",
  async (height) => {
    const compact = height === "tiny" || height === "cta";
    const finish = holdInit(undefined);
    await act(async () => root.unmount());
    onTestFinished(() => setDiagnosticReporter(undefined));
    const calls = () =>
      request.mock.calls.filter(([url]) => url === "/api/init");
    let beforeRender = 0;
    await act(async () => {
      root = mountClientRoot(
        container,
        compact ? SubscribeOnlyApp : App,
        compact ? "subscribe_only_app" : "goal_app",
      );
      beforeRender = calls().length;
      finish(reply(height));
    });
    expect(beforeRender).toBe(1);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.[1]?.headers).toMatchObject({
      "X-SG-Event-ID": expect.any(String),
      "X-SG-Goal-Display": "progressive",
      "X-SG-Tiny-Display": "wide",
      "X-SG-CTA-Display": "wide",
    });
    expect(
      control(height === "cta" ? "Visit community" : "Join").matches(
        ":disabled",
      ),
    ).toBe(false);
  },
);

it("aborts the adopted init on unmount without restarting it", async () => {
  await act(async () => root.unmount());
  onTestFinished(() => setDiagnosticReporter(undefined));
  holdInit(undefined);
  await act(async () => {
    root = mountClientRoot(container, App, "goal_app");
  });
  const calls = request.mock.calls.filter(([url]) => url === "/api/init");
  expect(calls).toHaveLength(1);
  const signal = calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await act(async () => root.unmount());
  expect(signal?.aborted).toBe(true);
});

it("recovers an early rejection with the same load event", async () => {
  await act(async () => root.unmount());
  onTestFinished(() => setDiagnosticReporter(undefined));
  const headers = vi
    .spyOn(analytics, "statisticsRequestHeaders")
    .mockImplementationOnce(() => {
      throw new Error("header failure");
    });
  const error = vi.spyOn(console, "error");
  request.mockImplementation(async (url) =>
    url === "/api/init" ? reply("regular") : Response.json({}),
  );
  await act(async () => {
    root = mountClientRoot(container, App, "goal_app");
    expect(headers).toHaveBeenCalledTimes(1);
  });
  expect(error.mock.calls.flat().join(" ")).toContain(
    "client_async_handler_failed",
  );
  expect(container.textContent).toContain(
    getSubGoalPostMessages("en").loadError,
  );
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  const init = request.mock.calls.filter(([url]) => url === "/api/init");
  expect(init).toHaveLength(1);
  expect(init[0]?.[1]?.headers).toMatchObject({
    "X-SG-Event-ID": headers.mock.calls[0]?.[0],
  });
  expectCount("regular", 123);
});
