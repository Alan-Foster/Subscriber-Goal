import { it, expect } from "vitest";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import {
  getSubGoalData,
  subscriberGoalsKey,
  postAfterSubscribeActionSuffix,
  postGoalSuffix,
} from "./subGoalStorage";
import {
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
  ctaOnlyPostKind,
} from "../../shared/postKind";

function fixture(postHeight = "regular") {
  const { redis: client } = createFaultWorld();
  const redis = client as unknown as RedisClient;
  const compact = postHeight === "tiny" || postHeight === "cta";
  const postKind =
    postHeight === "tiny"
      ? subscribeOnlyPostKind
      : postHeight === "cta"
        ? ctaOnlyPostKind
        : subscriberGoalPostKind;
  const goal = {
    v: 1,
    postHeight,
    target: compact ? null : 2350,
    headerText: compact ? null : "Welcome",
    language: "en",
    colorTheme: "blue",
    afterSubscribeAction: {
      type: "newest-post",
      colorTheme: "blue",
      buttonText: "Read our latest",
    },
    afterSubscribePreset: "newest-post",
  };
  const data = { postKind, goal };
  return {
    redis,
    data,
    read: () => getSubGoalData(redis, "t3_test", data, "post_view"),
  };
}

it.each(["tiny", "cta", "short", "regular"])(
  "recovers %s on repeat views only, without restoring automation",
  async (height) => {
    const { redis, data, read } = fixture(height);
    const recovered = await read();
    expect(recovered).toMatchObject({
      postHeight: height,
      postKind: data.postKind,
      goal: data.goal.target ?? 0,
      headerText: data.goal.headerText,
      afterSubscribeAction: data.goal.afterSubscribeAction,
      autoCreateNextGoal: false,
      completedTime: 0,
      recentSubscriber: null,
    });
    expect(await read()).toEqual(recovered);
    expect(
      (await getSubGoalData(redis, "t3_test", data)).afterSubscribeAction.type,
    ).toBe("disabled");
    expect(await redis.hGetAll(subscriberGoalsKey)).toEqual({});
  },
);
it.each([postGoalSuffix, postAfterSubscribeActionSuffix])(
  "preserves partial Redis configuration %s",
  async (suffix) => {
    const { redis, read } = fixture();
    await redis.hSet(subscriberGoalsKey, {
      ["t3_test" + suffix]: suffix === postGoalSuffix ? "450" : "disabled",
    });
    const data = await read();
    expect(data.goal).toBe(suffix === postGoalSuffix ? 450 : 0);
    expect(data.headerText).toBeNull();
  },
);
it.each([
  { v: 2 },
  { postHeight: "cta" },
  { target: -1 },
  {
    afterSubscribeAction: {
      type: "link",
      url: "http://example.org",
      buttonText: "Go here",
      colorTheme: "blue",
    },
  },
  { afterSubscribeAction: null },
])("ignores invalid snapshot %o", async (patch) => {
  const { data, read } = fixture();
  Object.assign(data.goal, patch);
  expect((await read()).goal).toBe(0);
});
it("restores a validated CTA link and refuses a mismatched action preset", async () => {
  const { data, read } = fixture("cta");
  const action = {
    type: "link",
    buttonText: "Read more",
    colorTheme: "blue",
    url: "https://example.org/community",
  };
  Object.assign(data.goal, {
    afterSubscribeAction: action,
    afterSubscribePreset: "web-link",
  });
  expect(await read()).toMatchObject({
    afterSubscribeAction: action,
    fromSnapshot: true,
  });
  data.goal.afterSubscribePreset = "top-post-day";
  expect((await read()).fromSnapshot).toBeUndefined();
});
it("keeps an intentionally disabled Tiny action disabled", async () => {
  const { data, read } = fixture("tiny");
  Object.assign(data.goal, {
    afterSubscribeAction: { type: "disabled" },
    afterSubscribePreset: null,
    colorTheme: "blue",
  });
  expect(await read()).toMatchObject({
    afterSubscribeAction: { type: "disabled" },
    colorTheme: "blue",
  });
});
