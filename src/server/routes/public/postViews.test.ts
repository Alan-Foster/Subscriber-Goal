import { storeSubscriptionAttemptReceipt } from "../../data/subscriptionAttempt";
import {
  blacklistLastKnownKey,
  refreshSubredditBlacklist,
} from "../../utils/subredditBlacklist";
import {
  initializeLegacyAfterSubscribeActionMigration,
  processLegacyAfterSubscribeActionMigrationBatch,
} from "../../data/legacyAfterSubscribeActionMigration";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../../testing/faultHarness";
import { resetDiagnosticOnceKeys } from "../../../shared/diagnostics";
import { diagnosticLines } from "../../testing/diagnosticLines";
import {
  getUtcDayStartMs,
  subscriberDailyStatsKey,
} from "../../data/subscriberDailyStats";
import {
  ensureSavedSubredditDisplayName,
  subredditDisplayNameKey,
} from "../../data/subredditDisplayNameData";
import type { RedisClient } from "../../types";
import { buildCtaOnlyState } from "./state";
import { getSubGoalData } from "../../data/subGoalData";
import { subscriberStatusByUserIdKey } from "../../data/subscriberStatsKeys";
import { registerAfterSubscribeTargetRoutes } from "./afterSubscribeTarget";
import { registerInitRoutes } from "./init";
import { registerRefreshRoutes } from "./refresh";
import { userActionTimingLogger } from "../../utils/requestErrorBoundary";

const sdk = vi.hoisted(() => ({
  cache: vi.fn(async (load: () => Promise<unknown>) => load()),
  context: {
    postId: "t3_view",
    userId: "t2_view",
    subredditName: "ExampleSub",
  },
  reddit: {
    getTopPosts: vi.fn(),
    getWikiPage: vi.fn(),
    getCurrentUser: vi.fn(),
    getCurrentUsername: vi.fn(),
    getSubredditStyles: vi.fn(),
    getCurrentSubreddit: vi.fn(),
  },
}));
vi.mock("@devvit/web/server", async () => ({
  ...sdk,
  redis: new (await import("../../testing/faultHarness")).FakeRedisImpl(),
  cache: sdk.cache,
}));
import { reddit, redis } from "@devvit/web/server";
import {
  getSavedSubredditIcon,
  refreshSubredditIcon,
  savedIconKey,
} from "../../utils/subredditIcon";
const store = redis as unknown as FakeRedisImpl;
const app = express();
app.use(userActionTimingLogger);
registerInitRoutes(app);
registerAfterSubscribeTargetRoutes(app);
registerRefreshRoutes(app);
async function read(
  route: string,
  eventId?: string,
  buttonOnly: boolean | "wide" = false,
  tiny?: "button-only" | "wide",
  progressive = false,
) {
  const server = app.listen(0);
  try {
    const response = await fetch(
      "http://localhost:" +
        (server.address() as AddressInfo).port +
        "/api/" +
        route,
      {
        headers: {
          ...(eventId ? { "X-SG-Event-ID": eventId } : {}),
          ...(progressive ? { "X-SG-Goal-Display": "progressive" } : {}),
          ...(tiny ? { "X-SG-Tiny-Display": tiny } : {}),
          ...(buttonOnly
            ? {
                "X-SG-CTA-Display":
                  buttonOnly === "wide" ? "wide" : "button-only",
              }
            : {}),
        },
      },
    );
    return {
      timing: response.headers.get("Server-Timing"),
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  } finally {
    server.close();
  }
}
beforeEach(async () => {
  vi.resetAllMocks();
  sdk.cache.mockImplementation(async (load: () => Promise<unknown>) => load());
  store.zsets.clear();
  store.hashes.clear();
  store.strings.clear();
  sdk.reddit.getCurrentSubreddit.mockResolvedValue({
    id: "t5_example",
    name: "ExampleSub",
    numberOfSubscribers: 123,
    nsfw: false,
  });
  sdk.reddit.getCurrentUser.mockResolvedValue(undefined);
  sdk.reddit.getCurrentUsername.mockResolvedValue("Reader");
  sdk.reddit.getSubredditStyles.mockResolvedValue({ icon: "/verified.png" });
  await store.hSet("subscriber_goals", {
    t3_view_goal: "250",
    t3_view_language: "en",
  });
});
afterEach(() => vi.restoreAllMocks());
const iconKey = savedIconKey("t5_example");
const refreshIcon = (budget = 10000) =>
  refreshSubredditIcon(reddit, redis, "t5_example", Date.now() + budget);
const readIcon = () => getSavedSubredditIcon(redis, { id: "t5_example" });

it("saves the icon on overlapping runs, skips fresh data and expires a stale entry", async () => {
  await Promise.all([refreshIcon(), refreshIcon()]);
  expect(await readIcon()).toBe("/verified.png");
  sdk.reddit.getSubredditStyles.mockClear();
  expect(await refreshIcon()).toEqual({ status: "idle" });
  expect(sdk.reddit.getSubredditStyles).not.toHaveBeenCalled();
  const expiry = store.strings.get(iconKey)?.expiresAt;
  expect(expiry).toBeGreaterThan(Date.now());
  vi.spyOn(Date, "now").mockReturnValue(expiry! + 1);
  expect(await readIcon()).toBe("/reddit_temp_logo.jpg");
});

it("keeps a stale icon through failed writes and styles errors, then refreshes it", async () => {
  await store.set(
    iconKey,
    JSON.stringify({ checkedAt: Date.now() - 3600001, icon: "/old.png" }),
  );
  sdk.reddit.getSubredditStyles.mockRejectedValueOnce(failure);
  await expect(refreshIcon()).rejects.toThrow(failure);
  expect(await readIcon()).toBe("/old.png");
  vi.spyOn(store, "set").mockRejectedValueOnce(failure);
  await expect(refreshIcon()).rejects.toThrow(failure);
  expect(await readIcon()).toBe("/old.png");
  expect(await refreshIcon()).toMatchObject({ status: "acted" });
  expect(await readIcon()).toBe("/verified.png");
});

it("bounds stalled reads and styles and skips work without enough cron budget", async () => {
  vi.useFakeTimers();
  try {
    expect(await refreshIcon(100)).toEqual({
      status: "skipped",
      reason: "budget_exhausted",
    });
    expect(sdk.reddit.getSubredditStyles).not.toHaveBeenCalled();
    vi.spyOn(store, "get").mockReturnValueOnce(new Promise(() => {}));
    const pending = readIcon();
    await vi.advanceTimersByTimeAsync(250);
    expect(await pending).toBe("/reddit_temp_logo.jpg");
    sdk.reddit.getSubredditStyles.mockReturnValueOnce(new Promise(() => {}));
    const timed = expect(refreshIcon()).rejects.toThrow(
      "Icon styles timed out",
    );
    await vi.advanceTimersByTimeAsync(2000);
    await timed;
    expect(await store.get(iconKey)).toBeUndefined();
    expect(await refreshIcon()).toMatchObject({ status: "acted" });
  } finally {
    vi.useRealTimers();
  }
});

it("repairs malformed icon data and caches the absence of an icon", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await store.set(iconKey, "bad json");
  expect(await readIcon()).toBe("/reddit_temp_logo.jpg");
  expect(diagnosticLines(warn, "subreddit_icon_failed")).toHaveLength(0);
  expect(await readIcon()).toBe("/reddit_temp_logo.jpg");
  sdk.reddit.getSubredditStyles.mockResolvedValueOnce({});
  expect(await refreshIcon()).toMatchObject({
    status: "acted",
    detail: "fallback",
  });
  expect(await refreshIcon()).toMatchObject({ status: "idle" });
  expect(diagnosticLines(warn, "subreddit_icon_failed")).toMatchObject([
    { reason: "invalid_record" },
  ]);
  expect(sdk.reddit.getSubredditStyles).toHaveBeenCalledTimes(1);
});

