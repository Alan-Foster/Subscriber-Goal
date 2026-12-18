import { createDevvitTest } from "@devvit/test/server/vitest";
import { redis } from "@devvit/web/server";
import { expect, vi } from "vitest";
import { diagnosticLines } from "../testing/diagnosticLines";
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

test("logs community_post_activity_not_recorded and writes nothing for empty postId or invalid createdAt", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const at = Date.UTC(2026, 11, 2);
  const key = "community_post_activity:" + at;
  try {
    await recordCommunityPostCreated(redis, "   ", at);
    await recordCommunityPostCreated(redis, "t3_bad_time", "not-a-date");

    const lines = diagnosticLines(warn, "community_post_activity_not_recorded");
    expect(lines).toHaveLength(2);
    expect(lines[0]?.reason).toBe("post_id_empty");
    expect(lines[1]?.reason).toBe("created_at_invalid");
    expect(await redis.zCard(key)).toBe(0);
  } finally {
    warn.mockRestore();
  }
});

test("stores concurrent distinct posts on the same UTC day and rejects when the Redis transaction fails", async () => {
  const at = Date.UTC(2026, 11, 3);
  const key = "community_post_activity:" + at;
  await Promise.all([
    recordCommunityPostCreated(redis, "t3_alpha", at),
    recordCommunityPostCreated(redis, "t3_beta", at + 1_000),
  ]);
  expect(await redis.zCard(key)).toBe(2);
  expect(await redis.zScore(key, "t3_alpha")).toBe(at);
  expect(await redis.zScore(key, "t3_beta")).toBe(at + 1_000);

  const watchSpy = vi
    .spyOn(redis, "watch")
    .mockRejectedValueOnce(new Error("redis_unavailable"));
  try {
    await expect(
      recordCommunityPostCreated(redis, "t3_gamma", at + 2_000),
    ).rejects.toThrow("redis_unavailable");
    expect(await redis.zScore(key, "t3_gamma")).toBeUndefined();
  } finally {
    watchSpy.mockRestore();
  }
});
