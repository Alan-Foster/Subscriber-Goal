import { beforeEach, expect, it, vi } from "vitest";
import { createFaultWorld, Gate } from "../testing/faultHarness";
import type { RedditClient } from "../types";
import { inspectPostData } from "./internalUi.postDataProbe";

const actor = { id: "t2_mod", username: "Mod" };
const ctx = {
  subredditId: "t5_test" as const,
  subredditName: "testsub",
  userId: "t2_mod" as const,
};
const postId = "t3_probe";
const goal = {
  v: 1,
  postHeight: "tiny",
  target: null,
  headerText: null,
  language: "en",
  colorTheme: "blue",
  afterSubscribePreset: "web-link",
  afterSubscribeAction: {
    type: "link",
    colorTheme: "blue",
    buttonText: "Private text",
    url: "https://example.org/private",
  },
};
const snapshot = {
  postKind: "subscribe-only-v1",
  submissionMarker: "private-marker",
  goal,
};
let world: ReturnType<typeof createFaultWorld>;
beforeEach(() => {
  world = createFaultWorld();
  world.redditImpl.currentUser = actor;
  world.redditImpl.moderators.push({ ...actor, permissions: ["posts"] });
  world.redditImpl.addPost({ id: postId, postData: snapshot });
});
const check = (id = postId, baseline = "") =>
  inspectPostData(world.reddit as unknown as RedditClient, ctx, {
    postId: id,
    baseline,
  });

it("compares a known post independently of Redis and detects an action-only change without exposing content", async () => {
  const first = await check("probe");
  expect(first).toMatchObject({ outcome: "baseline", layout: "tiny" });
  expect(first.code).toMatch(/^[a-f0-9]{16}$/);
  const post = world.redditImpl.posts.get(postId)!;
  post.postData = {
    ...snapshot,
    goal: {
      ...goal,
      afterSubscribeAction: {
        url: goal.afterSubscribeAction.url,
        type: "link",
        buttonText: "Private text",
        colorTheme: "blue",
      },
    },
  };
  expect((await check(postId, first.code)).outcome).toBe("match");
  post.postData = {
    ...snapshot,
    goal: {
      ...goal,
      afterSubscribeAction: {
        ...goal.afterSubscribeAction,
        url: "https://example.org/other",
      },
    },
  };
  expect((await check(postId, first.code)).outcome).toBe("changed");
  expect(JSON.stringify(first)).not.toMatch(/private|example.org/i);
  expect(world.plan.log.some((call) => call.target === "redis")).toBe(false);
});
it.each([
  ["regular", "subscriber-goal-v1", 250],
  ["short", "subscriber-goal-v1", 250],
  ["cta", "cta-only-v1", null],
] as const)(
  "recognizes %s but binds the baseline to one ID",
  async (postHeight, postKind, target) => {
    const postData = { postKind, goal: { ...goal, postHeight, target } };
    world.redditImpl.posts.get(postId)!.postData = postData;
    world.redditImpl.addPost({ id: "t3_other", postData });
    const first = await check();
    expect(first.layout).toBe(postHeight);
    expect((await check("other", first.code)).outcome).toBe("changed");
  },
);
it("treats undefined from the SDK as inconclusive even when the post itself is readable", async () => {
  vi.spyOn(world.redditImpl, "getPostData").mockResolvedValueOnce(undefined);
  expect(await check()).toEqual({ outcome: "no_data" });
  expect((await check()).outcome).toBe("baseline");
});

it("separates empty data, kind-only legacy data, incomplete and future snapshots", async () => {
  const post = world.redditImpl.posts.get(postId)!;
  for (const [data, outcome] of [
    [{}, "no_data"],
    [{ postKind: snapshot.postKind }, "kind_only"],
    [{ ...snapshot, goal: { v: 1 } }, "invalid"],
    [{ ...snapshot, goal: { ...goal, v: 2 } }, "unsupported"],
  ] as const) {
    post.postData = data;
    expect((await check()).outcome).toBe(outcome);
  }
});
it("rejects bad input and unauthorized or unrelated posts before any Post Data lookup", async () => {
  expect((await check("bad/id")).outcome).toBe("invalid_input");
  expect((await check(postId, "x")).outcome).toBe("invalid_input");
  const post = world.redditImpl.posts.get(postId)!;
  post.removedByCategory = "deleted";
  expect((await check()).outcome).toBe("unavailable");
  delete post.removedByCategory;
  post.authorName = "other";
  expect((await check()).outcome).toBe("out_of_scope");
  post.authorName = "subscriber-goal";
  post.subredditId = "t5_other";
  expect((await check()).outcome).toBe("out_of_scope");
  world.redditImpl.moderators.length = 0;
  expect((await check()).outcome).toBe("unauthorized");
  expect(world.plan.calls("reddit", "getPostData")).toHaveLength(0);
});
it.each([
  ["7 PERMISSION_DENIED: 403 Forbidden: private", "denied"],
  ["timeout", "read_failed"],
])("reports %s without printing upstream content", async (message, outcome) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    world.plan.add({
      target: "reddit",
      method: "getPostData",
      mode: "throw",
      error: new Error(message + " sensitive-url"),
    });
    expect((await check()).outcome).toBe(outcome);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sensitive-url");
  } finally {
    warn.mockRestore();
  }
});

it("bounds stalled Post Data reads and allows a fresh check after the timeout", async () => {
  vi.useFakeTimers();
  const gate = new Gate();
  world.plan.add({
    target: "reddit",
    method: "getPostData",
    mode: "pause",
    gate,
  });
  try {
    const pending = check();
    await gate.reached;
    await vi.advanceTimersByTimeAsync(6000);
    expect(await pending).toEqual({ outcome: "read_failed" });
    gate.release();
    expect((await check()).outcome).toBe("baseline");
  } finally {
    gate.release();
    vi.useRealTimers();
  }
});