it.each(["init", "refresh"])(
  "13A %s reads an actionless legacy goal and optional identity",
  async (route) => {
    if (route === "init") {
      await refreshIcon();
      sdk.reddit.getSubredditStyles.mockClear();
    }
    expect(await read(route)).toMatchObject({
      status: 200,
      body: {
        state: {
          goal: 250,
          user: { username: "Reader" },
          subreddit: { icon: "/verified.png", subscribers: 123 },
          afterSubscribeAction: expect.any(Object),
        },
      },
    });
    expect(sdk.reddit.getSubredditStyles).toHaveBeenCalledTimes(
      route === "init" ? 0 : 1,
    );
  },
);
it.each(["tiny", "cta"])(
  "13A %s renders the saved compact post",
  async (height) => {
    const get = vi.spyOn(store, "get");
    await store.hSet("subscriber_goals", {
      t3_view_goal: "0",
      t3_view_post_height: height,
      t3_view_post_kind:
        height === "tiny" ? "subscribe-only-v1" : "cta-only-v1",
    });
    expect(await read("init")).toMatchObject({
      status: 200,
      body: { state: { postHeight: height, subreddit: { subscribers: 123 } } },
    });
    expect(get).not.toHaveBeenCalledWith(iconKey);
    expect(sdk.reddit.getSubredditStyles).not.toHaveBeenCalled();
  },
);
it("13A saves a verified absent default", async () => {
  const data = new FakeRedisImpl();
  await ensureSavedSubredditDisplayName(
    data as unknown as RedisClient,
    "ExampleSub",
  );
  expect(await data.get(subredditDisplayNameKey)).toBe("ExampleSub");
});
it("uses the bundled icon on a cold init without fetching styles", async () => {
  expect(await read("init")).toMatchObject({
    status: 200,
    body: { state: { subreddit: { icon: "/reddit_temp_logo.jpg" } } },
  });
  expect(sdk.reddit.getSubredditStyles).not.toHaveBeenCalled();
});

it("prefers a settings icon over saved styles", async () => {
  await refreshIcon();
  sdk.reddit.getSubredditStyles.mockClear();
  sdk.reddit.getCurrentSubreddit.mockResolvedValueOnce({
    id: "t5_example",
    name: "ExampleSub",
    numberOfSubscribers: 123,
    nsfw: false,
    settings: { communityIcon: "/settings.png" },
  });
  expect(await read("init")).toMatchObject({
    status: 200,
    body: { state: { subreddit: { icon: "/settings.png" } } },
  });
  expect(sdk.reddit.getSubredditStyles).not.toHaveBeenCalled();
});

const failure = new Error("13 INTERNAL: upstream unavailable");
it.each(["init", "refresh"])(
  "13A %s survives unavailable styles and recovers",
  async (route) => {
    const warn = vi.spyOn(console, "warn");
    if (route === "init") {
      await refreshIcon();
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (key) => {
        if (key === iconKey) throw failure;
        return get(key);
      });
    } else sdk.reddit.getSubredditStyles.mockRejectedValueOnce(failure);
    expect(await read(route)).toMatchObject(
      route === "refresh"
        ? { status: 503 }
        : {
            status: 200,
            body: {
              state: {
                goal: 250,
                subreddit: { icon: "/reddit_temp_logo.jpg" },
              },
            },
          },
    );
    if (route === "init")
      expect(warn.mock.calls.flat().join(" ")).toContain(
        "subreddit_icon_failed",
      );
    if (route === "init") vi.mocked(store.get).mockRestore();
    expect(await read(route)).toMatchObject({
      body: { state: { subreddit: { icon: "/verified.png" } } },
    });
  },
);
it.each(["init", "refresh"])(
  "13A %s denies privileges after both identity reads fail",
  async (route) => {
    const warn = vi.spyOn(console, "warn");
    sdk.reddit.getCurrentUser.mockRejectedValue(failure);
    sdk.reddit.getCurrentUsername.mockRejectedValueOnce(failure);
    expect(await read(route)).toMatchObject(
      route === "refresh"
        ? { status: 503 }
        : {
            status: 200,
            body: {
              state: {
                authenticated: true,
                user: null,
                subscribed: false,
                canViewStatistics: false,
                moderatorInstallPromoEligible: false,
              },
            },
          },
    );
    expect(warn.mock.calls.flat().join(" ")).toContain(
      "username_lookup_failed",
    );
    expect(await read(route)).toMatchObject({
      body: { state: { user: { username: "Reader" } } },
    });
  },
);
it.each(["init", "refresh"])(
  "13A %s distinguishes required read failure from missing data",
  async (route) => {
    const error = vi.spyOn(console, "error");
    vi.spyOn(store, "hMGet").mockRejectedValueOnce(failure);
    expect(await read(route)).toMatchObject({
      status: 503,
      body: { status: "error" },
    });
    expect(await read(route)).toMatchObject({
      status: 200,
      body: { state: { goal: 250 } },
    });
    const failures = error.mock.calls
      .flat()
      .filter((line) => String(line).includes("api_request_failed"));
    expect(failures).toHaveLength(1);
    expect(
      JSON.parse(String(failures[0]).replace("[diagnostic] ", "")),
    ).toMatchObject({
      event: "api_request_failed",
      workflow: route,
      route: "/api/" + route,
      postId: "t3_view",
      status: 503,
    });
  },
);
it.each(["tiny", "cta"])(
  "13A %s omits unavailable activity without inventing a count",
  async (height) => {
    await store.hSet("subscriber_goals", {
      t3_view_goal: "0",
      t3_view_post_height: height,
      t3_view_post_kind:
        height === "tiny" ? "subscribe-only-v1" : "cta-only-v1",
    });
    const warn = vi.spyOn(console, "warn");
    for (const route of ["init", "refresh"]) {
      vi.spyOn(store, "zCard").mockRejectedValueOnce(failure);
      const result = await read(route);
      if (route === "refresh") {
        expect(result.status).toBe(503);
      } else {
        expect(result).toMatchObject({
          status: 200,
          body: {
            state: { postHeight: height, subreddit: { subscribers: 123 } },
          },
        });
        expect(result.body.state).not.toHaveProperty("ctaActivity");
      }
      expect(warn.mock.calls.flat().join(" ")).toContain(
        "cta_activity_lookup_failed",
      );
      expect(await read(route)).toMatchObject({
        body: { state: { ctaActivity: { kind: "posts" } } },
      });
    }
  },
);
it("13A exposes successful GET refresh timing without body changes", async () => {
  const result = await read("refresh");
  expect(result.body).toMatchObject({ type: "refresh", state: { goal: 250 } });
  expect(result.timing).toMatch(/total;dur=\d+/);
});
it("13A never replaces a custom name saved during initialization", async () => {
  const data = new FakeRedisImpl();
  vi.spyOn(data, "get").mockImplementationOnce(async (key) => {
    await data.set(key, "Custom");
    return undefined;
  });
  const client = data as unknown as RedisClient;
  await ensureSavedSubredditDisplayName(client, "Default");
  await ensureSavedSubredditDisplayName(client, "Default");
  expect(await data.get(subredditDisplayNameKey)).toBe("Custom");
});
it("13A preserves a saved name across an unreadable lookup", async () => {
  const data = new FakeRedisImpl();
  await data.set(subredditDisplayNameKey, "Custom");
  vi.spyOn(data, "get").mockRejectedValueOnce(failure);
  await expect(
    ensureSavedSubredditDisplayName(data as unknown as RedisClient, "Default"),
  ).rejects.toThrow(failure);
  expect(await data.get(subredditDisplayNameKey)).toBe("Custom");
});

