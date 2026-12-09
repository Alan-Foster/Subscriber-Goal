import { createDevvitTest } from "@devvit/test/server/vitest";
import { redis } from "@devvit/web/server";
import { expect } from "vitest";
import { acquireRedisLock, releaseOwnedRedisLock } from "./redisOwnedLock";

const test = createDevvitTest();
const key = "test:owned-lock";
const ttlMs = 30_000;

test("SET NX leaves the existing value in place and resolves on contention", async () => {
  await redis.set(key, "a", { nx: true });
  await redis.set(key, "b", { nx: true });

  await expect(redis.get(key)).resolves.toBe("a");
});

test("acquires a free lock and returns undefined when another token holds it", async () => {
  await expect(
    acquireRedisLock(redis, key, ttlMs, { token: "owner" }),
  ).resolves.toBe("owner");
  await expect(
    acquireRedisLock(redis, key, ttlMs, { token: "contender" }),
  ).resolves.toBeUndefined();
});

test("allows another caller to acquire the lock after the owner releases it", async () => {
  const owner = "owner";
  await acquireRedisLock(redis, key, ttlMs, { token: owner });

  await expect(releaseOwnedRedisLock(redis, key, owner)).resolves.toBe(true);
  await expect(
    acquireRedisLock(redis, key, ttlMs, { token: "successor" }),
  ).resolves.toBe("successor");
});

test("leaves the lock in place when the release token does not own it", async () => {
  await acquireRedisLock(redis, key, ttlMs, { token: "owner" });

  await expect(releaseOwnedRedisLock(redis, key, "other")).resolves.toBe(false);
  await expect(redis.get(key)).resolves.toBe("owner");
});
