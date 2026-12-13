import { createDevvitTest } from "@devvit/test/server/vitest";
import { reddit, redis, type Post } from "@devvit/web/server";
import { expect, vi } from "vitest";
import { subscriberGoalPostKind } from "../../shared/postKind";
import {
  postGoalSuffix,
  postHeightSuffix,
  postKindSuffix,
  subscriberGoalsKey,
} from "../data/subGoalData";
import {
  getRegisteredSubscriberGoalPosts,
  registerSubscriberGoalPost,
} from "../data/subscriberGoalPostRegistry";
import { processPostRetirements } from "../jobs/postRetirement";
import { findValidSubscriberGoals } from "./goalDiscovery";
import { createGoalPost } from "./post";
import { retiredSubscriberGoalKeyPrefix } from "./postRetirement";

const test = createDevvitTest();

async function createDiscoveryFixture(
  subredditName: string,
  highlighted: boolean,
  appUsername = "testuser",
) {
  const created = await createGoalPost({
    title: "Subscriber Goal",
    subredditName,
    textFallback: "Help us reach our subscriber goal.",
  });
  const post = await reddit.getPostById(created.id);
  const subreddit = await reddit.getCurrentSubreddit();
  expect(
    post.subredditId === subreddit.id ||
      post.subredditName.toLowerCase() === subreddit.name.toLowerCase(),
    "the SDK post belongs to the current subreddit",
  ).toBe(true);
  expect(post.authorName).toBe("testuser");
  expect(post).not.toHaveProperty("postData");
  expect(post).not.toHaveProperty("customPostData");
  await expect(post.getPostData()).resolves.toMatchObject({
    postKind: subscriberGoalPostKind,
  });
  await redis.hDel(
    subscriberGoalsKey,
    [postGoalSuffix, postHeightSuffix, postKindSuffix].map(
      (suffix) => `${post.id}${suffix}`,
    ),
  );
  const subredditMethods = Object.getPrototypeOf(subreddit) as typeof subreddit;
  vi.spyOn(subredditMethods, "getHighlightedPosts").mockResolvedValue(
    highlighted ? [{ postId: post.id }] : [],
  );
  vi.spyOn(reddit, "getAppUser").mockResolvedValue({
    username: appUsername,
  } as NonNullable<Awaited<ReturnType<typeof reddit.getAppUser>>>);

  const submitPost = vi.spyOn(reddit, "submitPost");
  const submitCustomPost = vi.spyOn(reddit, "submitCustomPost");
  return {
    post,
    findGoals: () => findValidSubscriberGoals(reddit, redis, Date.now(), false),
    expectNoSubmission: () => {
      expect(submitPost).not.toHaveBeenCalled();
      expect(submitCustomPost).not.toHaveBeenCalled();
    },
  };
}

async function expectStoredState(postId: string, registered: boolean) {
  expect
    .soft(await redis.get(`${retiredSubscriberGoalKeyPrefix}:${postId}`))
    .toBeUndefined();
  expect
    .soft(await getRegisteredSubscriberGoalPosts(redis))
    .toEqual(registered ? [postId] : []);
}

function identities({
  candidates,
}: Awaited<ReturnType<typeof findValidSubscriberGoals>>) {
  return candidates.map(({ postId, classification }) => ({
    postId,
    classification,
  }));
}

test("R1 admits the highlighted legacy goal and preserves it on replay", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    true,
  );
  const first = await findGoals();
  expect
    .soft(first.candidates)
    .toEqual([
      expect.objectContaining({ postId: post.id, source: "highlighted" }),
    ]);
  await expectStoredState(post.id, true);
  expect(identities(await findGoals())).toEqual(identities(first));
  await expectStoredState(post.id, true);
  expectNoSubmission();
});

test("R2 admits the registered legacy goal without retiring it", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    false,
  );
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  const first = await findGoals();
  expect
    .soft(first.candidates)
    .toEqual([
      expect.objectContaining({ postId: post.id, source: "registered" }),
    ]);
  await expectStoredState(post.id, true);
  expect(identities(await findGoals())).toEqual(identities(first));
  await expectStoredState(post.id, true);
  expectNoSubmission();
});