it("13A samples successful refresh diagnostics without sampling failures", async () => {
  const info = vi.spyOn(console, "info");
  const error = vi.spyOn(console, "error");
  vi.spyOn(Math, "random").mockReturnValue(0);
  await read("refresh");
  expect(info.mock.calls.flat().join(" ")).toMatch(
    /refresh_served.*"postKind":"regular".*"ms":\d+/,
  );
  info.mockClear();
  vi.spyOn(Math, "random").mockReturnValue(0.9);
  await read("refresh");
  expect(info.mock.calls.flat().join(" ")).not.toContain("refresh_served");
  vi.spyOn(store, "hMGet").mockRejectedValueOnce(failure);
  expect((await read("refresh")).status).toBe(503);
  expect(error.mock.calls.flat().join(" ")).toContain("api_request_failed");
});
it("13A serves actionless posts after upgrade without changing another post", async () => {
  const sub = { name: "ExampleSub", type: "public" };
  await store.hSet("subscriber_goals", {
    t3_other_goal: "500",
    t3_other_after_subscribe_preset: "discord",
    t3_view_subreddit_display_name: "EXAMPLEsub",
  });
  await initializeLegacyAfterSubscribeActionMigration(redis, ["t3_view"], sub);
  const summary = await processLegacyAfterSubscribeActionMigrationBatch(
    redis,
    sub,
  );
  expect(summary.convertedActionless).toBe(1);
  const before = await store.hGetAll("subscriber_goals");
  expect(before.t3_view_after_subscribe_preset).toBe("top-post-day");
  for (const route of ["init", "refresh"]) {
    expect(await read(route)).toMatchObject({
      status: 200,
      body: {
        state: {
          goal: 250,
          subreddit: { name: "EXAMPLEsub" },
          afterSubscribeAction: { type: "top-post-day" },
        },
      },
    });
    expect(await store.hGetAll("subscriber_goals")).toEqual(before);
  }
});
it.each(["tiny", "cta"])(
  "13A %s isolates post fields and preserves required daily observations",
  async (height) => {
    await store.hSet("subscriber_goals", {
      t3_view_goal: "0",
      t3_view_post_height: height,
      t3_view_post_kind:
        height === "tiny" ? "subscribe-only-v1" : "cta-only-v1",
      t3_view_subreddit_display_name: "EXAMPLEsub",
      t3_other_subreddit_display_name: "other",
    });
    const before = await store.hGetAll("subscriber_goals");
    for (const route of ["init", "refresh"]) {
      expect(await read(route)).toMatchObject({
        status: 200,
        body: {
          state: { subreddit: { name: "EXAMPLEsub", subscribers: 123 } },
        },
      });
      if (route === "init") {
        expect(await store.hGetAll(subscriberDailyStatsKey)).toEqual({});
      } else {
        expect(
          await store.hGet(subscriberDailyStatsKey, "latestSubscribers"),
        ).toBe("123");
      }
      expect(await store.hGetAll("subscriber_goals")).toEqual(before);
    }
  },
);

it.each(["regular", "tiny", "cta"])(
  "13A %s deduplicates init loads with an expiring claim and retains the goal",
  async (height) => {
    if (height !== "regular")
      await store.hSet("subscriber_goals", {
        t3_view_goal: "0",
        t3_view_post_height: height,
        t3_view_post_kind:
          height === "tiny" ? "subscribe-only-v1" : "cta-only-v1",
      });
    const before = await store.hGetAll("subscriber_goals");
    for (let i = 0; i < 2; i++) {
      expect(
        (await read("init", "123e4567-e89b-42d3-a456-426614174000")).status,
      ).toBe(200);
      expect(await store.hGetAll("subscriber_goals")).toEqual(before);
      expect(
        [...store.hashes.values()]
          .filter((h) => h.has("loads_total"))
          .map((h) => h.get("loads_total")),
      ).toEqual(["1"]);
    }
    const claims = [...store.strings].filter(([key]) =>
      key.startsWith("statistics:v2:dedupe:load:"),
    );
    expect(claims).toHaveLength(1);
    expect(claims[0]?.[1].expiresAt).toBeGreaterThan(Date.now());
  },
);
it("13A keeps a usable icon on a rate-limited styles request", async () => {
  sdk.reddit.getSubredditStyles.mockRejectedValueOnce(
    Object.assign(new Error("rate limited"), { status: 429 }),
  );
  await expect(refreshIcon()).rejects.toThrow("rate limited");
  expect(await read("init")).toMatchObject({
    status: 200,
    body: { state: { subreddit: { icon: "/reddit_temp_logo.jpg" } } },
  });
});

