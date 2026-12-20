import { expect, it } from "vitest";
import { subscriberGoalPostKind } from "../../shared/postKind";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import {
  postAfterSubscribeActionSuffix,
  postAfterSubscribeUrlSuffix,
  postGoalSuffix,
  postKindSuffix,
  subscriberGoalsKey,
} from "./subGoalData";
import {
  initializePostKindMigration,
  processPostKindMigrationBatch,
} from "./postKindMigration";
import {
  initializeLegacyAfterSubscribeActionMigration,
  processLegacyAfterSubscribeActionMigrationBatch,
} from "./legacyAfterSubscribeActionMigration";

it("migrates goal kinds and missing actions once while preserving explicit links", async () => {
  const world = createFaultWorld();
  const redis = world.redis as unknown as RedisClient;
  const reddit = world.reddit as unknown as RedditClient;
  const subreddit = { name: "testsub", type: "public" };
  const first = world.redditImpl.addPost({ id: "t3_first" });
  const second = world.redditImpl.addPost({ id: "t3_second" });
  const ids = [first.id, second.id];
  const link = "https://www.reddit.com/r/testsub/wiki/index/";
  await redis.hSet(subscriberGoalsKey, {
    [first.id + postGoalSuffix]: "6000",
    [second.id + postGoalSuffix]: "7000",
    [second.id + postAfterSubscribeActionSuffix]: "link",
    [second.id + postAfterSubscribeUrlSuffix]: link,
  });
  const run = async () => {
    await initializePostKindMigration(redis, ids);
    await initializeLegacyAfterSubscribeActionMigration(redis, ids, subreddit);
    const kinds = await processPostKindMigrationBatch(reddit, redis);
    const actions = await processLegacyAfterSubscribeActionMigrationBatch(
      redis,
      subreddit,
    );
    return { kinds, actions };
  };
  expect(await run()).toMatchObject({
    kinds: { scanned: 2, failed: 0 },
    actions: {
      scanned: 2,
      convertedActionless: 1,
      preservedExplicit: 1,
      failed: 0,
    },
  });
  for (const post of [first, second]) {
    expect(post.postData.postKind).toBe(subscriberGoalPostKind);
    expect(await redis.hGet(subscriberGoalsKey, post.id + postKindSuffix)).toBe(
      subscriberGoalPostKind,
    );
  }
  expect(
    await redis.hGet(
      subscriberGoalsKey,
      first.id + postAfterSubscribeActionSuffix,
    ),
  ).toBe("top-post-day");
  expect(
    await redis.hGet(
      subscriberGoalsKey,
      second.id + postAfterSubscribeUrlSuffix,
    ),
  ).toBe(link);
  expect(await run()).toMatchObject({
    kinds: { scanned: 0 },
    actions: { scanned: 0 },
  });
});
