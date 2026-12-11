import { describe, expect, it } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { getQueuedUpdatesPage, queueUpdate } from "./updaterData";

describe("getQueuedUpdatesPage (#398)", () => {
  it("returns one page, oldest first, without posts queued after the bound", async () => {
    const redis = new FakeRedisImpl() as unknown as RedisClient;
    await queueUpdate(redis, "t3_c", new Date(3_000));
    await queueUpdate(redis, "t3_a", new Date(1_000));
    await queueUpdate(redis, "t3_b", new Date(2_000));
    await queueUpdate(redis, "t3_late", new Date(9_000));

    expect(await getQueuedUpdatesPage(redis, 5_000, 0, 2)).toEqual([
      "t3_a",
      "t3_b",
    ]);
    expect(await getQueuedUpdatesPage(redis, 5_000, 2, 2)).toEqual(["t3_c"]);
    expect(await getQueuedUpdatesPage(redis, 5_000, 3, 2)).toEqual([]);
  });
});
