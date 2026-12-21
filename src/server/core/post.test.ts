import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  reddit: {
    submitCustomPost: vi.fn(),
  },
}));

vi.mock("@devvit/web/server", () => ({
  EntrypointHeight: {
    HEIGHT_UNSPECIFIED: 0,
    REGULAR: 1,
  },
  reddit: hoisted.reddit,
}));

import { EntrypointHeight } from "@devvit/web/server";
import { applyGoalPostFrameStyle, createGoalPost } from "./post";

describe("createGoalPost", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.reddit.submitCustomPost.mockResolvedValue({ id: "t3_newpost" });
  });

  it.each([
    ["regular", "subscriber-goal-v1", 250],
    ["short", "subscriber-goal-v1", 250],
    ["tiny", "subscribe-only-v1", null],
    ["cta", "cta-only-v1", null],
  ] as const)(
    "stores only public %s snapshot fields alongside the submission marker",
    async (postHeight, postKind, target) => {
      const action = {
        type: "link",
        buttonText: "Read more",
        url: "https://example.org/",
        colorTheme: "green",
      } as const;
      const snapshot = {
        // Compact layouts must discard even an explicitly supplied target.
        target: 250,
        colorTheme: "blue",
        headerText: "界".repeat(120),
        afterSubscribeAction: { ...action, userId: "t2_private" },
        afterSubscribePreset: "web-link",
        recentSubscriber: "private",
        subscribers: 123,
        completedTime: 1,
        subscribed: true,
        autoCreateNextGoal: true,
      } as const;
      await createGoalPost({
        title: "Welcome!",
        subredditName: "ExampleSub",
        textFallback: "Fallback",
        postHeight,
        language: "es",
        submissionMarker: "marker",
        snapshot,
      });
      const data = hoisted.reddit.submitCustomPost.mock.calls[0]?.[0].postData;
      expect(data).toEqual({
        postKind,
        submissionMarker: "marker",
        goal: {
          v: 1,
          target,
          postHeight,
          colorTheme: "blue",
          language: "es",
          headerText: target === null ? null : snapshot.headerText,
          afterSubscribeAction: action,
          afterSubscribePreset: "web-link",
        },
      });
      expect(
        new TextEncoder().encode(JSON.stringify(data)).length,
      ).toBeLessThanOrEqual(2048);
    },
  );

  it("drops only the snapshot when the submission marker pushes Post Data over budget", async () => {
    const params = {
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: "Fallback",
      language: "en",
      snapshot: {
        target: 250,
        colorTheme: "red",
        headerText: null,
        afterSubscribeAction: {
          type: "link",
          buttonText: "Read more",
          colorTheme: "blue",
          url: "https://example.org/" + "x".repeat(1600),
        },
        afterSubscribePreset: "web-link",
      },
    } as const;
    const submissionMarker = "43fd8e56-f74f-4fe9-9831-101635080195";
    const bytes = (data: unknown) =>
      new TextEncoder().encode(JSON.stringify(data)).length;

    await createGoalPost(params);
    const data = hoisted.reddit.submitCustomPost.mock.calls[0]?.[0].postData;
    expect(data.goal.target).toBe(250);
    expect(bytes(data)).toBeLessThanOrEqual(1900);
    expect(bytes({ ...data, submissionMarker })).toBeGreaterThan(1900);

    await createGoalPost({ ...params, submissionMarker });
    expect(hoisted.reddit.submitCustomPost.mock.calls[1]?.[0].postData).toEqual(
      {
        postKind: "subscriber-goal-v1",
        submissionMarker,
      },
    );
  });

  it("omits an oversized UTF-8 snapshot without losing the marker or retrying submission", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await createGoalPost({
        title: "Welcome!",
        subredditName: "ExampleSub",
        textFallback: "Fallback",
        postHeight: "regular",
        language: "en",
        submissionMarker: "marker",
        snapshot: {
          target: 250,
          colorTheme: "red",
          headerText: "界".repeat(120),
          afterSubscribeAction: {
            type: "link",
            buttonText: "Learn more",
            url: "https://example.org/" + "x".repeat(1450),
            colorTheme: "blue",
          },
          afterSubscribePreset: "web-link",
        },
      });
      expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledOnce();
      expect(
        hoisted.reddit.submitCustomPost.mock.calls[0]?.[0].postData,
      ).toEqual({ postKind: "subscriber-goal-v1", submissionMarker: "marker" });
      expect(warn.mock.calls.flat().join(" ")).toContain(
        "goal_snapshot_omitted",
      );
      expect(warn.mock.calls.flat().join(" ")).not.toContain("example.org");
    } finally {
      warn.mockRestore();
    }
  });

  it("submits custom posts as the app by default", async () => {
    await createGoalPost({
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: "Fallback text",
    });

    expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledWith({
      title: "Welcome!",
      subredditName: "ExampleSub",
      entry: "default",
      postData: { postKind: "subscriber-goal-v1" },
      styles: { height: EntrypointHeight.REGULAR },
      textFallback: { text: "Fallback text" },
    });
  });

  it("forwards the Subscriber Goal flair during submission", async () => {
    await createGoalPost({
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: "Fallback text",
      flairId: "flair_subgoal",
    });

    expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledWith(
      expect.objectContaining({ flairId: "flair_subgoal" }),
    );
  });

  it("stores an opaque submission marker alongside the post kind", async () => {
    await createGoalPost({
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: "Fallback text",
      submissionMarker: "opaque-marker",
    });

    expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledWith(
      expect.objectContaining({
        postData: {
          postKind: "subscriber-goal-v1",
          submissionMarker: "opaque-marker",
        },
      }),
    );
  });

  it("uses runAs USER with required user generated content when submitAsUser is true", async () => {
    await createGoalPost({
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: "Fallback text",
      submitAsUser: true,
    });

    expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledWith({
      title: "Welcome!",
      subredditName: "ExampleSub",
      entry: "default",
      postData: { postKind: "subscriber-goal-v1" },
      styles: { height: EntrypointHeight.REGULAR },
      textFallback: { text: "Fallback text" },
      runAs: "USER",
      userGeneratedContent: {
        text: "Subscriber Goal post: Welcome!",
      },
    });
  });

  it("submits short posts with regular height before post-creation style repair", async () => {
    await createGoalPost({
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: "Fallback text",
      postHeight: "short",
    });

    expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledWith({
      title: "Welcome!",
      subredditName: "ExampleSub",
      entry: "default",
      postData: { postKind: "subscriber-goal-v1" },
      styles: { height: EntrypointHeight.REGULAR },
      textFallback: { text: "Fallback text" },
    });
  });

  it("submits Tiny posts through the dedicated subscribe-only entrypoint", async () => {
    await createGoalPost({
      title: "Subscribe",
      subredditName: "ExampleSub",
      textFallback: "Join r/ExampleSub",
      postHeight: "tiny",
    });

    expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: "subscribe-only",
        postData: { postKind: "subscribe-only-v1" },
        styles: { height: 0, heightPixels: 100 },
      }),
    );
  });

  it("submits CTA-only posts through the 100px compact entrypoint", async () => {
    await createGoalPost({
      title: "Create a post",
      subredditName: "ExampleSub",
      textFallback: "Create a New Post",
      postHeight: "cta",
    });

    expect(hoisted.reddit.submitCustomPost).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: "subscribe-only",
        postData: { postKind: "cta-only-v1" },
        styles: { height: 0, heightPixels: 100 },
      }),
    );
  });

  it("applies heightPixels through post-creation styles for short posts", async () => {
    const post = {
      id: "t3_newpost",
      setCustomPostStyles: vi.fn(),
    };

    await applyGoalPostFrameStyle(post, "short");

    expect(post.setCustomPostStyles).toHaveBeenCalledWith({
      height: EntrypointHeight.HEIGHT_UNSPECIFIED,
      heightPixels: 234,
    });
  });

  it("applies heightPixels through post-creation styles for tiny posts", async () => {
    const post = {
      id: "t3_newpost",
      setCustomPostStyles: vi.fn(),
    };

    await applyGoalPostFrameStyle(post, "tiny");

    expect(post.setCustomPostStyles).toHaveBeenCalledWith({
      height: EntrypointHeight.HEIGHT_UNSPECIFIED,
      heightPixels: 100,
    });
  });

  it("applies 100px post-creation styles for CTA-only posts", async () => {
    const post = { id: "t3_newpost", setCustomPostStyles: vi.fn() };

    await applyGoalPostFrameStyle(post, "cta");

    expect(post.setCustomPostStyles).toHaveBeenCalledWith({
      height: EntrypointHeight.HEIGHT_UNSPECIFIED,
      heightPixels: 100,
    });
  });

  it("does not apply post-creation styles for regular posts", async () => {
    const post = {
      id: "t3_newpost",
      setCustomPostStyles: vi.fn(),
    };

    await applyGoalPostFrameStyle(post, "regular");

    expect(post.setCustomPostStyles).not.toHaveBeenCalled();
  });

  it("logs and continues when short post style application fails", async () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const post = {
      id: "t3_newpost",
      setCustomPostStyles: vi.fn(async () => {
        throw new Error("style denied");
      }),
    };

    await expect(
      applyGoalPostFrameStyle(post, "short"),
    ).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/post_style_failed.*style denied.*stack/),
    );
  });
});
