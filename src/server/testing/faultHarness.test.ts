import { describe, expect, it } from "vitest";
import { FaultPlan, FakeRedditImpl } from "./faultHarness";

describe("fault harness post data (R-W5-04)", () => {
  const subreddit = { id: "t5_example", name: "Example" } as never;

  it("reads post data through getPostData like the SDK", async () => {
    const reddit = new FakeRedditImpl(subreddit, new FaultPlan());
    const post = reddit.addPost({
      postData: { postKind: "subscriber-goal-v1" },
    });
    const fetched = await reddit.getPostById(post.id);
    await expect(fetched.getPostData()).resolves.toEqual({
      postKind: "subscriber-goal-v1",
    });
    // The legacy field stays readable for older tests.
    expect(fetched.postData).toEqual({ postKind: "subscriber-goal-v1" });
  });

  it("throws an injected getPostData fault once", async () => {
    const plan = new FaultPlan();
    const reddit = new FakeRedditImpl(subreddit, plan);
    const post = reddit.addPost({
      postData: { postKind: "subscriber-goal-v1" },
    });
    plan.add({
      target: "reddit",
      method: "post.getPostData",
      error: new Error("14 UNAVAILABLE: upstream connect error"),
    });

    await expect(post.getPostData()).rejects.toThrow("14 UNAVAILABLE");
    await expect(post.getPostData()).resolves.toEqual({
      postKind: "subscriber-goal-v1",
    });
  });
});
