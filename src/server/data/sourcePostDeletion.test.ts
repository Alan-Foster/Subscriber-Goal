import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import { diagnosticLines } from "../testing/diagnosticLines";
import {
  listDueSourcePostDeletionIntents,
  saveSourcePostDeletionIntent,
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentsKey,
  type SourcePostDeletionIntent,
} from "./sourcePostDeletion";

// Sweep 09A (#435, R-S9-16): a stored deletion intent that can't be read is
// invalid evidence, not proof that no deletion is pending.
const client = (redis: FakeRedisImpl) => redis as unknown as RedisClient;
const nowMs = 10_000_000;

const intent = (id: string): SourcePostDeletionIntent => ({
  id,
  postId: `t3_${id}`,
  subredditId: "t5_sub",
  subredditName: "Sub",
  status: "verify_source",
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
  nextAttemptMs: 1_000,
  attemptCount: 1,
  deleteAttemptCount: 1,
  lastError: null,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("due deletion intents (sweep 09A)", () => {
  it("returns a readable due intent (positive control)", async () => {
    const redis = new FakeRedisImpl();
    await saveSourcePostDeletionIntent(client(redis), intent("a"));

    const due = await listDueSourcePostDeletionIntents(client(redis), {
      nowMs,
    });

    expect(due.map((entry) => entry.id)).toEqual(["a"]);
  });

  it("keeps an unreadable intent due, deferred and logged, instead of dropping it", async () => {
    const redis = new FakeRedisImpl();
    await saveSourcePostDeletionIntent(client(redis), intent("good"));
    // Valid JSON with a required field missing.
    const { status: _status, ...broken } = intent("broken");
    await redis.hSet(sourcePostDeletionIntentsKey, {
      broken: JSON.stringify(broken),
    });
    await redis.zAdd(sourcePostDeletionDueKey, {
      member: "broken",
      score: 500,
    });
    const warn = vi
      .spyOn(globalThis.console, "warn")
      .mockImplementation(() => {});

    const due = await listDueSourcePostDeletionIntents(client(redis), {
      nowMs,
    });

    expect(due.map((entry) => entry.id)).toEqual(["good"]);
    const score = await redis.zScore(sourcePostDeletionDueKey, "broken");
    expect(score).toBeDefined();
    // Deferred, so it can't hold the front of the queue on every run.
    expect(score).toBeGreaterThan(nowMs);
    expect(
      await redis.hGet(sourcePostDeletionIntentsKey, "broken"),
    ).toBeDefined();
    expect(
      diagnosticLines(warn, "source_post_deletion_intent_unreadable"),
    ).toEqual([
      expect.objectContaining({ intentId: "broken", outcome: "deferred" }),
    ]);
  });

  it("keeps an intent whose JSON can't be parsed", async () => {
    const redis = new FakeRedisImpl();
    await redis.hSet(sourcePostDeletionIntentsKey, { garbled: "{not json" });
    await redis.zAdd(sourcePostDeletionDueKey, {
      member: "garbled",
      score: 500,
    });
    vi.spyOn(globalThis.console, "warn").mockImplementation(() => {});

    expect(
      await listDueSourcePostDeletionIntents(client(redis), { nowMs }),
    ).toEqual([]);
    expect(
      await redis.zScore(sourcePostDeletionDueKey, "garbled"),
    ).toBeGreaterThan(nowMs);
  });

  it("still lists the other due intents when deferring an unreadable one fails", async () => {
    const redis = new FakeRedisImpl();
    await saveSourcePostDeletionIntent(client(redis), intent("good"));
    await redis.hSet(sourcePostDeletionIntentsKey, { garbled: "{not json" });
    await redis.zAdd(sourcePostDeletionDueKey, {
      member: "garbled",
      score: 500,
    });
    vi.spyOn(redis, "zAdd").mockRejectedValueOnce(new Error("redis down"));
    vi.spyOn(globalThis.console, "warn").mockImplementation(() => {});
    const error = vi
      .spyOn(globalThis.console, "error")
      .mockImplementation(() => {});

    const fail = vi.fn();
    const due = await listDueSourcePostDeletionIntents(client(redis), {
      nowMs,
      fail,
    });
    expect(fail).toHaveBeenCalledExactlyOnceWith(
      "source_post_deletion:intent_unreadable:garbled",
    );

    expect(due.map((entry) => entry.id)).toEqual(["good"]);
    expect(await redis.zScore(sourcePostDeletionDueKey, "garbled")).toBe(500);
    expect(
      diagnosticLines(error, "source_post_deletion_intent_unreadable"),
    ).toEqual([
      expect.objectContaining({ intentId: "garbled", outcome: "defer_failed" }),
    ]);
  });

  it.each(["verify_source", "dispatched"] as const)(
    "keeps the index update when an unreadable intent is replaced with %s",
    async (status) => {
      const redis = new FakeRedisImpl();
      const id = "racing";
      await redis.hSet(sourcePostDeletionIntentsKey, { [id]: "{unreadable" });
      await redis.zAdd(sourcePostDeletionDueKey, { member: id, score: 500 });
      const nextAttemptMs = nowMs + 1_000;
      const read = redis.hGet.bind(redis);
      vi.spyOn(redis, "hGet").mockImplementationOnce(async (key, field) => {
        const raw = await read(key, field);
        await saveSourcePostDeletionIntent(client(redis), {
          ...intent(id),
          status,
          nextAttemptMs,
        });
        return raw;
      });
      const fail = vi.fn();

      await listDueSourcePostDeletionIntents(client(redis), { nowMs, fail });

      expect(await redis.zScore(sourcePostDeletionDueKey, id)).toBe(
        status === "dispatched" ? undefined : nextAttemptMs,
      );
      expect(fail).not.toHaveBeenCalled();
    },
  );

  it("keeps a newer index score when Redis reports an EXEC conflict", async () => {
    const redis = new FakeRedisImpl();
    const id = "conflict";
    const newerScore = nowMs + 1_000;
    await redis.hSet(sourcePostDeletionIntentsKey, { [id]: "{unreadable" });
    await redis.zAdd(sourcePostDeletionDueKey, { member: id, score: 500 });
    const watch = redis.watch.bind(redis);
    const watched = vi
      .spyOn(redis, "watch")
      .mockImplementationOnce(async (...keys) => {
        const tx = await watch(...keys);
        return {
          ...tx,
          exec: async () => {
            await redis.zAdd(sourcePostDeletionDueKey, {
              member: id,
              score: newerScore,
            });
            throw new Error("2 UNKNOWN: redis: transaction failed");
          },
        };
      });
    const fail = vi.fn();

    await listDueSourcePostDeletionIntents(client(redis), { nowMs, fail });

    expect(watched).toHaveBeenCalledWith(
      sourcePostDeletionIntentsKey,
      sourcePostDeletionDueKey,
    );
    expect(await redis.zScore(sourcePostDeletionDueKey, id)).toBe(newerScore);
    expect(fail).not.toHaveBeenCalled();
  });

  it("still removes a due entry whose intent is gone (guard)", async () => {
    const redis = new FakeRedisImpl();
    await redis.zAdd(sourcePostDeletionDueKey, { member: "gone", score: 500 });

    await listDueSourcePostDeletionIntents(client(redis), { nowMs });

    expect(
      await redis.zScore(sourcePostDeletionDueKey, "gone"),
    ).toBeUndefined();
  });

  it("a second run leaves the deferred intent in place and lists it again once due", async () => {
    const redis = new FakeRedisImpl();
    await redis.hSet(sourcePostDeletionIntentsKey, { garbled: "{not json" });
    await redis.zAdd(sourcePostDeletionDueKey, {
      member: "garbled",
      score: 500,
    });
    vi.spyOn(globalThis.console, "warn").mockImplementation(() => {});

    await listDueSourcePostDeletionIntents(client(redis), { nowMs });
    await listDueSourcePostDeletionIntents(client(redis), { nowMs });
    const firstDeferral = await redis.zScore(
      sourcePostDeletionDueKey,
      "garbled",
    );
    await listDueSourcePostDeletionIntents(client(redis), {
      nowMs: (firstDeferral ?? 0) + 1,
    });

    expect(
      await redis.zScore(sourcePostDeletionDueKey, "garbled"),
    ).toBeGreaterThan(firstDeferral ?? 0);
  });
});
