import { expect, it } from "vitest";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import {
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
  ctaOnlyPostKind,
} from "../../shared/postKind";
import { subscriberGoalsKey } from "../data/subGoalData";
import { onboardingSubscriberGoalStateKey } from "./onboardingState";
import { reconcileOnboardingForLifecycle } from "./onboardingLifecycle";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";

function priorInstallation() {
  const world = createFaultWorld();
  const reddit = world.reddit as unknown as RedditClient;
  const redis = world.redis as unknown as RedisClient;
  const nowMs = Date.now();
  for (const [id, postKind] of [
    ["t3_old", subscriberGoalPostKind],
    ["t3_button", ctaOnlyPostKind],
    ["t3_tiny", subscribeOnlyPostKind],
  ] as const) {
    world.redditImpl.addPost({
      id,
      createdAt: new Date(nowMs - 60000),
      postData: {
        postKind,
        ...(id === "t3_old"
          ? {
              goal: {
                v: 1,
                postHeight: "regular",
                target: 500,
                colorTheme: "blue",
                language: "en",
                headerText: null,
                afterSubscribeAction: {
                  type: "top-post-day",
                  buttonText: "View the Top Post Today",
                  colorTheme: "blue",
                },
                afterSubscribePreset: "top-post-day",
              },
            }
          : {}),
      },
    });
  }
  world.redditImpl.highlights.push(
    { postId: "t3_old" },
    { postId: "t3_button" },
  );
  return { world, reddit, redis, nowMs };
}
it("keeps unverified prior pins unresolved on install, upgrade and recurring repair", async () => {
  const { world, reddit, redis, nowMs } = priorInstallation();
  for (const lifecycleSource of ["install", "install", "upgrade"] as const) {
    expect(
      await reconcileOnboardingForLifecycle(reddit, redis, {
        lifecycleSource,
        nowMs,
      }),
    ).toMatchObject({ status: "unchanged", reason: "post_data_only" });
    expect(await redis.hGetAll(onboardingSubscriberGoalStateKey)).toEqual({});
  }
  for (const attempt of [0, 1]) {
    const repair = await ensureExistingSubscriberGoalHighlighted({
      reddit,
      redis,
      nowMs: nowMs + attempt * 60000,
      reconciliationContext: "repair",
    });
    expect(repair.status).toBe("missing");
    expect(repair.unknownPostIds?.slice().sort()).toEqual([
      "t3_button",
      "t3_old",
      "t3_tiny",
    ]);
    expect(repair.verificationResult).toBeUndefined();
  }
  expect(world.redditImpl.highlights.map((h) => h.postId)).toEqual([
    "t3_old",
    "t3_button",
  ]);
  expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(0);
});
it("selects a registered manual replacement and leaves both unverified highlights alone", async () => {
  const { world, reddit, redis, nowMs } = priorInstallation();
  await ensureExistingSubscriberGoalHighlighted({ reddit, redis, nowMs });
  world.redditImpl.addPost({
    id: "t3_new",
    createdAt: new Date(nowMs),
    postData: { postKind: subscriberGoalPostKind },
  });
  await redis.hSet(subscriberGoalsKey, {
    t3_new_post_kind: subscriberGoalPostKind,
    t3_new_post_height: "regular",
    t3_new_goal: "6000",
  });
  const result = await reconcileOnboardingForLifecycle(reddit, redis, {
    lifecycleSource: "upgrade",
    nowMs,
  });
  expect(result).toMatchObject({ status: "existing", postId: "t3_new" });
  expect(world.redditImpl.highlights.map((h) => h.postId).sort()).toEqual([
    "t3_button",
    "t3_new",
    "t3_old",
  ]);
});
