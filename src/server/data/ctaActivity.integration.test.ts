import { createDevvitTest } from "@devvit/test/server/vitest";
import { redis } from "@devvit/web/server";
import { expect } from "vitest";
import { recordCommunityPostCreated } from "./ctaActivity";
const test = createDevvitTest();
test("the pinned SDK stores a single UTC member with nine-day expiry", async () => {
  const at = Date.UTC(2026, 11, 1);
  const key = "community_post_activity:" + at;
  const before = Math.floor(Date.now() / 1000);
  await recordCommunityPostCreated(redis, "t3_one", at);
  await recordCommunityPostCreated(redis, "t3_one", at);
  expect(await redis.zCard(key)).toBe(1);
  expect(await redis.zScore(key, "t3_one")).toBe(at);
  const expires = await redis.expireTime(key);
  expect(expires).toBeGreaterThanOrEqual(before + 9 * 86400 - 1);
  expect(expires).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000) + 9 * 86400);
});