it("13A refresh permission warning expires without touching the stored goal", async () => {
  const before = await store.hGetAll("subscriber_goals");
  sdk.reddit.getCurrentSubreddit.mockRejectedValueOnce(
    new Error("7 PERMISSION_DENIED: 403 Forbidden: private"),
  );
  const started = Date.now();
  expect((await read("refresh")).status).toBe(503);
  const expiry = store.strings.get(
    "refresh_permission_denied_diagnostic_v1",
  )?.expiresAt;
  expect(expiry).toBeGreaterThanOrEqual(started + 900000);
  expect(expiry).toBeLessThanOrEqual(Date.now() + 900000);
  expect(await store.hGetAll("subscriber_goals")).toEqual(before);
});

it("uses the saved decision without waiting for a stalled Wiki on init", async () => {
  await store.set(blacklistLastKnownKey, '["examplesub"]');
  sdk.reddit.getWikiPage.mockReturnValue(new Promise(() => {}));
  expect((await read("init")).status).toBe(403);
  expect(sdk.reddit.getWikiPage).not.toHaveBeenCalled();
}, 1500);

const refreshList = () =>
  refreshSubredditBlacklist(reddit, redis, Date.now() + 20000);
it("16G stores the normalized Wiki list before init without calling Cache Helper", async () => {
  sdk.reddit.getWikiPage.mockResolvedValue({
    content: JSON.stringify([{ name: "r/OtherSub" }]),
  });
  await refreshList();
  expect(await read("init")).toMatchObject({
    status: 200,
    body: { state: { goal: 250 } },
  });
  expect(sdk.cache).not.toHaveBeenCalled();
  expect(sdk.reddit.getWikiPage).toHaveBeenCalledTimes(1);
  expect(sdk.reddit.getWikiPage).toHaveBeenCalledWith("SubGoal", "blacklist");
  expect(await store.get(blacklistLastKnownKey)).toBe('["othersub"]');
});

