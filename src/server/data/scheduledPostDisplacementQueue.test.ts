import { describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import {
  displacementPendingKey,
  displacementWaitMs,
  enqueueDisplacementCheck,
  scheduledPostDisplacementKey,
} from "./scheduledPostDisplacementQueue";

const postId = "t3_goal" as const;
const transactionConflict = () =>
  new Error("2 UNKNOWN: redis: transaction failed");

async function firstExecOutcome(
  redis: FakeRedisImpl,
  outcome: unknown,
  beforeExec?: () => Promise<void>,
) {
  const originalWatch = redis.watch.bind(redis);
  vi.spyOn(redis, "watch").mockImplementationOnce(async (...keys) => {
    const tx = await originalWatch(...keys);
    return {
      ...tx,
      exec: async () => {
        await beforeExec?.();
        if (outcome instanceof Error) throw outcome;
        return outcome as unknown[];
      },
    };
  });
}

describe("enqueueDisplacementCheck", () => {
  it("writes the hash and index together as a positive control", async () => {
    const redis = new FakeRedisImpl();

    await enqueueDisplacementCheck(
      redis as unknown as RedisClient,
      postId,
      1000,
    );

    expect(await redis.hGet(scheduledPostDisplacementKey, postId)).toBe("1000");
    expect(await redis.zScore(displacementPendingKey, postId)).toBe(
      1000 + displacementWaitMs,
    );
  });

  it.each([transactionConflict(), null, []])(
    "retries after a thrown, null, or empty transaction conflict",
    async (outcome) => {
      const redis = new FakeRedisImpl();
      await firstExecOutcome(redis, outcome, async () => {
        await redis.hSet(scheduledPostDisplacementKey, { [postId]: "2000" });
        await redis.zAdd(displacementPendingKey, {
          member: postId,
          score: 2000 + displacementWaitMs,
        });
      });

      await enqueueDisplacementCheck(
        redis as unknown as RedisClient,
        postId,
        1000,
      );

      expect(await redis.hGet(scheduledPostDisplacementKey, postId)).toBe(
        "1000",
      );
      expect(await redis.zScore(displacementPendingKey, postId)).toBe(
        1000 + displacementWaitMs,
      );
    },
  );

  it("does not retry or write after an unrelated error", async () => {
    const redis = new FakeRedisImpl();
    await firstExecOutcome(redis, new Error("ECONNRESET"));

    await expect(
      enqueueDisplacementCheck(redis as unknown as RedisClient, postId, 1000),
    ).rejects.toThrow("ECONNRESET");
    expect(
      await redis.hGet(scheduledPostDisplacementKey, postId),
    ).toBeUndefined();
    expect(await redis.zScore(displacementPendingKey, postId)).toBeUndefined();
  });

  it("throws the existing exhausted error after five conflicts", async () => {
    const redis = new FakeRedisImpl();
    const originalWatch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementation(async (...keys) => {
      const tx = await originalWatch(...keys);
      return {
        ...tx,
        exec: async () => {
          throw transactionConflict();
        },
      };
    });

    await expect(
      enqueueDisplacementCheck(redis as unknown as RedisClient, postId, 1000),
    ).rejects.toThrow(
      "Scheduled displacement checks changed during every update attempt.",
    );
  });

  it("is replay-safe after a successful retry", async () => {
    const redis = new FakeRedisImpl();
    await enqueueDisplacementCheck(
      redis as unknown as RedisClient,
      postId,
      1000,
    );
    await enqueueDisplacementCheck(
      redis as unknown as RedisClient,
      postId,
      1000,
    );

    expect(await redis.zCard(displacementPendingKey)).toBe(1);
    expect(await redis.hGet(scheduledPostDisplacementKey, postId)).toBe("1000");
  });
});
