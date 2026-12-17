import {
  initializeLegacyAfterSubscribeActionMigration,
  processLegacyAfterSubscribeActionMigrationBatch,
} from "../../data/legacyAfterSubscribeActionMigration";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../../testing/faultHarness";
import {
  ensureSavedSubredditDisplayName,
  subredditDisplayNameKey,
} from "../../data/subredditDisplayNameData";
import type { RedisClient } from "../../types";
import { registerInitRoutes } from "./init";
import { registerRefreshRoutes } from "./refresh";
import { userActionTimingLogger } from "../../utils/requestErrorBoundary";

const sdk = vi.hoisted(() => ({
  context: {
    postId: "t3_view",
    userId: "t2_view",
    subredditName: "ExampleSub",
  },
  reddit: {
    getCurrentUser: vi.fn(),
    getCurrentUsername: vi.fn(),
    getSubredditStyles: vi.fn(),
    getCurrentSubreddit: vi.fn(),
  },
}));
vi.mock("@devvit/web/server", async () => ({
  ...sdk,
  redis: new (await import("../../testing/faultHarness")).FakeRedisImpl(),
  // Use a warm empty blacklist and force a cold icon lookup on every read.
  cache: (load: () => Promise<unknown>, options: { key: string }) =>
    options.key.includes("icon") ? load() : Promise.resolve([]),
}));
import { redis } from "@devvit/web/server";
const store = redis as unknown as FakeRedisImpl;
const app = express();
app.use(userActionTimingLogger);
registerInitRoutes(app);
registerRefreshRoutes(app);
async function read(route: string, eventId?: string) {
  const server = app.listen(0);
  try {
    const response = await fetch(
      "http://localhost:" +
        (server.address() as AddressInfo).port +
        "/api/" +
        route,
      { headers: eventId ? { "X-SG-Event-ID": eventId } : {} },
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
it.each(["init", "refresh"])(
  "13A %s reads an actionless legacy goal and optional identity",
  async (route) => {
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
  },
);
it.each(["tiny", "cta"])(
  "13A %s renders the saved compact post",
  async (height) => {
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
const failure = new Error("13 INTERNAL: upstream unavailable");
it.each(["init", "refresh"])(
  "13A %s survives unavailable styles and recovers",
  async (route) => {
    const warn = vi.spyOn(console, "warn");
    sdk.reddit.getSubredditStyles.mockRejectedValueOnce(failure);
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
      expect(
        await store.hGet("subscriber_daily_stats_v1", "latestSubscribers"),
      ).toBe("123");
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