const attempt = "123e4567-e89b-42d3-a456-426614174000";
it.each(["bad", "", attempt + "&attemptId=" + attempt])(
  "16G rejects and reports invalid refresh attempt %s before reading state",
  async (value) => {
    const warn = vi.spyOn(console, "warn");
    const get = vi.spyOn(store, "get");
    const goal = vi.spyOn(store, "hMGet");
    const before = structuredClone([store.hashes, store.strings, store.zsets]);
    for (let i = 0; i < 2; i++) {
      expect(await read("refresh?attemptId=" + value)).toMatchObject({
        status: 400,
        body: { messageKey: "errors.join.invalidAttempt" },
      });
    }
    expect(get).not.toHaveBeenCalled();
    expect(goal).not.toHaveBeenCalled();
    expect(sdk.reddit.getCurrentSubreddit).not.toHaveBeenCalled();
    expect([store.hashes, store.strings, store.zsets]).toEqual(before);
    const events = warn.mock.calls
      .flat()
      .filter((line) => String(line).includes("api_validation_failed"));
    expect(events).toHaveLength(2);
    for (const line of events) {
      expect(JSON.parse(String(line).replace("[diagnostic] ", ""))).toEqual({
        event: "api_validation_failed",
        workflow: "refresh",
        route: "/api/refresh",
        phase: "invalid_attempt_id",
        status: 400,
      });
    }
  },
);
it("16G distinguishes an omitted attempt, matching receipt and missing post", async () => {
  const warn = vi.spyOn(console, "warn");
  await storeSubscriptionAttemptReceipt(redis, attempt, "t3_view", "t2_view");
  const plain = await read("refresh");
  expect(plain.status).toBe(200);
  expect(plain.body).not.toHaveProperty("subscriptionAttemptConfirmed");
  expect(await read("refresh?attemptId=" + attempt)).toMatchObject({
    status: 200,
    body: { subscriptionAttemptConfirmed: true },
  });
  expect(warn.mock.calls.flat().join(" ")).not.toContain(
    "api_validation_failed",
  );
  const post = sdk.context.postId;
  try {
    sdk.context.postId = "";
    expect((await read("refresh?attemptId=bad")).status).toBe(400);
    expect(warn.mock.calls.flat().join(" ")).toContain("missing_post_id");
    expect(warn.mock.calls.flat().join(" ")).not.toContain(
      "invalid_attempt_id",
    );
  } finally {
    sdk.context.postId = post;
  }
});
it("skips hidden metrics only on opted-in standalone Action Button init", async () => {
  await savedGoal("cta");
  const activity = vi.spyOn(store, "zCard");
  const stats = vi.spyOn(store, "hGetAll");
  const compact = await read("init", undefined, true);
  expect(compact).toMatchObject({
    status: 200,
    body: {
      state: {
        postHeight: "cta",
        subreddit: { name: "ExampleSub", subscribers: null, growth: null },
      },
    },
  });
  expect(compact.body.state).not.toHaveProperty("ctaActivity");
  expect(activity).not.toHaveBeenCalled();
  expect(stats).not.toHaveBeenCalledWith(subscriberDailyStatsKey);
  expect(sdk.reddit.getCurrentSubreddit).toHaveBeenCalledTimes(1);
  for (const route of ["init", "refresh"]) {
    expect(await read(route, undefined, route === "refresh")).toMatchObject({
      body: {
        state: {
          ctaActivity: { kind: "posts" },
          subreddit: { subscribers: 123 },
        },
      },
    });
  }
  expect(activity).toHaveBeenCalled();
  expect(stats).toHaveBeenCalledWith(subscriberDailyStatsKey);
  await store.set(blacklistLastKnownKey, '["examplesub"]');
  expect((await read("init", undefined, true)).status).toBe(403);
  await store.set(blacklistLastKnownKey, "[]");
  await savedGoal("tiny");
  expect(await read("init", undefined, true)).toMatchObject({
    body: { state: { postHeight: "tiny", subreddit: { subscribers: 123 } } },
  });
});
it("returns wide CTA metrics without growth and keeps eligibility checks", async () => {
  await savedGoal("cta");
  const stats = vi.spyOn(store, "hGetAll");
  expect(await read("init", undefined, "wide")).toMatchObject({
    status: 200,
    body: {
      state: {
        postHeight: "cta",
        ctaActivity: { kind: "posts" },
        subreddit: { display: "wide", subscribers: 123, growth: null },
      },
    },
  });
  expect(stats).not.toHaveBeenCalledWith(subscriberDailyStatsKey);
  await store.set(blacklistLastKnownKey, '["examplesub"]');
  expect((await read("init", undefined, "wide")).status).toBe(403);
});
it.each([
  [200, 80, true],
  [200, 220, false],
  [30, 45, true],
  [30, 65, false],
] as const)(
  "uses activity available by the later of Reddit (%i ms) and 50 ms when activity takes %i ms",
  async (communityMs, activityMs, included) => {
    await savedGoal("cta");
    const goal = await getSubGoalData(redis, "t3_view", undefined);
    const sub = await reddit.getCurrentSubreddit();
    const warn = vi.spyOn(console, "warn");
    const info = vi.spyOn(console, "info");
    vi.useFakeTimers();
    try {
      vi.spyOn(store, "zCard").mockImplementationOnce(
        () =>
          new Promise<number>((resolve) =>
            setTimeout(() => resolve(9), activityMs),
          ),
      );
      const pending = buildCtaOnlyState(
        "t3_view",
        goal,
        new Promise<typeof sub>((resolve) =>
          setTimeout(() => resolve(sub), communityMs),
        ),
        "wide",
      );
      await vi.advanceTimersByTimeAsync(Math.max(communityMs, 50) + 1);
      const state = await pending;
      expect(state.ctaActivity?.count).toBe(included ? 9 : undefined);
      expect(state.subreddit.subscribers).toBe(123);
      expect(diagnosticLines(warn, "cta_activity_lookup_failed")).toHaveLength(
        0,
      );
      expect(
        diagnosticLines(info, "cta_activity_deferred").map(
          (line) => line.reason,
        ),
      ).toEqual(included ? [] : ["deadline"]);
    } finally {
      vi.useRealTimers();
    }
  },
);
it("keeps real wide activity read failures at warn", async () => {
  await savedGoal("cta");
  const warn = vi.spyOn(console, "warn");
  vi.spyOn(store, "zCard").mockRejectedValueOnce(failure);
  expect((await read("init", undefined, "wide")).status).toBe(200);
  expect(diagnosticLines(warn, "cta_activity_lookup_failed")).toHaveLength(1);
});
it("returns a wide CTA without a fabricated count while activity stalls", async () => {
  await savedGoal("cta");
  sdk.reddit.getCurrentSubreddit.mockResolvedValue({
    ...(await sdk.reddit.getCurrentSubreddit()),
    numberOfSubscribers: 0,
  });
  vi.spyOn(store, "zCard").mockImplementationOnce(() => new Promise(() => {}));
  const result = await read("init", undefined, "wide");
  expect(result).toMatchObject({
    status: 200,
    body: {
      state: {
        postHeight: "cta",
        subreddit: { display: "wide", subscribers: null, growth: null },
      },
    },
  });
  expect(result.body.state).not.toHaveProperty("ctaActivity");
}, 2000);
it("skips hidden Tiny metrics but checks membership, access and legacy requests", async () => {
  await savedGoal("tiny");
  const activity = vi.spyOn(store, "zCard");
  const stats = vi.spyOn(store, "hGetAll");
  const init = () => read("init", undefined, false, "button-only");
  expect(await init()).toMatchObject({
    status: 200,
    body: {
      state: {
        authenticated: true,
        subscribed: false,
        subreddit: { display: "button-only", subscribers: null, growth: null },
      },
    },
  });
  expect(stats).not.toHaveBeenCalledWith(subscriberDailyStatsKey);
  expect(activity).not.toHaveBeenCalled();
  await store.hSet(subscriberStatusByUserIdKey, { t2_view: "1" });
  expect(await init()).toMatchObject({ body: { state: { subscribed: true } } });
  expect(await read("init")).toMatchObject({
    body: { state: { subreddit: { subscribers: 123 } } },
  });
  await store.set(blacklistLastKnownKey, '["examplesub"]');
  expect((await init()).status).toBe(403);
});
it("offers a working localized Top Post only while a legacy Tiny has no action fields", async () => {
  await savedGoal("tiny");
  await store.hDel("subscriber_goals", ["t3_view_goal"]);
  await store.hSet("subscriber_goals", {
    t3_view_language: "es",
    t3_view_color_theme: "pink",
  });
  await store.hSet(subscriberStatusByUserIdKey, { t2_view: "1" });
  const before = await store.hGetAll("subscriber_goals");
  const target = {
    url: "https://www.reddit.com/r/ExampleSub/comments/top",
    permalink: "/r/ExampleSub/comments/top",
  };
  sdk.reddit.getTopPosts.mockReturnValue({
    all: async () => [{ id: "t3_top", authorName: "Reader", ...target }],
  });
  expect(await read("init", undefined, false, "button-only")).toMatchObject({
    status: 200,
    body: {
      state: {
        subscribed: true,
        afterSubscribeAction: {
          type: "top-post-day",
          buttonText: "Ver la publicación destacada de hoy",
          colorTheme: "pink",
        },
      },
    },
  });
  expect(await read("after-subscribe-target")).toMatchObject({
    status: 200,
    body: { target },
  });
  expect(await store.hGetAll("subscriber_goals")).toEqual(before);
  await store.hSet("subscriber_goals", {
    t3_view_after_subscribe_action: "disabled",
  });
  expect(await read("refresh")).toMatchObject({
    body: { state: { afterSubscribeAction: { type: "disabled" } } },
  });
  expect((await read("after-subscribe-target")).status).toBe(400);
  expect(sdk.reddit.getTopPosts).toHaveBeenCalledOnce();
});

it("distinguishes absent Tiny actions from partial, custom and malformed configurations", async () => {
  await savedGoal("tiny");
  const action = async (postData?: unknown) =>
    (await getSubGoalData(redis, "t3_view", postData)).afterSubscribeAction;
  expect(await action()).toMatchObject({ type: "top-post-day" });
  expect(
    await action({
      postKind: "subscribe-only-v1",
      goal: { afterSubscribeAction: { type: "disabled" } },
    }),
  ).toEqual({ type: "disabled" });
  await store.hSet("subscriber_goals", {
    t3_view_after_subscribe_preset: "create-post",
  });
  expect(await action()).toEqual({ type: "disabled" });
  await store.hSet("subscriber_goals", {
    t3_view_after_subscribe_action: "link",
    t3_view_after_subscribe_button_text: "Our community",
    t3_view_after_subscribe_url: "https://www.reddit.com/r/ExampleSub/",
  });
  expect(await action()).toMatchObject({
    type: "link",
    buttonText: "Our community",
    url: "https://www.reddit.com/r/ExampleSub/",
  });
  await store.hSet("subscriber_goals", {
    t3_view_after_subscribe_url: "invalid",
  });
  expect(await action()).toMatchObject({ type: "top-post-day" });
});

