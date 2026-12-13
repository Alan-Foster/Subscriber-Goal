import { describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  countPendingCrossposts,
  crosspostDeletionDueKey,
  crosspostDeletionMarkersKey,
  crosspostListKey,
  getCrosspostPendingByRevisionKey,
  getCrosspostPendingByTimeKey,
  getCorrespondingPost,
  listDuePendingCrossposts,
  isProcessedRevision,
  processedRevisionsByTimeKey,
  processedRevisionsKey,
  removePendingCrosspost,
  removeCorrespondingPost,
  removeProcessedRevisions,
  storeCorrespondingPost,
  storeCrosspostDeletionMarker,
  storeProcessedRevision,
  upsertPendingCrosspost,
} from "./crosspostData";

type ZEntry = { member: string; score: number };

function scoreBound(value: number | string): number {
  if (value === "-inf") return -Infinity;
  if (value === "+inf" || value === "inf") return Infinity;
  return Number(value);
}

class InMemoryRedis {
  private hashes = new Map<string, Map<string, string>>();
  private sortedSets = new Map<string, Map<string, number>>();
  hGetAllCalls = 0;
  hLenCalls = 0;

  async hSet(key: string, fields: Record<string, string>): Promise<void> {
    const current = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(fields)) {
      current.set(field, value);
    }
    this.hashes.set(key, current);
  }

  async hGet(key: string, field: string): Promise<string | undefined> {
    return this.hashes.get(key)?.get(field);
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    this.hGetAllCalls += 1;
    const map = this.hashes.get(key) ?? new Map<string, string>();
    return Object.fromEntries(map.entries());
  }

  async hLen(key: string): Promise<number> {
    this.hLenCalls += 1;
    return this.hashes.get(key)?.size ?? 0;
  }

  async hDel(key: string, fields: string[]): Promise<void> {
    const map = this.hashes.get(key);
    if (!map) {
      return;
    }
    for (const field of fields) {
      map.delete(field);
    }
  }

  async zAdd(key: string, ...entries: ZEntry[]): Promise<void> {
    const current = this.sortedSets.get(key) ?? new Map<string, number>();
    for (const entry of entries) {
      current.set(entry.member, entry.score);
    }
    this.sortedSets.set(key, current);
  }

  async zRange(
    key: string,
    start: number | string,
    end: number | string,
    options?: { by?: string; limit?: { offset: number; count: number } },
  ): Promise<ZEntry[]> {
    const current = this.sortedSets.get(key) ?? new Map<string, number>();
    const sorted = [...current.entries()]
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) => a.score - b.score);
    if (options?.by === "score") {
      const inRange = sorted.filter(
        ({ score }) => score >= scoreBound(start) && score <= scoreBound(end),
      );
      const offset = options.limit?.offset ?? 0;
      return inRange.slice(offset, offset + (options.limit?.count ?? 1000));
    }
    const normalizedEnd = Number(end) < 0 ? sorted.length - 1 : Number(end);
    return sorted.slice(Number(start), normalizedEnd + 1);
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.sortedSets.get(key)?.get(member);
  }

  async zRem(key: string, members: string[]): Promise<void> {
    const current = this.sortedSets.get(key);
    if (!current) {
      return;
    }
    for (const member of members) {
      current.delete(member);
    }
  }
}

