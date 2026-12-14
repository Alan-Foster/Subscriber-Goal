import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  appAccountHealthMaxRetryAttempts,
  readAppAccountHealthRetry,
  scheduleAppAccountHealthRetry,
} from "./appAccountHealthRetry";
import {
  findPendingSubscriberUserIdByUsername,
  getSubscriberTrackingGeneration,
  persistAcceptedSubscriberTracking,
} from "./subscriberTracking";
import { processSubscriberTrackingRepairs } from "./subscriberTrackingRepair";
import {
  subscriberTrackingPendingByOperationKey,
  subscriberTrackingGenerationKey,
  subscriberTrackingQueueKey,
  subscriberTrackingUsernameToUserIdKey,
} from "./subscriberTrackingKeys";
import { untrackSubscriberById } from "./subscriberStats";
import { subscriberGoalsKey } from "./subGoalData";

// Sweep 09A (#435): guards. Each held before the sweep; these pin it.
const client = (redis: FakeRedisImpl) => redis as unknown as RedisClient;

afterEach(() => {
  vi.restoreAllMocks();
});

const healthFields = {
  subredditName: "Sub",
  subredditId: "t5_sub",
  language: "en",
  lastError: "boom",
};

describe("app account health retry round trip (R-S5-03)", () => {
  it("reads back each scheduled retry, counting attempts until exhausted", async () => {
    const redis = new FakeRedisImpl();

    const first = await scheduleAppAccountHealthRetry(
      client(redis),
      1_000,
      healthFields,
    );
    const stored = await readAppAccountHealthRetry(client(redis));

    expect(first).toMatchObject({
      status: "pending",
      attempts: 1,
      previousStatus: undefined,
    });
    expect(stored).toMatchObject({
      ...healthFields,
      status: "pending",
      attempts: 1,
      nextRunAt: first.nextRunAt,
    });
    expect(first.nextRunAt).toBeGreaterThan(1_000);

    let last = first;
    for (let i = 1; i < appAccountHealthMaxRetryAttempts; i++)
      last = await scheduleAppAccountHealthRetry(
        client(redis),
        1_000,
        healthFields,
      );
    expect(last).toMatchObject({
      status: "exhausted",
      attempts: appAccountHealthMaxRetryAttempts,
      previousStatus: "pending",
    });
  });

  it("keeps the due time and attempt count when the read fails", async () => {
    const redis = new FakeRedisImpl();
    const saved = await scheduleAppAccountHealthRetry(
      client(redis),
      1_000,
      healthFields,
    );
    vi.spyOn(redis, "hGetAll").mockRejectedValueOnce(new Error("read failed"));

    await expect(
      scheduleAppAccountHealthRetry(client(redis), 2_000, healthFields),
    ).rejects.toThrow("read failed");

    expect(await readAppAccountHealthRetry(client(redis))).toMatchObject({
      attempts: 1,
      nextRunAt: saved.nextRunAt,
    });
  });
  // No concurrency case here: FakeRedisImpl.watch doesn't detect conflicts.
  // 08A's appAccountHealth tests cover the watched write.
});

describe("malformed pending username ownership (R-S9-16)", () => {
  it("is never adopted as a user ID and is not deleted by another user's erasure", async () => {
    const redis = new FakeRedisImpl();
    await redis.hSet(subscriberTrackingUsernameToUserIdKey, { alice: "{}" });
    vi.spyOn(globalThis.console, "warn").mockImplementation(() => {});

    expect(
      await findPendingSubscriberUserIdByUsername(client(redis), "Alice"),
    ).toBeUndefined();
    await untrackSubscriberById(client(redis), "t2_other", "Alice");

    expect(
      await redis.hGet(subscriberTrackingUsernameToUserIdKey, "alice"),
    ).toBe("{}");
  });

  it("a well-formed record for the same name resolves (positive control)", async () => {
    const redis = new FakeRedisImpl();
    await redis.hSet(subscriberTrackingUsernameToUserIdKey, {
      alice: JSON.stringify({ userId: "t2_alice" }),
    });

    expect(
      await findPendingSubscriberUserIdByUsername(client(redis), "Alice"),
    ).toBe("t2_alice");
  });
});

describe("accepted join behind an erasure fence", () => {
  const accept = (redis: FakeRedisImpl, erasureGeneration: string) =>
    persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-1",
      userId: "t2_u",
      postId: "t3_post",
      username: "Alice",
      subscribers: 101,
      timestamp: 1_000,
      shareUsername: true,
      erasureGeneration,
    });

  it("is rejected before any write when its generation is stale", async () => {
    const redis = new FakeRedisImpl();
    await redis.set(subscriberTrackingGenerationKey("t2_u"), "gen-new");
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    expect(generation).toBe("gen-new");

    await expect(accept(redis, "gen-old")).rejects.toThrow(
      "subscriber_tracking_invalidated_by_erasure",
    );

    expect(
      await redis.hGet(subscriberTrackingPendingByOperationKey, "op-1"),
    ).toBeUndefined();
  });

  it("is accepted with the current generation (positive control)", async () => {
    const redis = new FakeRedisImpl();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );

    await accept(redis, generation);

    expect(
      await redis.hGet(subscriberTrackingPendingByOperationKey, "op-1"),
    ).toBeDefined();
  });
});

describe("tracking repair with one unreadable entry", () => {
  it("removes and logs the unreadable entry and still applies the valid one", async () => {
    const redis = new FakeRedisImpl();
    const generation = await getSubscriberTrackingGeneration(
      client(redis),
      "t2_u",
    );
    await persistAcceptedSubscriberTracking(client(redis), {
      operationId: "op-good",
      userId: "t2_u",
      postId: "t3_post",
      username: "Alice",
      subscribers: 101,
      timestamp: 1_000,
      shareUsername: true,
      erasureGeneration: generation,
    });
    await redis.hSet(subscriberTrackingPendingByOperationKey, {
      "op-bad": "{not json",
    });
    await redis.zAdd(subscriberTrackingQueueKey, {
      member: "op-bad",
      score: 0,
    });
    vi.spyOn(globalThis.console, "warn").mockImplementation(() => {});

    await processSubscriberTrackingRepairs(client(redis), {
      nowMs: 10_000_000,
    });

    expect(
      await redis.hGet(subscriberGoalsKey, "t3_post_recent_subscriber"),
    ).toBe("Alice");
    expect(
      await redis.zScore(subscriberTrackingQueueKey, "op-bad"),
    ).toBeUndefined();
  });
});