it("never exposes Tiny Join when membership fails", async () => {
  await savedGoal("tiny");
  const get = store.hGet.bind(store);
  vi.spyOn(store, "hGet").mockImplementation((key, field) =>
    key === subscriberStatusByUserIdKey
      ? Promise.reject(failure)
      : get(key, field),
  );
  const result = await read("init", undefined, false, "wide");
  expect(result.status).toBeGreaterThanOrEqual(500);
  expect(result.body).not.toHaveProperty("state");
});
it("returns wide Tiny Join while growth stalls without fetching unused CTA activity", async () => {
  await savedGoal("tiny");
  const activity = vi.spyOn(store, "zCard");
  const hash = store.hGetAll.bind(store);
  vi.spyOn(store, "hGetAll").mockImplementation((key) =>
    key === subscriberDailyStatsKey ? new Promise(() => {}) : hash(key),
  );
  expect(await read("init", undefined, false, "wide")).toMatchObject({
    status: 200,
    body: {
      state: {
        subscribed: false,
        subreddit: { display: "wide", subscribers: 123, growth: null },
      },
    },
  });
  expect(activity).not.toHaveBeenCalled();
}, 2000);
it("uses the visible Tiny metric for members and nonmembers", async () => {
  await savedGoal("tiny");
  await store.hSet("subscriber_goals", {
    t3_view_after_subscribe_preset: "top-post-day",
    t3_view_after_subscribe_action: "top-post-day",
    t3_view_after_subscribe_button_text: "Top post",
  });
  const init = () => read("init", undefined, false, "wide");
  const activity = vi.spyOn(store, "zCard");
  expect(await init()).toMatchObject({
    body: {
      state: {
        subscribed: false,
        subreddit: { subscribers: 123, growth: { period: "week" } },
      },
    },
  });
  expect(activity).not.toHaveBeenCalled();
  await store.hSet(subscriberStatusByUserIdKey, { t2_view: "1" });
  const stats = vi.spyOn(store, "hGetAll");
  expect(await init()).toMatchObject({
    body: {
      state: {
        subscribed: true,
        afterSubscribeAction: { type: "top-post-day" },
        ctaActivity: expect.any(Object),
      },
    },
  });
  expect(stats).not.toHaveBeenCalledWith(subscriberDailyStatsKey);
});
it.each(["regular", "short"])(
  "allows %s Join with unknown progress and a stalled profile, retaining content checks",
  async (height) => {
    await store.hSet("subscriber_goals", { t3_view_post_height: height });
    sdk.reddit.getCurrentSubreddit.mockResolvedValue({
      ...(await sdk.reddit.getCurrentSubreddit()),
      numberOfSubscribers: 0,
      nsfw: true,
    });
    sdk.reddit.getCurrentUser.mockImplementation(() => new Promise(() => {}));
    const hash = store.hGetAll.bind(store);
    vi.spyOn(store, "hGetAll").mockImplementation((key) =>
      key === subscriberDailyStatsKey ? new Promise(() => {}) : hash(key),
    );
    const init = () => read("init", undefined, false, undefined, true);
    expect(await init()).toMatchObject({
      status: 200,
      body: {
        state: {
          postHeight: height,
          detailsPending: true,
          authenticated: true,
          subscribed: false,
          user: null,
          canViewStatistics: false,
          moderatorInstallPromoEligible: false,
          goal: 250,
          subreddit: { subscribers: null, isNsfw: true },
        },
      },
    });
    await store.set(blacklistLastKnownKey, '["examplesub"]');
    expect((await init()).status).toBe(403);
  },
  2000,
);
it.each(["regular", "short"])(
  "keeps a ready %s icon and defers only a slow icon",
  async (height) => {
    await store.hSet("subscriber_goals", { t3_view_post_height: height });
    await store.set(
      iconKey,
      JSON.stringify({ checkedAt: Date.now(), icon: "/saved.png" }),
    );
    const init = () => read("init", undefined, false, undefined, true);
    const result = await init();
    expect(result.body.state).not.toHaveProperty("detailsPending");
    expect(result.body.state).toMatchObject({
      postHeight: height,
      subreddit: { subscribers: 123, icon: "/saved.png" },
    });
    const get = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementation((key) =>
      key === iconKey ? new Promise(() => {}) : get(key),
    );
    expect((await init()).body.state).toMatchObject({
      detailsPending: true,
      subreddit: { subscribers: 123, icon: "/reddit_temp_logo.jpg" },
    });
  },
);
it("keeps completed posts and unknown membership out of progressive Join", async () => {
  const init = () => read("init", undefined, false, undefined, true);
  await store.hSet("subscriber_goals", { t3_view_completed_time: "12345" });
  const result = await init();
  expect(result.body.state).toMatchObject({ completedTime: 12345 });
  expect(result.body.state).not.toHaveProperty("detailsPending");
  await store.hSet("subscriber_goals", { t3_view_completed_time: "0" });
  const get = store.hGet.bind(store);
  vi.spyOn(store, "hGet").mockImplementation((key, field) =>
    key === subscriberStatusByUserIdKey
      ? Promise.reject(failure)
      : get(key, field),
  );
  expect((await init()).status).toBeGreaterThanOrEqual(500);
});
async function savedGoal(height: string) {
  if (height !== "regular")
    await store.hSet("subscriber_goals", {
      t3_view_goal: "0",
      t3_view_post_height: height,
      t3_view_post_kind:
        height === "tiny" ? "subscribe-only-v1" : "cta-only-v1",
    });
  return store.hGetAll("subscriber_goals");
}
it.each(["regular", "tiny", "cta"])(
  "16G distinguishes access failure from community type on %s init",
  async (height) => {
    const before = await savedGoal(height);
    const error = vi.spyOn(console, "error");
    for (const type of ["public", "restricted", "private"]) {
      sdk.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 123,
        nsfw: false,
        type,
      });
      if (type === "private") {
        sdk.reddit.getCurrentSubreddit.mockRejectedValueOnce(
          new Error("7 PERMISSION_DENIED: 403 Forbidden: private"),
        );
        const denied = await read("init", attempt);
        expect(denied.status).toBe(503);
        expect(denied.body).not.toHaveProperty("state");
        expect(error.mock.calls.flat().join(" ")).toMatch(
          /api_request_failed.*init.*503/,
        );
      }
      expect(await read("init", attempt)).toMatchObject({
        status: 200,
        body: {
          state: { postHeight: height, subreddit: { subscribers: 123 } },
        },
      });
    }
    expect(await store.hGetAll("subscriber_goals")).toEqual(before);
    expect(
      [...store.hashes.values()]
        .filter((h) => h.has("loads_total"))
        .map((h) => h.get("loads_total")),
    ).toEqual(["1"]);
  },
);
it.each(["regular", "tiny", "cta"])(
  "16G honors the last confirmed Wiki decision on %s init",
  async (height) => {
    const before = await savedGoal(height);
    const warn = vi.spyOn(console, "warn");
    const wiki = sdk.reddit.getWikiPage;
    wiki.mockRejectedValueOnce(new Error("Wiki unavailable"));
    await expect(refreshList()).rejects.toThrow("Wiki unavailable");
    expect((await read("init", attempt)).status).toBe(200);
    expect(warn.mock.calls.flat().join(" ")).toContain(
      "blacklist_unavailable_allowed",
    );
    wiki
      .mockResolvedValueOnce({ content: '[{"name":"r/EXAMPLEsub"}]' })
      .mockResolvedValueOnce({ content: "not-json" })
      .mockRejectedValueOnce(new Error("Wiki unavailable"));
    for (let i = 0; i < 3; i++) {
      warn.mockClear();
      if (i === 0) await refreshList();
      else {
        await store.set(blacklistLastKnownKey, '["examplesub"]');
        await expect(refreshList()).rejects.toThrow();
      }
      const result = await read("init", attempt);
      expect(result).toMatchObject({
        status: 403,
        body: { messageKey: "errors.content.prohibited" },
      });
      expect(result.body).not.toHaveProperty("state");
      expect(await store.get(blacklistLastKnownKey)).toBe('["examplesub"]');
      if (i > 0) {
        expect(warn.mock.calls.flat().join(" ")).toMatch(
          /blacklist_check_degraded.*wiki_read/,
        );
        expect(wiki).toHaveBeenCalledTimes(i + 2);
      }
    }
    wiki.mockResolvedValueOnce({ content: "[]" });
    await refreshList();
    expect((await read("init", attempt)).status).toBe(200);
    expect(await store.get(blacklistLastKnownKey)).toBe("[]");
    expect(await store.hGetAll("subscriber_goals")).toEqual(before);
  },
);

