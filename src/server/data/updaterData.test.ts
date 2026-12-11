import { describe, expect, it } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { getQueuedUpdatesPage, queueUpdate } from "./updaterData";

describe("getQueuedUpdatesPage (#398)", () => {
  it("returns one page from a score, oldest first, without posts queued after the bound", async () => {
    const redis = new FakeRedisImpl() as unknown as RedisClient;
    await queueUpdate(redis, "t3_c", new Date(3_000));
    await queueUpdate(redis, "t3_a", new Date(1_000));
    await queueUpdate(redis, "t3_b", new Date(2_000));
    await queueUpdate(redis, "t3_late", new Date(9_000));

    const page = (minScore: number, offset: number, count: number) =>
      getQueuedUpdatesPage(redis, { minScore, maxScore: 5_000, offset, count });
    expect(await page(0, 0, 2)).toEqual([
      { member: "t3_a", score: 1_000 },
      { member: "t3_b", score: 2_000 },
    ]);
    expect(await page(2_000, 0, 2)).toEqual([
      { member: "t3_b", score: 2_000 },
      { member: "t3_c", score: 3_000 },
    ]);
    expect(await page(2_000, 1, 2)).toEqual([{ member: "t3_c", score: 3_000 }]);
    expect(await page(3_001, 0, 2)).toEqual([]);
  });
});