test("U warns and preserves the registered goal when its developer data is unavailable", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    false,
  );
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  const readError = new Error("14 UNAVAILABLE: upstream connect error");
  const postMethods = Object.getPrototypeOf(post) as Post;
  const readPostData = postMethods.getPostData;
  vi.spyOn(postMethods, "getPostData").mockImplementation(function (
    this: Post,
  ) {
    return this.id === post.id
      ? Promise.reject(readError)
      : readPostData.call(this);
  });
  const warn = vi.spyOn(console, "warn");

  for (const attempt of [1, 2]) {
    expect((await findGoals()).candidates).toEqual([]);
    await expectStoredState(post.id, true);
    expect
      .soft(
        warn.mock.calls.filter(
          ([line]) =>
            typeof line === "string" &&
            line.startsWith("[diagnostic] ") &&
            line.includes(`"postId":"${post.id}"`) &&
            line.includes(readError.message),
        ),
      )
      .toHaveLength(attempt);
  }
  expectNoSubmission();
});

test("G1 admits the highlighted post with a Redis goal record without reading developer data", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    true,
  );
  await redis.hSet(subscriberGoalsKey, {
    [`${post.id}${postKindSuffix}`]: subscriberGoalPostKind,
    [`${post.id}${postHeightSuffix}`]: "regular",
  });
  const postMethods = Object.getPrototypeOf(post) as Post;
  const readPostData = vi.spyOn(postMethods, "getPostData");
  expect((await findGoals()).candidates).toEqual([
    expect.objectContaining({ postId: post.id, isHighlighted: true }),
  ]);
  expect(readPostData).not.toHaveBeenCalled();
  await expectStoredState(post.id, true);
  expectNoSubmission();
});

test("G2 ignores a highlighted post from a different author without retiring it", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    true,
    "someoneelse",
  );
  expect((await findGoals()).candidates).toEqual([]);
  await expectStoredState(post.id, false);
  expectNoSubmission();
});

// #346 (D13, D26, R-S9-19): a lookup miss is a candidate, never proof.
test("keeps a registered goal as an unknown incumbent on an unconfirmed S10 miss, on replay too", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    false,
  );
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  const lookup = vi.spyOn(reddit, "getPostById").mockRejectedValue(
    Object.assign(new Error(`5 NOT_FOUND: post ${post.id} has been deleted`), {
      code: 5,
    }),
  );
  const info = vi.spyOn(console, "info");

  for (let run = 0; run < 2; run += 1) {
    const result = await findGoals();
    expect.soft(result.unknownPostIds).toEqual([post.id]);
    expect.soft(result.candidates).toEqual([]);
    expect.soft(result.stalePruned).toBe(0);
    expect.soft(result.failed).toBe(0);
    await expectStoredState(post.id, true);
  }
  // The first read plus one confirming read per run.
  expect(lookup).toHaveBeenCalledTimes(4);
  expect(info).toHaveBeenCalledWith(
    expect.stringMatching(
      /goal_discovery_post_unavailable.*"source":"registered".*"reason":"recheck_unavailable"/,
    ),
  );
  expectNoSubmission();
});

test("retires a registered goal only when a fresh read shows author deletion (#346)", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    false,
  );
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  vi.spyOn(reddit, "getPostById")
    .mockRejectedValueOnce(Object.assign(new Error("gone"), { status: 404 }))
    .mockResolvedValueOnce({ ...post, removedByCategory: "deleted" } as Post);

  const result = await findGoals();

  expect.soft(result.unknownPostIds).toEqual([]);
  expect.soft(result.stalePruned).toBe(1);
  expect
    .soft(
      JSON.parse(
        (await redis.get(`${retiredSubscriberGoalKeyPrefix}:${post.id}`)) ??
          "{}",
      ),
    )
    .toMatchObject({ reason: "removedByCategory:deleted" });
  expect(await getRegisteredSubscriberGoalPosts(redis)).toEqual([]);
  expectNoSubmission();
});

test("finishes a retirement that stopped partway, keeping its first reason (R-W5-19, #346)", async ({
  subredditName,
}) => {
  const { post, findGoals, expectNoSubmission } = await createDiscoveryFixture(
    subredditName,
    false,
  );
  await registerSubscriberGoalPost(redis, post.id, post.createdAt);
  const tombstone = JSON.stringify({
    reason: "app_menu_deletion",
    retiredAt: 7,
  });
  await redis.set(`${retiredSubscriberGoalKeyPrefix}:${post.id}`, tombstone);
  const lookup = vi.spyOn(reddit, "getPostById");

  await findGoals();
  await findGoals();

  expect(lookup).not.toHaveBeenCalled();
  expect(await getRegisteredSubscriberGoalPosts(redis)).toEqual([post.id]);
  await processPostRetirements(redis, Date.now() + 20_000, vi.fn());
  expect(await getRegisteredSubscriberGoalPosts(redis)).toEqual([]);
  expect(await redis.get(`${retiredSubscriberGoalKeyPrefix}:${post.id}`)).toBe(
    tombstone,
  );
  expectNoSubmission();
});