it.each(["regular", "tiny", "cta"])(
  "handles simultaneous %s init requests without double-counting loads or corrupting state",
  async (height) => {
    const before = await savedGoal(height);
    const loadId = "123e4567-e89b-42d3-a456-426614174099";
    const [first, second] = await Promise.all([
      read("init", loadId),
      read("init", loadId),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await store.hGetAll("subscriber_goals")).toEqual(before);
    expect(
      [...store.hashes.values()]
        .filter((h) => h.has("loads_total"))
        .map((h) => h.get("loads_total")),
    ).toEqual(["1"]);
  },
);

it("warns on malformed subscription receipt and handles concurrent refresh reconciliation", async () => {
  const badAttempt = "123e4567-e89b-42d3-a456-426614174088";
  await store.set(`subscription_attempt:${badAttempt}`, "{}");
  const warn = vi.spyOn(console, "warn");
  const [first, second] = await Promise.all([
    read(`refresh?attemptId=${badAttempt}`),
    read(`refresh?attemptId=${badAttempt}`),
  ]);
  expect(first).toMatchObject({
    status: 200,
    body: { subscriptionAttemptConfirmed: false },
  });
  expect(second).toMatchObject({
    status: 200,
    body: { subscriptionAttemptConfirmed: false },
  });
  expect(warn.mock.calls.flat().join(" ")).toContain(
    "persisted_record_shape_invalid",
  );
});

it.each([
  ["regular", "50000", 50_000],
  ["tiny", "50000", 50_000],
  ["cta", "50000", 50_000],
  ["regular", undefined, 0],
  ["tiny", undefined, 0],
  ["cta", undefined, 0],
] as const)(
  "shows the last-known count on a %s post when Reddit returns 0 (stored: %s, #541)",
  async (height, stored, shown) => {
    const warn = vi.spyOn(console, "warn");
    resetDiagnosticOnceKeys();
    if (height !== "regular")
      await store.hSet("subscriber_goals", {
        t3_view_goal: "0",
        t3_view_post_height: height,
        t3_view_post_kind:
          height === "tiny" ? "subscribe-only-v1" : "cta-only-v1",
      });
    if (stored)
      await store.hSet(subscriberDailyStatsKey, { latestSubscribers: stored });
    const before = await store.hGetAll(subscriberDailyStatsKey);
    sdk.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 0,
      nsfw: false,
    });

    const result = await read("init");

    expect(result).toMatchObject({
      status: 200,
      body: { state: { subreddit: { subscribers: shown } } },
    });
    expect(await store.hGetAll(subscriberDailyStatsKey)).toEqual(before);
    expect(diagnosticLines(warn, "subscriber_count_unknown")).toEqual([
      expect.objectContaining({
        workflow: "post_view",
        fallback: stored ? "last_known" : "none",
      }),
    ]);
  },
);

it.each([
  ["regular", "subscriber-goal"],
  ["tiny", "subscribe-only-v1"],
  ["cta", "cta-only-v1"],
  ["unusable goal", "subscriber-goal"],
] as const)(
  "loads a %s post when Reddit returns 0 and the stored counts can't be read (#541)",
  async (view, postKind) => {
    const warn = vi.spyOn(console, "warn");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const compact = view === "tiny" || view === "cta";
    if (view !== "regular")
      await store.hSet("subscriber_goals", {
        t3_view_goal: "0",
        ...(compact
          ? { t3_view_post_height: view, t3_view_post_kind: postKind }
          : {}),
      });
    sdk.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 0,
      nsfw: false,
    });
    const readHash = store.hGetAll.bind(store);
    const failing = vi
      .spyOn(store, "hGetAll")
      .mockImplementation((key) =>
        key === subscriberDailyStatsKey
          ? Promise.reject(new Error("stats read failed"))
          : readHash(key),
      );

    expect(await read("init")).toMatchObject({
      status: 200,
      body: {
        state: {
          subreddit: {
            subscribers: 0,
            ...(compact ? { growth: { count: 1, period: "week" } } : {}),
          },
        },
      },
    });
    expect(
      diagnosticLines(warn, "last_known_subscriber_count_failed"),
    ).toHaveLength(1);
    expect(diagnosticLines(warn, "subscriber_growth_read_failed")).toHaveLength(
      compact ? 1 : 0,
    );
    // A refresh fails instead, so an open compact post keeps what it shows.
    expect((await read("refresh")).status).toBe(compact ? 503 : 200);

    failing.mockRestore();
    expect(await store.hGetAll(subscriberDailyStatsKey)).toEqual({});
  },
);

