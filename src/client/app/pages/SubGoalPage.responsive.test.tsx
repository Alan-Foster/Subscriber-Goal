// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  SubscribeOnlyState,
  SubscriberGoalState,
} from "../../../shared/types/api";

const hoisted = vi.hoisted(() => ({ isWide: false }));

vi.mock("@devvit/web/client", () => ({ showToast: vi.fn() }));

vi.mock("../../hooks/useWideViewport", () => ({
  useWideViewport: () => hoisted.isWide,
}));

import { apiRoutes } from "../../../shared/routes";
import { goalJourneyAnalytics } from "../../analytics/goalJourneyAnalytics";
import { SubGoalPage } from "./SubGoalPage";

const createState = (
  overrides: Partial<SubscribeOnlyState> = {},
): SubscribeOnlyState => ({
  colorTheme: "purple",
  postHeight: "tiny",
  promoSubreddit: "SubGoal",
  language: "en",
  afterSubscribeAction: { type: "disabled" },
  subscribed: false,
  authenticated: true,
  subreddit: {
    name: "ExampleSub",
    subscribers: 15_100,
    growth: { count: 3, period: "today" },
  },
  ...overrides,
});

const commonProps = {
  onSubscribe: vi.fn(),
  onVisitPromoSub: vi.fn(),
  isSubmitting: false,
  shareUsername: false,
  onShareUsernameChange: vi.fn(),
  notice: null,
  onAfterSubscribeNavigate: vi.fn(),
};

describe("SubGoalPage responsive tiny layout", () => {
  it("does not render subscriber data in a narrow viewport", () => {
    hoisted.isWide = false;

    const html = renderToStaticMarkup(
      <SubGoalPage state={createState()} {...commonProps} />,
    );

    expect(html).not.toContain("15.1k subscribers");
    expect(html).not.toContain("3 new today");
    expect(html).not.toContain("data-subscriber-count");
    expect(html).not.toContain("data-subscriber-growth");
    expect(html).not.toContain("data-tiny-wide-layout");
  });

  it("centers the action in a balanced grid with a themed, truncatable count", () => {
    hoisted.isWide = true;

    const html = renderToStaticMarkup(
      <SubGoalPage state={createState()} {...commonProps} />,
    );

    expect(html).toContain("15.1k subscribers");
    expect(html).toContain("3 new today");
    expect(html).toContain('data-tiny-wide-layout="true"');
    expect(html).toContain("grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]");
    expect(html).toContain("text-[color:var(--sg-text-secondary)]");
    expect(html).toContain("block truncate");
    expect(html).toContain('data-sg-theme="purple"');
  });

  it("shows the minimum weekly fallback instead of zero", () => {
    hoisted.isWide = true;

    const html = renderToStaticMarkup(
      <SubGoalPage
        state={createState({
          subreddit: {
            name: "ExampleSub",
            subscribers: 15_100,
            growth: { count: 1, period: "week" },
          },
        })}
        {...commonProps}
      />,
    );

    expect(html).toContain("1 new this week");
  });

  it("retains the count beside subscribed and follow-up actions", () => {
    hoisted.isWide = true;

    const subscribedHtml = renderToStaticMarkup(
      <SubGoalPage
        state={createState({ subscribed: true })}
        {...commonProps}
      />,
    );
    const followUpHtml = renderToStaticMarkup(
      <SubGoalPage
        state={createState({
          subscribed: true,
          ctaActivity: { kind: "posts", count: 1, period: "week" },
          afterSubscribeAction: {
            type: "link",
            buttonText: "Visit Website",
            url: "https://example.com/",
            colorTheme: "pink",
          },
        })}
        {...commonProps}
      />,
    );

    expect(subscribedHtml).toContain("15.1k subscribers");
    expect(subscribedHtml).toContain("Joined r/ExampleSub");
    expect(followUpHtml).toContain("15.1k subscribers");
    expect(followUpHtml).toContain("Visit Website");
    expect(followUpHtml).toContain("1 new post this week");
  });

  it("replaces subscriber growth with the configured CTA activity", () => {
    hoisted.isWide = true;
    const html = renderToStaticMarkup(
      <SubGoalPage
        state={createState({
          subscribed: true,
          ctaActivity: { kind: "clicks", count: 4, period: "week" },
          afterSubscribeAction: {
            type: "link",
            buttonText: "Visit Website",
            url: "https://example.com/",
            colorTheme: "blue",
          },
        })}
        {...commonProps}
      />,
    );
    expect(html).toContain("15.1k subscribers");
    expect(html).toContain("4 clicks this week");
    expect(html).not.toContain("3 new today");
  });
});

