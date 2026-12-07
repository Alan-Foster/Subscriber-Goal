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
