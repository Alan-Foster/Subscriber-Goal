/**
 * Upgrade compatibility with Subscriber Goal 2.8.2 (#506).
 *
 * `testing/fixtures/redis-2.8.2.json` is the Redis state that the 2.8.2 server
 * itself wrote (commit 2c7e89a, run against the shared fakes), not state built
 * with today's helpers. Each test loads it, then drives the current server
 * through its real HTTP routes. A failure here means an install that updates
 * from 2.8.2 would lose or misread what it already stored.
 *
 * Do not regenerate the fixture from current code. That would remove the only
 * thing it checks.
 */
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import {
  activeFaultWorld,
  createFaultWorld,
  type FaultWorld,
} from "./testing/faultHarness";
import { diagnosticLines } from "./testing/diagnosticLines";
import saved from "./testing/fixtures/redis-2.8.2.json";

const platform = vi.hoisted(() => ({
  context: {
    subredditName: "testsub",
    subredditId: "t5_test",
    appVersion: "2.9.1",
    postId: undefined as string | undefined,
    userId: undefined as string | undefined,
  },
}));
vi.mock("@devvit/web/server", async () => {
  const { devvitServerMock } = await import("./testing/faultHarness");
  return Object.defineProperties(devvitServerMock(), {
    context: { value: platform.context },
    realtime: { value: { send: async () => {} } },
  });
});
vi.mock("@devvit/notifications", () => ({ notifications: {} }));

type SavedState = (typeof saved)["active" | "completed"];
type Form = { name: string; form: { fields: { name: string }[] } };
type Reply = {
  status: number;
  body: {
    state?: {
      goal: number;
      subscribers: number;
      completedTime?: number | null;
    };
    showForm?: Form;
    showToast?: { text: string } | string;
  };
};

const minute = 60_000;
const hour = 60 * minute;
const goalPostId = "t3_p1";
const users = [
  { id: "t2_joe", username: "JoeUser" },
  { id: "t2_ann", username: "AnnUser" },
];
let world: FaultWorld;

function loadSavedState(state: SavedState): void {
  vi.setSystemTime(state.savedAt);
  world = createFaultWorld({ numberOfSubscribers: state.subscribers });
  activeFaultWorld.current = world;
  const { redisImpl, redditImpl } = world;
  for (const [key, entry] of Object.entries(state.strings))
    redisImpl.strings.set(key, entry);
  for (const [key, fields] of Object.entries(state.hashes))
    redisImpl.hashes.set(key, new Map(Object.entries(fields)));
  for (const [key, members] of Object.entries(state.zsets))
    redisImpl.zsets.set(key, new Map(Object.entries(members)));
  for (const post of state.posts)
    redditImpl.addPost({
      ...post,
      id: post.id as `t3_${string}`,
      createdAt: new Date(post.createdAt),
    });
  const moderators = [
    { id: "t2_app", username: "subscriber-goal", permissions: ["all"] },
  ];
  const flair = {
    id: "flair_goal",
    text: "Subscriber Goal",
    edit: async () => flair,
  };
  // Reddit calls the workflows below make that the shared fake doesn't have.
  Object.assign(redditImpl, {
    // The next created post must not reuse the saved post's ID.
    nextId: state.posts.length + 1,
    getWikiPage: async () => ({ content: "[]" }),
    updateWikiPage: async () => {},
    getSubredditStyles: async () => ({ icon: "https://example.test/i.png" }),
    getPostFlairTemplates: async () => [flair],
    getCurrentUsername: async () => redditImpl.currentUser?.username,
    subscribeToCurrentSubreddit: async () => {},
    setPostFlair: async () => {},
    getUserByUsername: async (username: string) =>
      users.find((user) => user.username === username),
    getModerators: () => ({
      all: async () => moderators,
      get: async () => moderators,
    }),
  });
  redditImpl.highlights = state.highlights.map(({ postId }) => ({
    postId: postId as `t3_${string}`,
  }));
}

function actAs(userId: string | undefined, postId?: string): void {
  platform.context.userId = userId;
  platform.context.postId = postId;
  const user = users.find(({ id }) => id === userId);
  Object.assign(world.redditImpl, { currentUser: user });
}

async function send(path: string, body?: unknown): Promise<Reply> {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json()) as Reply["body"],
    };
  } finally {
    server.close();
  }
}

async function upgrade(): Promise<void> {
  actAs(undefined);
  const { status } = await send("/internal/triggers/on-app-upgrade", {
    type: "AppUpgrade",
  });
  expect(status).toBe(200);
}

async function cron(runs: number, gapMs = minute): Promise<void> {
  actAs(undefined);
  for (let run = 0; run < runs; run += 1) {
    vi.setSystemTime(Date.now() + gapMs);
    const { status } = await send("/internal/scheduler/posts-updater-job", {
      name: "posts-updater-job",
    });
    expect(status).toBe(200);
  }
}