describe("subscribed classic action layouts", () => {
  const state: SubscriberGoalState = {
    goal: 500,
    recentSubscriber: null,
    completedTime: null,
    headerText: null,
    colorTheme: "red",
    postHeight: "regular",
    language: "en",
    subscribed: true,
    moderatorInstallPromoEligible: false,
    canViewStatistics: false,
    user: { id: "t2_user", username: "alice" },
    appSettings: { promoSubreddit: "SubGoal" },
    subreddit: {
      id: "t5_test",
      name: "ExampleSub",
      icon: "/icon.png",
      subscribers: 123,
      isNsfw: false,
    },
    afterSubscribeAction: {
      type: "top-post-day",
      buttonText: "Featured pick",
      colorTheme: "blue",
    },
  };
  it("reuses the regular column/desktop-row layout with the automatic action second", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <SubGoalPage {...commonProps} state={state} />,
    );
    const area = container.querySelector(
      '[data-subgoal-action-area="two-actions"]',
    )!;
    expect(area.className).toContain("flex-col");
    expect(area.className).toContain("sm:flex-row");
    expect(
      Array.from(area.querySelectorAll("button")).map(
        (button) => button.textContent,
      ),
    ).toEqual(["Featured pick", "View the Most Recent Post"]);
  });
  it("sends the goal's journey context with a Post-join click", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));
    const postJoin = vi
      .spyOn(goalJourneyAnalytics, "postJoinCtaActivated")
      .mockImplementation(() => {});
    const secondary = vi
      .spyOn(goalJourneyAnalytics, "afterSubscribeCtaActivated")
      .mockImplementation(() => {});
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(<SubGoalPage {...commonProps} state={state} />),
      );
      const button = Array.from(container.querySelectorAll("button")).find(
        ({ textContent }) => textContent === "View the Most Recent Post",
      );
      await act(async () => button!.click());
      expect(postJoin).toHaveBeenCalledExactlyOnceWith(
        {
          goalSize: "regular",
          entryState: "subscribed",
          hasFollowupCta: true,
        },
        "newest-post",
      );
      expect(secondary).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
  it.each([
    { first: 0, second: 1, name: "Secondary then Post-join" },
    { first: 1, second: 0, name: "Post-join then Secondary" },
  ])(
    "finishes one click before accepting the other button's: $name",
    async ({ first, second }) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const lookups: ((response: Response) => void)[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url.startsWith(apiRoutes.afterSubscribeTarget)
            ? new Promise<Response>((resolve) => lookups.push(resolve))
            : Promise.resolve(new Response("{}")),
        ),
      );
      const events: string[] = [];
      const methods = [
        ["afterSubscribeCtaActivated", "afterSubscribeCtaOpened"],
        ["postJoinCtaActivated", "postJoinCtaOpened"],
      ] as const;
      for (const method of methods.flat())
        vi.spyOn(goalJourneyAnalytics, method).mockImplementation(() => {
          events.push(method);
        });
      const navigate = vi.fn();
      const container = document.createElement("div");
      const root = createRoot(container);
      const click = async (index: number) => {
        const buttons = container.querySelectorAll<HTMLButtonElement>(
          "[data-subgoal-action-area] button",
        );
        await act(async () => buttons.item(index).click());
      };
      const finishLookup = () =>
        act(async () =>
          lookups.shift()!(
            new Response(
              JSON.stringify({
                target: {
                  url: "https://www.reddit.com/r/ExampleSub/comments/a",
                },
              }),
              { headers: { "content-type": "application/json" } },
            ),
          ),
        );
      try {
        await act(async () =>
          root.render(
            <SubGoalPage
              {...commonProps}
              onAfterSubscribeNavigate={navigate}
              state={state}
            />,
          ),
        );
        await click(first);
        await click(second);
        expect(events).toEqual([methods[first]![0]]);
        await finishLookup();
        expect(events).toEqual([...methods[first]!]);
        expect(navigate).toHaveBeenCalledOnce();

        await click(second);
        await finishLookup();
        expect(events).toEqual([...methods[first]!, ...methods[second]!]);
        expect(navigate).toHaveBeenCalledTimes(2);
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    },
  );
  it("keeps short mobile configured-only while exposing the pair in its desktop branch", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <SubGoalPage
        {...commonProps}
        state={{ ...state, postHeight: "short" }}
      />,
    );
    const desktop = container.querySelector(
      '[data-subgoal-action-area="two-actions"]',
    )!;
    expect(desktop.parentElement?.className).toBe("hidden sm:flex");
    const mobile = container.querySelector(".sm\\:hidden")!;
    expect(
      Array.from(mobile.querySelectorAll("button")).map(
        (button) => button.textContent,
      ),
    ).toEqual(["Featured pick"]);
    expect(desktop.textContent).toContain("View the Most Recent Post");
  });
  it.each([false, true])("keeps Tiny configured-only (wide=%s)", (isWide) => {
    hoisted.isWide = isWide;
    const html = renderToStaticMarkup(
      <SubGoalPage
        {...commonProps}
        state={createState({
          subscribed: true,
          afterSubscribeAction: state.afterSubscribeAction,
        })}
      />,
    );
    expect(html).toContain("Featured pick");
    expect(html).not.toContain("View the Most Recent Post");
    expect(html).not.toContain('data-subgoal-action-area="two-actions"');
  });
});
