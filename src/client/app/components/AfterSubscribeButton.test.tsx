// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AfterSubscribeAction,
  DynamicAfterSubscribeActionType,
} from "../../../shared/afterSubscribeAction";
import { apiRoutes } from "../../../shared/routes";

const hoisted = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock("@devvit/web/client", () => ({ showToast: hoisted.showToast }));

import * as statisticsAnalytics from "../../analytics/statisticsAnalytics";
import { goalJourneyAnalytics } from "../../analytics/goalJourneyAnalytics";
import type { GoalJourneyContext } from "../../../shared/goalJourneyAnalytics";
import { AfterSubscribeButton } from "./AfterSubscribeButton";
import { installClientDiagnosticReporter } from "../../utils/clientDiagnosticReporter";

type ActionableAction = Exclude<AfterSubscribeAction, { type: "disabled" }>;

describe("AfterSubscribeButton", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onNavigate = vi.fn();

  const renderButton = async (
    action: ActionableAction,
    language: "en" | "es" = "en",
    trackClicks = false,
    automaticAction?: DynamicAfterSubscribeActionType | "link",
    analyticsContext?: GoalJourneyContext,
  ) => {
    await act(async () => {
      root.render(
        <AfterSubscribeButton
          action={action}
          language={language}
          onNavigate={onNavigate}
          trackClicks={trackClicks}
          {...(automaticAction ? { automaticAction } : {})}
          {...(analyticsContext ? { analyticsContext } : {})}
        />,
      );
    });
  };

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("navigates persisted HTTPS links without calling the dynamic endpoint", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await renderButton({
      type: "link",
      buttonText: "Read the Wiki",
      url: "https://www.reddit.com/r/ExampleSub/wiki/index/",
      colorTheme: "pink",
    });

    await act(async () => {
      container
        .querySelector("button")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onNavigate).toHaveBeenCalledWith(
      "https://www.reddit.com/r/ExampleSub/wiki/index/",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      apiRoutes.statisticsEvent,
      expect.objectContaining({ method: "POST", keepalive: true }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      apiRoutes.afterSubscribeTarget,
      expect.anything(),
    );
  });

  it("records every tracked direct-link activation without delaying navigation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    await renderButton(
      {
        type: "link",
        buttonText: "Join the Discord",
        url: "https://discord.gg/example",
        colorTheme: "blue",
      },
      "en",
      true,
    );

    await act(async () => {
      const button = container.querySelector("button");
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(
      fetchMock.mock.calls.filter(([route]) => route === apiRoutes.ctaClick),
    ).toHaveLength(2);
    expect(
      fetchMock.mock.calls.filter(
        ([route]) => route === apiRoutes.statisticsEvent,
      ),
    ).toHaveLength(2);
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it("reuses the Statistics visitor identifier for public activity without waiting for recording", async () => {
    const visitor = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    window.localStorage.setItem(
      "subscriber-goal:statistics-visitor-v1",
      visitor,
    );
    const fetchMock = vi.fn((url: string) =>
      url === apiRoutes.ctaClick
        ? new Promise<Response>(() => {})
        : Promise.resolve({ ok: true }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await renderButton(
      {
        type: "link",
        buttonText: "Visit",
        url: "https://example.com",
        colorTheme: "blue",
      },
      "en",
      true,
    );
    await act(async () => container.querySelector("button")?.click());
    expect(fetchMock).toHaveBeenCalledWith(
      apiRoutes.ctaClick,
      expect.objectContaining({
        method: "POST",
        keepalive: true,
        headers: { "X-SG-Visitor-ID": visitor },
      }),
    );
    expect(onNavigate).toHaveBeenCalledWith("https://example.com");
  });

  it.each(["network", "http", "synchronous_fetch", "visitor_id", "crypto"])(
    "navigates even when tracking fails during %s",
    async (failure) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      if (failure === "visitor_id")
        vi.spyOn(
          statisticsAnalytics,
          "statisticsRequestHeaders",
        ).mockImplementation(() => {
          throw new Error("visitor unavailable");
        });
      if (failure === "crypto") {
        window.localStorage.clear();
        vi.stubGlobal("crypto", {});
      }
      const fetchMock = vi.fn((url: string) => {
        if (failure === "synchronous_fetch") throw new Error("fetch failed");
        if (url === apiRoutes.ctaClick && failure === "network")
          return Promise.reject(new Error("offline"));
        return Promise.resolve({
          ok: failure !== "http",
          status: failure === "http" ? 503 : 200,
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      await renderButton(
        {
          type: "link",
          buttonText: "Visit",
          url: "https://example.com",
          colorTheme: "blue",
        },
        "en",
        true,
      );
      await act(async () => container.querySelector("button")?.click());
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith("https://example.com");
      expect(hoisted.showToast).not.toHaveBeenCalled();
    },
  );

  it("reports a failed click record to the server once, without the destination (R-W2-01)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve({
        ok: url !== apiRoutes.ctaClick,
        status: url === apiRoutes.ctaClick ? 503 : 204,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const uninstall = installClientDiagnosticReporter();
    try {
      await renderButton(
        {
          type: "link",
          buttonText: "Join the Discord",
          url: "https://discord.gg/private-invite",
          colorTheme: "blue",
        },
        "en",
        true,
      );
      await act(async () => {
        container.querySelector("button")?.click();
        container.querySelector("button")?.click();
      });
    } finally {
      uninstall();
    }

    expect(onNavigate).toHaveBeenCalledTimes(2);
    const reports = fetchMock.mock.calls.filter(
      ([url]) => url === apiRoutes.clientDiagnostic,
    ) as unknown as [string, RequestInit][];
    expect(reports.map(([, init]) => JSON.parse(init.body as string))).toEqual([
      {
        level: "warn",
        event: "cta_click_tracking_failed",
        workflow: "after_subscribe_cta",
        phase: "http_error",
        status: 503,
      },
    ]);
    expect(JSON.stringify(reports)).not.toContain("private-invite");
  });

  it("resolves a dynamic target once, disables while loading, and navigates to it", async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await renderButton({
      type: "top-post-day",
      buttonText: "View the Top Post Today",
      colorTheme: "blue",
    });

    await act(async () => {
      const button = container.querySelector("button");
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(
      apiRoutes.afterSubscribeTarget,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(
      container.querySelector('[data-subscription-button-mode="submitting"]'),
    ).not.toBeNull();

    await act(async () => {
      resolveFetch(
        new Response(
          JSON.stringify({
            target: {
              url: "https://www.reddit.com/r/ExampleSub/comments/top",
              permalink: "/r/ExampleSub/comments/top",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    expect(onNavigate).toHaveBeenCalledWith({
      url: "https://www.reddit.com/r/ExampleSub/comments/top",
      permalink: "/r/ExampleSub/comments/top",
    });
    expect(container.querySelector("button")?.disabled).toBe(false);
    expect(
      container.querySelector('[data-subscription-button-mode="link"]'),
    ).not.toBeNull();
  });

  it("shows the localized unavailable message for an empty listing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "error",
            message: "No post is currently available.",
            messageKey: "afterJoin.dynamicPostUnavailable",
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    await renderButton(
      {
        type: "newest-post",
        buttonText: "Ver la publicación más reciente",
        colorTheme: "red",
      },
      "es",
    );

    await act(async () => {
      container
        .querySelector("button")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(hoisted.showToast).toHaveBeenCalledWith(
      "No hay ninguna publicación disponible.",
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(container.querySelector("button")?.disabled).toBe(false);
  });

  it("shows a localized error and restores the button after a request failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await renderButton({
      type: "newest-post",
      buttonText: "View the Most Recent Post Today",
      colorTheme: "green",
    });

    await act(async () => {
      container
        .querySelector("button")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(hoisted.showToast).toHaveBeenCalledWith(
      "The post could not be opened right now.",
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(container.querySelector("button")?.disabled).toBe(false);
  });

  const spyOnJourneys = () => ({
    secondary: [
      vi.spyOn(goalJourneyAnalytics, "afterSubscribeCtaActivated"),
      vi.spyOn(goalJourneyAnalytics, "afterSubscribeCtaOpened"),
      vi.spyOn(goalJourneyAnalytics, "afterSubscribeCtaFailed"),
    ].map((spy) => spy.mockImplementation(() => {})),
    postJoin: [
      vi.spyOn(goalJourneyAnalytics, "postJoinCtaActivated"),
      vi.spyOn(goalJourneyAnalytics, "postJoinCtaOpened"),
      vi.spyOn(goalJourneyAnalytics, "postJoinCtaFailed"),
    ].map((spy) => spy.mockImplementation(() => {})),
  });
  const journeyContext: GoalJourneyContext = {
    goalSize: "regular",
    entryState: "subscribed",
    hasFollowupCta: true,
  };
  const statisticsTypes = (fetchMock: { mock: { calls: unknown[][] } }) =>
    fetchMock.mock.calls
      .filter(([url]) => url === apiRoutes.statisticsEvent)
      .map(
        ([, init]) =>
          (JSON.parse((init as RequestInit).body as string) as { type: string })
            .type,
      );

  it.each([
    ["success", "opened", "success"],
    ["fallback", "opened", "fallback_create_post"],
    ["unavailable", "failed", "target_unavailable"],
    ["failure", "failed", "target_error"],
  ] as const)(
    "tracks Post-join %s separately from the configured button",
    async (outcome, event, result) => {
      const journeys = spyOnJourneys();
      const fetchMock = vi.fn(async (url: string) => {
        if (url === apiRoutes.statisticsEvent)
          return new Response(JSON.stringify({ status: "ok" }));
        if (outcome === "failure") throw new Error("offline");
        return new Response(
          JSON.stringify(
            outcome === "unavailable"
              ? { status: "error" }
              : {
                  target: {
                    url: "https://www.reddit.com/r/ExampleSub/comments/recent",
                  },
                  ...(outcome === "fallback"
                    ? { fallbackAction: "create-post" }
                    : {}),
                },
          ),
          {
            status: outcome === "unavailable" ? 404 : 200,
            headers: { "content-type": "application/json" },
          },
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      await renderButton(
        { type: "newest-post", buttonText: "Recent", colorTheme: "green" },
        "en",
        true,
        "newest-post",
        journeyContext,
      );
      expect(fetchMock).not.toHaveBeenCalled();
      await act(async () => {
        container.querySelector("button")?.click();
        container.querySelector("button")?.click();
      });

      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        apiRoutes.statisticsEvent,
        apiRoutes.afterSubscribeTarget + "?automaticAction=newest-post",
      ]);
      expect(statisticsTypes(fetchMock)).toEqual(["post_join_click"]);
      for (const spy of journeys.secondary) expect(spy).not.toHaveBeenCalled();
      const [activated, opened, failed] = journeys.postJoin;
      expect(activated).toHaveBeenCalledExactlyOnceWith(
        journeyContext,
        "newest-post",
      );
      const [ended, notEnded] =
        event === "opened" ? [opened, failed] : [failed, opened];
      expect(ended).toHaveBeenCalledExactlyOnceWith(
        journeyContext,
        "newest-post",
        result,
      );
      expect(notEnded).not.toHaveBeenCalled();
      expect(onNavigate).toHaveBeenCalledTimes(event === "opened" ? 1 : 0);
    },
  );

  it("tracks a Post-join create-post link without public link activity", async () => {
    const journeys = spyOnJourneys();
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const url = "https://www.reddit.com/r/ExampleSub/submit/";
    await renderButton(
      { type: "link", buttonText: "Create", url, colorTheme: "green" },
      "en",
      true,
      "link",
      journeyContext,
    );
    const clock = vi.spyOn(performance, "now").mockReturnValue(5_000);
    await act(async () => {
      container.querySelector("button")?.click();
      container.querySelector("button")?.click();
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(statisticsTypes(fetchMock)).toEqual(["post_join_click"]);
    expect(journeys.postJoin[1]).toHaveBeenCalledExactlyOnceWith(
      journeyContext,
      "link",
      "success",
    );
    for (const spy of journeys.secondary) expect(spy).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(url);

    clock.mockReturnValue(6_000);
    await act(async () => container.querySelector("button")?.click());
    expect(statisticsTypes(fetchMock)).toEqual([
      "post_join_click",
      "post_join_click",
    ]);
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["create-post", "fallback_create_post"],
    ["newest-post", "success"],
  ])(
    "records a configured button's %s fallback as %s",
    async (fallbackAction, result) => {
      const journeys = spyOnJourneys();
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              target: { url: "https://www.reddit.com/r/ExampleSub/submit/" },
              fallbackAction,
            }),
            { headers: { "content-type": "application/json" } },
          ),
      );
      vi.stubGlobal("fetch", fetchMock);
      await renderButton(
        { type: "top-post-day", buttonText: "Top", colorTheme: "blue" },
        "en",
        false,
        undefined,
        journeyContext,
      );
      await act(async () => container.querySelector("button")?.click());

      expect(statisticsTypes(fetchMock)).toEqual(["cta_click"]);
      expect(journeys.secondary[1]).toHaveBeenCalledExactlyOnceWith(
        journeyContext,
        "top-post-day",
        result,
      );
      for (const spy of journeys.postJoin) expect(spy).not.toHaveBeenCalled();
    },
  );

  it.each(["success", "failure"] as const)(
    "preserves configured dynamic %s tracking",
    async (outcome) => {
      const activated = vi
        .spyOn(goalJourneyAnalytics, "afterSubscribeCtaActivated")
        .mockImplementation(() => {});
      const opened = vi
        .spyOn(goalJourneyAnalytics, "afterSubscribeCtaOpened")
        .mockImplementation(() => {});
      const failed = vi
        .spyOn(goalJourneyAnalytics, "afterSubscribeCtaFailed")
        .mockImplementation(() => {});
      const fetchMock = vi.fn(
        async (url: string) =>
          new Response(
            JSON.stringify(
              url === apiRoutes.statisticsEvent
                ? { status: "ok" }
                : outcome === "success"
                  ? { target: { url: "https://example.com/post" } }
                  : { status: "error" },
            ),
            {
              status:
                outcome === "failure" && url !== apiRoutes.statisticsEvent
                  ? 404
                  : 200,
              headers: { "content-type": "application/json" },
            },
          ),
      );
      vi.stubGlobal("fetch", fetchMock);
      await renderButton(
        { type: "newest-post", buttonText: "Recent", colorTheme: "green" },
        "en",
        false,
        undefined,
        { goalSize: "regular", entryState: "subscribed", hasFollowupCta: true },
      );
      await act(async () => container.querySelector("button")?.click());
      expect(fetchMock).toHaveBeenCalledWith(
        apiRoutes.statisticsEvent,
        expect.objectContaining({ method: "POST" }),
      );
      expect(activated).toHaveBeenCalledOnce();
      expect(opened).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
      expect(failed).toHaveBeenCalledTimes(outcome === "failure" ? 1 : 0);
    },
  );

  it.each([
    ["newest-post", "View the Most Recent Post"],
    ["create-post", "Create a New Post"],
  ])(
    "announces %s before navigating to the fallback destination",
    async (fallbackAction, label) => {
      const target = { url: "https://www.reddit.com/r/ExampleSub/submit/" };
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ target, fallbackAction }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      await renderButton({
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "blue",
      });
      await act(async () => container.querySelector("button")?.click());
      expect(hoisted.showToast).toHaveBeenCalledWith(label);
      expect(onNavigate).toHaveBeenCalledWith(target);
      expect(hoisted.showToast.mock.invocationCallOrder[0]).toBeLessThan(
        onNavigate.mock.invocationCallOrder[0]!,
      );
    },
  );

  it("does not navigate when a successful response has a malformed target", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ target: { url: "not a URL" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await renderButton({
      type: "top-post-day",
      buttonText: "View the Top Post Today",
      colorTheme: "blue",
    });

    await act(async () => {
      container
        .querySelector("button")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(hoisted.showToast).toHaveBeenCalledWith(
      "The post could not be opened right now.",
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(container.querySelector("button")?.disabled).toBe(false);
  });
});
