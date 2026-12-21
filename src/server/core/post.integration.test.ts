import { createDevvitTest } from "@devvit/test/server/vitest";
import { reddit } from "@devvit/web/server";
import { expect } from "vitest";
import { subscriberGoalPostKind } from "../../shared/postKind";
import { createGoalPost } from "./post";

const test = createDevvitTest();

test("reads a new goal's developer data through the Devvit Post model", async ({
  subredditName,
}) => {
  const submissionMarker = "test-goal-submission";
  const created = await createGoalPost({
    title: "Subscriber Goal",
    subredditName,
    textFallback: "Help us reach our subscriber goal.",
    submissionMarker,
  });

  const post = await reddit.getPostById(created.id);

  await expect(post.getPostData()).resolves.toEqual({
    postKind: subscriberGoalPostKind,
    submissionMarker,
  });
});

test("reads the versioned short goal and its submission marker together", async ({
  subredditName,
}) => {
  const afterSubscribeAction = {
    type: "top-post-day",
    colorTheme: "blue",
    buttonText: "Ver publicación",
  } as const;
  const created = await createGoalPost({
    title: "Subscriber Goal",
    subredditName,
    textFallback: "Nuestra meta",
    submissionMarker: "short-goal",
    postHeight: "short",
    language: "es",
    snapshot: {
      target: 250,
      headerText: "¡Únete!",
      colorTheme: "blue",
      afterSubscribeAction,
      afterSubscribePreset: null,
    },
  });

  const post = await reddit.getPostById(created.id);
  await expect(post.getPostData()).resolves.toEqual({
    postKind: subscriberGoalPostKind,
    submissionMarker: "short-goal",
    goal: {
      v: 1,
      target: 250,
      headerText: "¡Únete!",
      colorTheme: "blue",
      language: "es",
      postHeight: "short",
      afterSubscribeAction,
      afterSubscribePreset: "top-post-day",
    },
  });
});