/** Every Redis key whose name or contents mention the text. */
function keysMentioning(...needles: string[]): string[] {
  const { strings, hashes, zsets } = world.redisImpl;
  const entries: [string, string][] = [
    ...[...strings].map(([key, { value }]): [string, string] => [key, value]),
    ...[...hashes].map(([key, fields]): [string, string] => [
      key,
      JSON.stringify([...fields]),
    ]),
    ...[...zsets].map(([key, members]): [string, string] => [
      key,
      JSON.stringify([...members.keys()]),
    ]),
  ];
  return entries
    .filter(([key, value]) =>
      needles.some((needle) => `${key} ${value}`.includes(needle)),
    )
    .map(([key]) => key)
    .sort();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const level of ["info", "warn", "error", "log"] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  delete activeFaultWorld.current;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("state saved by 2.8.2", () => {
  it("loads an active goal and counts an existing subscriber only once", async () => {
    loadSavedState(saved.active);
    actAs("t2_joe", goalPostId);
    const loaded = await send("/api/init");
    expect(loaded.status).toBe(200);
    expect(loaded.body.state).toMatchObject({
      goal: 6_000,
      completedTime: null,
      recentSubscriber: "AnnUser",
      subscribed: true,
      subreddit: { subscribers: 5_002 },
    });

    // Joe already joined on 2.8.2. Ann's row must not change either.
    const rows = () =>
      Object.fromEntries(
        world.redisImpl.hashes.get("subscriber_stats_by_user_id") ?? [],
      );
    const before = rows();
    expect(Object.keys(before)).toEqual(["t2_joe", "t2_ann"]);
    const joined = await send("/api/subscribe", {
      shareUsername: true,
      attemptId: "00000009-1111-4111-8111-111111111111",
    });
    expect(joined.status).toBe(200);
    expect(joined.body.state?.goal).toBe(6_000);
    expect(rows()).toEqual(before);
  });

  it("keeps the goal through the upgrade and posts nothing new, run twice", async () => {
    loadSavedState(saved.active);
    const goals = new Map(world.redisImpl.hashes.get("subscriber_goals"));
    for (let run = 0; run < 2; run += 1) {
      await upgrade();
      await cron(10);
    }

    expect([...world.redditImpl.posts.keys()]).toEqual([goalPostId]);
    expect(world.redditImpl.highlights.map(({ postId }) => postId)).toEqual([
      goalPostId,
    ]);
    // Every field 2.8.2 wrote for the goal is still there, unchanged.
    const upgraded = world.redisImpl.hashes.get("subscriber_goals");
    for (const [field, value] of goals)
      expect(upgraded?.get(field)).toBe(value);
    expect(
      diagnosticLines(vi.mocked(console.warn), "cron_action_failed"),
    ).toEqual([]);
  });

  it("erases one subscriber from every 2.8.2 record and leaves the other", async () => {
    loadSavedState(saved.active);
    const joe = ["t2_joe", "JoeUser", "joeuser"];
    const ann = ["t2_ann", "AnnUser", "annuser"];
    const rowOf = (userId: string) =>
      world.redisImpl.hashes.get("subscriber_stats_by_user_id")?.get(userId);
    const annRow = rowOf("t2_ann");
    expect(annRow).toContain("AnnUser");
    // The log that only 2.8.2 writes still names Joe.
    expect(keysMentioning(...joe)).toContain("subscriber_stats");
    await upgrade();
    await cron(10);

    actAs("t2_joe");
    const { body } = await send("/internal/menu/erase-my-data", {});
    expect(body.showForm?.name).toBe("eraseMyDataForm");
    await send("/internal/form/erase-my-data", { confirm: true });
    // Only the marker that blocks a late write from restoring the data remains.
    expect(keysMentioning(...joe)).toEqual([
      "subscriber_tracking_erasure_generation_v1:t2_joe",
    ]);
    expect(rowOf("t2_ann")).toBe(annRow);
    expect(keysMentioning(...ann)).toEqual(
      expect.arrayContaining([
        "recent_subscriber_posts_by_username",
        "subscriber_goals",
        "subscriber_stats_by_user_id",
        "subscriber_stats_username_to_user_id",
        "subscriber_status_by_user_id",
      ]),
    );
  });

  it("creates one next goal, 24 hours after a goal 2.8.2 completed", async () => {
    loadSavedState(saved.completed);
    actAs("t2_ann", goalPostId);
    const loaded = await send("/api/init");
    expect(loaded.body.state?.completedTime).toBe(
      Number(saved.completed.hashes.subscriber_goals.t3_p1_completed_time),
    );
    await upgrade();
    await cron(1);
    await cron(1, 22 * hour);
    // Not early: the 24 hours count from the completion 2.8.2 saved.
    expect([...world.redditImpl.posts.keys()]).toEqual([goalPostId]);

    await cron(6, hour);
    const posts = [...world.redditImpl.posts.keys()];
    expect(posts).toHaveLength(2);
    expect(world.redditImpl.highlights.map(({ postId }) => postId)).toEqual([
      posts[1],
    ]);
    // The highlight repair reschedules itself during the 24 hours. That must
    // not be reported as a cron failure.
    expect(
      diagnosticLines(vi.mocked(console.warn), "cron_action_failed"),
    ).toEqual([]);
  });
});