describe("crosspostData bookkeeping primitives", () => {
  it("confirms both marker and due handoff before returning", async () => {
    const redis = new InMemoryRedis();
    await storeCrosspostDeletionMarker(
      redis as unknown as Parameters<typeof storeCrosspostDeletionMarker>[0],
      "t3_source",
      "rev_delete",
      123,
    );

    expect(
      await redis.hGet(crosspostDeletionMarkersKey, "t3_source"),
    ).toBeDefined();
    expect(await redis.zScore(crosspostDeletionDueKey, "t3_source")).toBe(123);
  });

  it("rejects when the deletion due handoff cannot be confirmed", async () => {
    const redis = new InMemoryRedis();
    redis.zScore = async () => undefined;

    await expect(
      storeCrosspostDeletionMarker(
        redis as unknown as Parameters<typeof storeCrosspostDeletionMarker>[0],
        "t3_source",
        "rev_delete",
        123,
      ),
    ).rejects.toThrow("handoff was not confirmed");
  });

  it("storeProcessedRevision writes hash and time index", async () => {
    const redis = new InMemoryRedis();
    await storeProcessedRevision(
      redis as unknown as Parameters<typeof storeProcessedRevision>[0],
      "rev_1",
      "t3_source",
      123,
    );

    expect(
      await isProcessedRevision(
        redis as unknown as Parameters<typeof isProcessedRevision>[0],
        "rev_1",
      ),
    ).toBe(true);
    const byTime = await redis.zRange(processedRevisionsByTimeKey, 0, -1);
    expect(byTime).toEqual([{ member: "rev_1", score: 123 }]);
  });

  it("removeProcessedRevisions removes from hash and time index", async () => {
    const redis = new InMemoryRedis();
    await storeProcessedRevision(
      redis as unknown as Parameters<typeof storeProcessedRevision>[0],
      "rev_1",
      "t3_source",
      123,
    );
    await removeProcessedRevisions(
      redis as unknown as Parameters<typeof removeProcessedRevisions>[0],
      ["rev_1"],
    );

    expect(await redis.hGet(processedRevisionsKey, "rev_1")).toBeUndefined();
    expect(await redis.zRange(processedRevisionsByTimeKey, 0, -1)).toEqual([]);
  });

  it("removeCorrespondingPost deletes source-to-crosspost mapping", async () => {
    const redis = new FakeRedisImpl();
    await storeCorrespondingPost(
      redis as unknown as Parameters<typeof storeCorrespondingPost>[0],
      "t3_source",
      "t3_crosspost",
    );
    expect(
      await getCorrespondingPost(
        redis as unknown as Parameters<typeof getCorrespondingPost>[0],
        "t3_source",
      ),
    ).toBe("t3_crosspost");

    await removeCorrespondingPost(
      redis as unknown as Parameters<typeof removeCorrespondingPost>[0],
      "t3_source",
    );

    expect(
      await getCorrespondingPost(
        redis as unknown as Parameters<typeof getCorrespondingPost>[0],
        "t3_source",
      ),
    ).toBeUndefined();
    expect(await redis.hGetAll(crosspostListKey)).toEqual({});
  });

  it("reads only due pending crossposts, each by key (#357)", async () => {
    const redis = new InMemoryRedis();
    const targetSubreddit = "SubGoal";
    const client = redis as unknown as Parameters<
      typeof upsertPendingCrosspost
    >[0];
    for (const [revisionId, nextAttemptMs] of [
      ["rev_due_b", 2_000],
      ["rev_due_a", 1_000],
      ["rev_due_c", 3_000],
      ["rev_later", 9_000],
    ] as const)
      await upsertPendingCrosspost(client, targetSubreddit, {
        revisionId,
        postId: "t3_source" as const,
        goal: 50,
        firstSeenMs: 500,
        nextAttemptMs,
        attemptCount: 0,
        lastError: null,
        status: "queued_for_crosspost",
      });
    const hGet = vi.spyOn(redis, "hGet");
    const zRange = vi.spyOn(redis, "zRange");

    const due = await listDuePendingCrossposts(client, targetSubreddit, {
      nowMs: 5_000,
      limit: 2,
    });

    expect(due.map(({ revisionId }) => revisionId)).toEqual([
      "rev_due_a",
      "rev_due_b",
    ]);
    expect(redis.hGetAllCalls).toBe(0);
    expect(hGet).toHaveBeenCalledTimes(2);
    expect(zRange).toHaveBeenCalledWith(
      getCrosspostPendingByTimeKey(targetSubreddit),
      "-inf",
      5_000,
      { by: "score", limit: { offset: 0, count: 2 } },
    );
  });

  it("upsert/list/remove pending crossposts via due-time index", async () => {
    const redis = new InMemoryRedis();
    const targetSubreddit = "SubGoal";
    await upsertPendingCrosspost(
      redis as unknown as Parameters<typeof upsertPendingCrosspost>[0],
      targetSubreddit,
      {
        revisionId: "rev_pending_1",
        postId: "t3_source" as const,
        goal: 50,
        firstSeenMs: 1_000,
        nextAttemptMs: 2_000,
        attemptCount: 0,
        lastError: null,
        status: "queued_for_crosspost",
      },
    );

    const dueAt1500 = await listDuePendingCrossposts(
      redis as unknown as Parameters<typeof listDuePendingCrossposts>[0],
      targetSubreddit,
      { nowMs: 1_500, limit: 10 },
    );
    expect(dueAt1500).toEqual([]);

    const dueAt2500 = await listDuePendingCrossposts(
      redis as unknown as Parameters<typeof listDuePendingCrossposts>[0],
      targetSubreddit,
      { nowMs: 2_500, limit: 10 },
    );
    expect(dueAt2500).toHaveLength(1);
    expect(dueAt2500[0]?.revisionId).toBe("rev_pending_1");

    expect(
      await countPendingCrossposts(
        redis as unknown as Parameters<typeof countPendingCrossposts>[0],
        targetSubreddit,
      ),
    ).toBe(1);

    await removePendingCrosspost(
      redis as unknown as Parameters<typeof removePendingCrosspost>[0],
      targetSubreddit,
      "rev_pending_1",
    );

    expect(
      await countPendingCrossposts(
        redis as unknown as Parameters<typeof countPendingCrossposts>[0],
        targetSubreddit,
      ),
    ).toBe(0);
    expect(
      await redis.hGet(
        getCrosspostPendingByRevisionKey(targetSubreddit),
        "rev_pending_1",
      ),
    ).toBeUndefined();
    expect(
      await redis.zRange(getCrosspostPendingByTimeKey(targetSubreddit), 0, -1),
    ).toEqual([]);
  });

  it("counts pending crossposts with hLen instead of hGetAll", async () => {
    const redis = new InMemoryRedis();
    await upsertPendingCrosspost(
      redis as unknown as Parameters<typeof upsertPendingCrosspost>[0],
      "SubGoal",
      {
        revisionId: "rev_1",
        postId: "t3_post",
        goal: 10,
        firstSeenMs: 100,
        nextAttemptMs: 100,
        attemptCount: 0,
        lastError: null,
        status: "queued_for_crosspost",
      },
    );

    await expect(
      countPendingCrossposts(
        redis as unknown as Parameters<typeof countPendingCrossposts>[0],
        "SubGoal",
      ),
    ).resolves.toBe(1);
    expect(redis.hLenCalls).toBeGreaterThan(0);
    expect(redis.hGetAllCalls).toBe(0);
  });
});