it.each(["tiny", "cta"])(
  "uses the live %s count with the saved baseline without updating daily stats on init",
  async (height) => {
    await savedGoal(height);
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 7, 31, 12));
    const day = getUtcDayStartMs(Date.now());
    const saved = { [`baseline:${day}`]: "113", latestSubscribers: "120" };
    await store.hSet(subscriberDailyStatsKey, saved);
    expect(await read("init")).toMatchObject({
      status: 200,
      body: {
        state: {
          subreddit: {
            subscribers: 123,
            growth: { count: 10, period: "today" },
          },
        },
      },
    });
    expect(await store.hGetAll(subscriberDailyStatsKey)).toEqual(saved);
  },
);

it.each(["tiny", "cta"])(
  "keeps %s init usable and logs when the growth read fails with a live count",
  async (height) => {
    await savedGoal(height);
    const warn = vi.spyOn(console, "warn");
    const readHash = store.hGetAll.bind(store);
    vi.spyOn(store, "hGetAll").mockImplementation((key) =>
      key === subscriberDailyStatsKey
        ? Promise.reject(new Error("stats unavailable"))
        : readHash(key),
    );
    expect(await read("init")).toMatchObject({
      status: 200,
      body: {
        state: {
          postHeight: height,
          subreddit: { subscribers: 123, growth: { count: 1, period: "week" } },
        },
      },
    });
    expect(diagnosticLines(warn, "subscriber_growth_read_failed")).toHaveLength(
      1,
    );
    expect(store.hashes.has(subscriberDailyStatsKey)).toBe(false);
    expect((await read("refresh")).status).toBe(503);
  },
);

const community = { id: "t5_example", name: "ExampleSub", nsfw: false };
async function savedButton(height: "tiny" | "cta", type: string) {
  await savedGoal(height);
  await store.hSet("subscriber_goals", {
    t3_view_subreddit_display_name: "EXAMPLEsub",
    t3_view_after_subscribe_action: type,
    t3_view_after_subscribe_button_text: "Open the page",
    ...(type === "link"
      ? { t3_view_after_subscribe_url: "https://example.com/" }
      : {}),
  });
}
const buttonOnlyInit = (height: "tiny" | "cta", eventId?: string) =>
  height === "cta"
    ? read("init", eventId, true)
    : read("init", eventId, false, "button-only");
const settledSoon = async <T>(pending: Promise<T>) =>
  await Promise.race([
    pending,
    new Promise<"waiting">((resolve) =>
      setTimeout(() => resolve("waiting"), 150),
    ),
  ]);

it.each([
  ["tiny", "link"],
  ["tiny", "newest-post"],
  ["tiny", "disabled"],
  ["cta", "link"],
  ["cta", "newest-post"],
] as const)(
  "serves a button-only %s post with a %s action while the community read stalls (#577)",
  async (height, type) => {
    await savedButton(height, type);
    sdk.reddit.getCurrentSubreddit.mockReturnValue(new Promise(() => {}));
    expect(await settledSoon(buttonOnlyInit(height, attempt))).toMatchObject({
      status: 200,
      body: {
        state: {
          postHeight: height,
          afterSubscribeAction: { type },
          subreddit: { name: "EXAMPLEsub", subscribers: null, growth: null },
        },
      },
    });
    expect(sdk.reddit.getCurrentSubreddit).toHaveBeenCalledTimes(1);
    await store.set(blacklistLastKnownKey, '["examplesub"]');
    expect(await settledSoon(buttonOnlyInit(height))).toMatchObject({
      status: 403,
    });
  },
);

it.each([
  ["tiny", false, "top-post-day"],
  ["tiny", true, "link"],
  ["tiny", undefined, "link"],
  ["cta", false, "top-post-day"],
  ["cta", true, "link"],
  ["cta", undefined, "link"],
] as const)(
  "holds a button-only %s Top Post button until NSFW (%s) is known, then shows %s (#577)",
  async (height, nsfw, shown) => {
    await savedButton(height, "top-post-day");
    let finish!: (value: unknown) => void;
    sdk.reddit.getCurrentSubreddit.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = buttonOnlyInit(height);
    expect(await settledSoon(pending)).toBe("waiting");
    finish({ ...community, nsfw });
    expect(await pending).toMatchObject({
      status: 200,
      body: { state: { afterSubscribeAction: { type: shown } } },
    });
  },
);

it.each(["regular", "tiny", "cta"] as const)(
  "keeps wide and full %s init waiting for the community (#577)",
  async (height) => {
    if (height !== "regular") await savedButton(height, "newest-post");
    let finish!: (value: unknown) => void;
    sdk.reddit.getCurrentSubreddit.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = read("init", undefined, "wide", "wide", true);
    expect(await settledSoon(pending)).toBe("waiting");
    finish({ ...community, numberOfSubscribers: 123 });
    expect(await pending).toMatchObject({
      status: 200,
      body: { state: { subreddit: { subscribers: 123 } } },
    });
  },
);

it("waits for the community when an Action Button post has no saved name (#577)", async () => {
  await savedButton("cta", "newest-post");
  await store.hDel("subscriber_goals", ["t3_view_subreddit_display_name"]);
  let finish!: (value: unknown) => void;
  sdk.reddit.getCurrentSubreddit.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const pending = buttonOnlyInit("cta");
  expect(await settledSoon(pending)).toBe("waiting");
  finish(community);
  expect(await pending).toMatchObject({
    body: { state: { subreddit: { name: "ExampleSub" } } },
  });
});

it.each(["tiny", "cta"] as const)(
  "logs a failed community read behind a usable %s button but still fails Top Post (#577)",
  async (height) => {
    const warn = vi.spyOn(console, "warn");
    vi.spyOn(console, "error").mockImplementation(() => {});
    sdk.reddit.getCurrentSubreddit.mockRejectedValue(failure);
    await savedButton(height, "newest-post");
    expect((await buttonOnlyInit(height)).status).toBe(200);
    expect(diagnosticLines(warn, "subreddit_lookup_failed")).toEqual([
      expect.objectContaining({ workflow: "post_view", phase: "button_only" }),
    ]);
    await savedButton(height, "top-post-day");
    expect((await buttonOnlyInit(height)).status).toBe(503);
  },
);
