import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import { saveLiveGoalSuccessor } from "../data/postRetirementState";
import { processPostRetirements } from "../jobs/postRetirement";
import {
  autoCreateNextGoalExhaustedKey,
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalRetryAttemptsKey,
  autoCreateNextGoalSuccessorsKey,
  postAutomaticSuccessorSuppressionSuffix,
  postRecentSubscriberOrderSuffix,
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "../data/subGoalData";
import { subscriberGoalPostRegistryKey } from "../data/subscriberGoalPostRegistry";
import { postsKey, updatesKey } from "../data/updaterData";
import { appRepairStateKey } from "../data/highlightRepair";
import {
  highlightManagementStateKey,
  saveCanonicalGoalPointer,
} from "../data/highlightManagement";
import {
  classifyPostLookupError,
  isSubscriberGoalPostRetired,
  resumeIncompleteRetirement,
  retireSubscriberGoalPost,
  retiredSubscriberGoalKeyPrefix,
} from "./postRetirement";

function processDue(redis: FakeRedisImpl) {
  return processPostRetirements(redis as never, Date.now() + 20_000, vi.fn());
}

describe("subscriber goal post retirement", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([{ others: [] }, { others: ["t3_other"] }])(
    "prunes the retired goal from the recent subscriber index (remaining: $others)",
    async ({ others }) => {
      const redis = new FakeRedisImpl();
      await redis.hSet(subscriberGoalsKey, {
        t3_dead_recent_subscriber: "Alice",
      });
      await redis.hSet(recentSubscriberPostsByUsernameKey, {
        alice: JSON.stringify(["t3_dead", ...others]),
        bob: JSON.stringify(["t3_bob"]),
      });
      await retireSubscriberGoalPost(
        redis as never,
        "t3_dead",
        "confirmed_missing",
        200,
      );
      expect(await redis.hGetAll(recentSubscriberPostsByUsernameKey)).toEqual({
        ...(others.length ? { alice: JSON.stringify(others) } : {}),
        bob: JSON.stringify(["t3_bob"]),
      });
    },
  );

  it("distinguishes confirmed missing responses from transient failures", () => {
    expect(
      classifyPostLookupError(
        Object.assign(new Error("unavailable"), { status: 404 }),
      ),
    ).toMatchObject({ status: "missing" });
    expect(
      classifyPostLookupError(new Error("503 Service Unavailable")),
    ).toMatchObject({
      status: "retryable",
    });
    expect(
      classifyPostLookupError(new Error("no post t3_dead"), "t3_dead"),
    ).toMatchObject({ status: "missing" });
  });

  it("cleans every relationship, writes a tombstone, and schedules canonical repair", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_dead" as const;
    for (const key of [
      subscriberGoalPostRegistryKey,
      postsKey,
      updatesKey,
      autoCreateNextGoalQueueKey,
    ]) {
      redis.zsets.set(key, new Map([[postId, 1]]));
    }
    await redis.hSet(subscriberGoalsKey, {
      [`${postId}_goal`]: "1000",
      [`${postId}_post_kind`]: "subscriber-goal-v1",
      [`${postId}${postAutomaticSuccessorSuppressionSuffix}`]:
        "auto_goal_reconciliation",
      [`${postId}${postRecentSubscriberOrderSuffix}`]: JSON.stringify({
        timestamp: 100,
        operationId: "op",
        userId: "t2_user",
        erasureGeneration: "",
      }),
    });
    await redis.hSet(autoCreateNextGoalRetryAttemptsKey, { [postId]: "2" });
    await redis.hSet(autoCreateNextGoalExhaustedKey, { [postId]: "5" });
    await redis.hSet(autoCreateNextGoalSuccessorsKey, {
      [postId]: "t3_next",
      t3_source: postId,
    });
    await saveCanonicalGoalPointer(redis as never, {
      canonicalPostId: postId,
      reconciledAt: 100,
    });

    await retireSubscriberGoalPost(
      redis as never,
      postId,
      "confirmed_missing",
      200,
    );

    vi.setSystemTime(2_000);
    await processDue(redis);

    await expect(
      isSubscriberGoalPostRetired(redis as never, postId),
    ).resolves.toBe(true);
    expect(redis.hashes.get(subscriberGoalsKey)?.has(`${postId}_goal`)).toBe(
      false,
    );
    expect(
      redis.hashes
        .get(subscriberGoalsKey)
        ?.has(`${postId}${postAutomaticSuccessorSuppressionSuffix}`),
    ).toBe(false);
    expect(
      redis.hashes
        .get(subscriberGoalsKey)
        ?.has(`${postId}${postRecentSubscriberOrderSuffix}`),
    ).toBe(false);
    expect(await redis.hLen(autoCreateNextGoalSuccessorsKey)).toBe(0);
    expect(await redis.exists(highlightManagementStateKey)).toBe(0);
    expect(redis.hashes.get(appRepairStateKey)?.get("status")).toBe("pending");
    for (const key of [subscriberGoalPostRegistryKey, postsKey, updatesKey]) {
      expect(redis.zsets.get(key)?.has(postId)).toBe(false);
    }
  });

  it("expires a retirement tombstone at the 30-day boundary (#353)", async () => {
    const redis = new FakeRedisImpl();
    const retiredAt = Date.now();
    const expiresAt = retiredAt + 30 * 24 * 60 * 60 * 1000;
    const postId = "t3_expiring";
    await retireSubscriberGoalPost(
      redis as never,
      postId,
      "confirmed_missing",
      retiredAt,
    );

    vi.setSystemTime(expiresAt - 1);
    await expect(
      isSubscriberGoalPostRetired(redis as never, postId),
    ).resolves.toBe(true);
    vi.setSystemTime(expiresAt);
    await expect(
      isSubscriberGoalPostRetired(redis as never, postId),
    ).resolves.toBe(false);
  });

  it("keeps an incomplete retirement replayable and finishes it once (R-W5-19, #346)", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_partial" as const;
    for (const key of [subscriberGoalPostRegistryKey, postsKey, updatesKey]) {
      redis.zsets.set(key, new Map([[postId, 1]]));
    }
    const logs: string[] = [];
    for (const level of ["info", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        logs.push(String(line));
      });
    }
    const zRem = redis.zRem.bind(redis);
    const failRegistry = vi
      .spyOn(redis, "zRem")
      .mockImplementation(async (key: string, members: string[]) => {
        if (key === subscriberGoalPostRegistryKey) {
          throw new Error("transaction not found");
        }
        return zRem(key, members);
      });
    try {
      await expect(
        retireSubscriberGoalPost(
          redis as never,
          postId,
          "app_menu_deletion",
          100,
        ),
      ).rejects.toThrow("Post retirement incomplete: registry");
      // The updater still owns cleanup after the ordinary update entry is gone.
      expect(redis.zsets.get(updatesKey)?.has(postId)).toBe(false);
      expect(redis.zsets.get(subscriberGoalPostRegistryKey)?.has(postId)).toBe(
        true,
      );
      expect(
        logs.some((line) => line.includes('"subscriber_goal_retired"')),
      ).toBe(false);

      failRegistry.mockImplementation(zRem);
      expect(await processDue(redis)).toEqual({
        status: "skipped",
        reason: "nothing_due",
      });
      vi.setSystemTime(61_000);
      await processDue(redis);
      expect(await processDue(redis)).toEqual({
        status: "skipped",
        reason: "nothing_due",
      });

      expect(redis.zsets.get(subscriberGoalPostRegistryKey)?.has(postId)).toBe(
        false,
      );
      expect(
        JSON.parse(
          (await redis.get(`${retiredSubscriberGoalKeyPrefix}:${postId}`)) ??
            "{}",
        ),
      ).toEqual({ reason: "app_menu_deletion", retiredAt: 100 });
      const retired = logs.filter((line) =>
        line.includes('"subscriber_goal_retired"'),
      );
      expect(retired).toHaveLength(1);
      expect(retired[0]).toContain('"replay":true');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("logs a legacy replay that cannot be enqueued (#346)", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_stuck" as const;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(redis, "zAdd").mockRejectedValue(
      new Error("transaction not found"),
    );
    try {
      await expect(
        resumeIncompleteRetirement(redis as never, postId, "tracked", 100),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /subscriber_goal_retirement_replay_failed.*"postId":"t3_stuck".*"source":"tracked"/,
        ),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  // 04C (#353): a retirement that stops partway must stay findable by
  // discovery (registry, tracked, queued or persisted goal data), or nothing
  // ever finishes it and the leftover state stays forever.
  it.each([
    ["registry", subscriberGoalPostRegistryKey],
    ["goal_data", subscriberGoalsKey],
    ["successor_reverse", autoCreateNextGoalSuccessorsKey],
    ["highlight_pointer", highlightManagementStateKey],
    ["highlight_reconciliation", appRepairStateKey],
  ])(
    "keeps a retirement that fails at %s findable and finishes it on replay (#353)",
    async (phase, failKey) => {
      const redis = new FakeRedisImpl();
      const postId = "t3_dead" as const;
      for (const key of [subscriberGoalPostRegistryKey, postsKey, updatesKey]) {
        redis.zsets.set(key, new Map([[postId, 1]]));
      }
      await redis.hSet(subscriberGoalsKey, {
        [`${postId}_goal`]: "1000",
        [`${postId}_post_kind`]: "subscriber-goal-v1",
      });
      if (phase === "successor_reverse")
        await redis.hSet(autoCreateNextGoalSuccessorsKey, {
          t3_source: postId,
        });
      await saveCanonicalGoalPointer(redis as never, {
        canonicalPostId: postId,
        reconciledAt: 100,
      });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      let failing = true;
      const target = redis as unknown as Record<
        string,
        (key: string, ...rest: unknown[]) => Promise<unknown>
      >;
      for (const method of ["del", "hDel", "hSet", "hScan", "zRem", "set"]) {
        const original = target[method]!.bind(redis);
        target[method] = async (key: string, ...rest: unknown[]) => {
          const matchesPhase =
            phase !== "successor_reverse" || method === "hScan";
          if (failing && matchesPhase && key === failKey && method !== "set") {
            throw new Error("transaction not found");
          }
          return original(key, ...rest);
        };
      }
      const discoverable = () =>
        [subscriberGoalPostRegistryKey, postsKey, updatesKey].some((key) =>
          redis.zsets.get(key)?.has(postId),
        ) || redis.hashes.get(subscriberGoalsKey)?.has(`${postId}_post_kind`);
      try {
        const request = retireSubscriberGoalPost(
          redis as never,
          postId,
          "deleted",
          200,
        );
        if (phase === "successor_reverse") {
          await request;
          vi.setSystemTime(2_000);
          await processDue(redis);
          expect(console.warn).toHaveBeenCalledWith(
            expect.stringContaining('"phase":"successor_reverse"'),
          );
        } else {
          await expect(request).rejects.toThrow(
            new RegExp(`Post retirement incomplete: .*${phase}`),
          );
        }
        expect(discoverable()).toBe(true);

        failing = false;
        vi.setSystemTime(62_000);
        await processDue(redis);

        expect(discoverable()).toBe(false);
        expect(await redis.exists(highlightManagementStateKey)).toBe(0);
        expect(await redis.hLen(autoCreateNextGoalSuccessorsKey)).toBe(0);
        expect(redis.hashes.get(appRepairStateKey)?.get("status")).toBe(
          "pending",
        );
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("keeps one claim and saves the successor cursor between updater runs", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_partial";
    const gate = new Gate();
    await redis.zAdd(subscriberGoalPostRegistryKey, {
      member: postId,
      score: 100,
    });
    await redis.hSet(autoCreateNextGoalSuccessorsKey, {
      t3_source: postId,
      t3_other: postId,
      t3_live: "t3_next",
    });
    const scan = vi
      .spyOn(redis, "hScan")
      .mockImplementationOnce(async () => {
        gate.arrive();
        await gate.released;
        return {
          cursor: 9,
          fieldValues: [{ field: "t3_source", value: postId }],
        };
      })
      .mockResolvedValueOnce({
        cursor: 0,
        fieldValues: [{ field: "t3_other", value: postId }],
      });
    await retireSubscriberGoalPost(redis as never, postId, "deleted");
    expect(scan).not.toHaveBeenCalled();
    vi.setSystemTime(2_000);
    const first = processPostRetirements(
      redis as never,
      Date.now() + 5_200,
      vi.fn(),
    );
    await gate.reached;
    try {
      await processDue(redis);
      expect(scan).toHaveBeenCalledOnce();
      vi.setSystemTime(2_250);
    } finally {
      gate.release();
      await first;
    }
    expect(await redis.zScore(subscriberGoalPostRegistryKey, postId)).toBe(100);
    expect(
      await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_source"),
    ).toBeUndefined();
    vi.setSystemTime(3_000);
    await processDue(redis);
    expect(scan).toHaveBeenLastCalledWith(
      autoCreateNextGoalSuccessorsKey,
      9,
      undefined,
      500,
    );
    expect(await redis.hGetAll(autoCreateNextGoalSuccessorsKey)).toEqual({
      t3_live: "t3_next",
    });
    expect(
      await redis.zScore(subscriberGoalPostRegistryKey, postId),
    ).toBeUndefined();
  });

  it("scans several pages in one claim but saves the cursor at the page cap", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_partial";
    await redis.zAdd(subscriberGoalPostRegistryKey, {
      member: postId,
      score: 1,
    });
    await redis.hSet(autoCreateNextGoalSuccessorsKey, { t3_source: postId });
    const scan = vi
      .spyOn(redis, "hScan")
      .mockImplementation(async (_key, cursor) =>
        cursor === 8
          ? { cursor: 0, fieldValues: [{ field: "t3_source", value: postId }] }
          : { cursor: cursor + 1, fieldValues: [] },
      );
    await retireSubscriberGoalPost(redis as never, postId, "deleted");
    vi.setSystemTime(2_000);
    await processDue(redis);
    expect(scan.mock.calls.map(([, cursor]) => cursor)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(await redis.zScore(subscriberGoalPostRegistryKey, postId)).toBe(1);

    vi.setSystemTime(3_000);
    await processDue(redis);
    expect(scan).toHaveBeenLastCalledWith(
      autoCreateNextGoalSuccessorsKey,
      8,
      undefined,
      500,
    );
    expect(
      await redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_source"),
    ).toBeUndefined();
    expect(
      await redis.zScore(subscriberGoalPostRegistryKey, postId),
    ).toBeUndefined();
  });

  it("keeps the committed cursor through page failure and saves scan completion before final cleanup", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_partial";
    await redis.zAdd(subscriberGoalPostRegistryKey, {
      member: postId,
      score: 1,
    });
    await redis.hSet(autoCreateNextGoalSuccessorsKey, { t3_source: postId });
    const scan = vi
      .spyOn(redis, "hScan")
      .mockResolvedValueOnce({ cursor: 9, fieldValues: [] })
      .mockRejectedValueOnce(new Error("transaction not found"))
      .mockResolvedValueOnce({
        cursor: 0,
        fieldValues: [{ field: "t3_source", value: postId }],
      });
    const zRem = redis.zRem.bind(redis);
    let failRegistry = true;
    vi.spyOn(redis, "zRem").mockImplementation((key, members) => {
      if (key === subscriberGoalPostRegistryKey && failRegistry)
        throw new Error("transaction not found");
      return zRem(key, members);
    });

    await retireSubscriberGoalPost(redis as never, postId, "deleted");
    vi.setSystemTime(2_000);
    await processDue(redis);
    expect(scan.mock.calls.map(([, cursor]) => cursor)).toEqual([0, 9]);

    vi.setSystemTime(62_000);
    await processDue(redis);
    expect(scan.mock.calls.map(([, cursor]) => cursor)).toEqual([0, 9, 9]);
    expect(await redis.zScore(subscriberGoalPostRegistryKey, postId)).toBe(1);

    failRegistry = false;
    vi.setSystemTime(362_000);
    await processDue(redis);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(
      await redis.zScore(subscriberGoalPostRegistryKey, postId),
    ).toBeUndefined();
  });

  it("publishes the tombstone with the queue entry even if the inline claim fails", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_lost";
    const tombstoneKey = `${retiredSubscriberGoalKeyPrefix}:${postId}`;
    await redis.zAdd(subscriberGoalPostRegistryKey, {
      member: postId,
      score: 1,
    });
    const set = redis.set.bind(redis);
    const setSpy = vi
      .spyOn(redis, "set")
      .mockImplementation(async (key, value, options) => {
        if (key.startsWith("post_retirement_lock_v1:"))
          throw new Error("lock unavailable");
        return set(key, value, options);
      });

    await expect(
      retireSubscriberGoalPost(redis as never, postId, "deleted"),
    ).rejects.toThrow("lock unavailable");
    expect(await redis.get(tombstoneKey)).toBe(
      JSON.stringify({ reason: "deleted", retiredAt: 1_000 }),
    );
    expect(await redis.zScore(subscriberGoalPostRegistryKey, postId)).toBe(1);

    setSpy.mockRestore();
    await processDue(redis);
    expect(await redis.get(tombstoneKey)).toBe(
      JSON.stringify({ reason: "deleted", retiredAt: 1_000 }),
    );
    expect(
      await redis.zScore(subscriberGoalPostRegistryKey, postId),
    ).toBeUndefined();
  });

  it("retires a post whose older tombstone has no job record, keeping the first reason (S12)", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_legacy";
    const tombstoneKey = `${retiredSubscriberGoalKeyPrefix}:${postId}`;
    const original = JSON.stringify({ reason: "first", retiredAt: 500 });
    await redis.set(tombstoneKey, original);
    await redis.zAdd(subscriberGoalPostRegistryKey, {
      member: postId,
      score: 1,
    });

    await retireSubscriberGoalPost(redis as never, postId, "second");
    await processDue(redis);

    expect(await redis.get(tombstoneKey)).toBe(original);
    expect(
      await redis.zScore(subscriberGoalPostRegistryKey, postId),
    ).toBeUndefined();
  });

  it("keeps the first tombstone when two requests both found none", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_raced";
    const tombstoneKey = `${retiredSubscriberGoalKeyPrefix}:${postId}`;
    const get = redis.get.bind(redis);
    const slowRedis = Object.create(redis) as FakeRedisImpl;
    let raced = false;
    slowRedis.get = async (key: string) => {
      const value = await get(key);
      if (key === tombstoneKey && !raced) {
        raced = true;
        expect(value).toBeUndefined();
        await retireSubscriberGoalPost(redis as never, postId, "first", 500);
      }
      return value;
    };

    await retireSubscriberGoalPost(slowRedis as never, postId, "second", 900);

    expect(raced).toBe(true);
    expect(JSON.parse((await get(tombstoneKey)) ?? "")).toEqual({
      reason: "first",
      retiredAt: 500,
    });
  });

  it("skips a mapping if its successor is retired before the transaction commits", async () => {
    const redis = new FakeRedisImpl();
    const watch = redis.watch.bind(redis);
    vi.spyOn(redis, "watch").mockImplementationOnce(async (...keys) => {
      const tx = await watch(...keys);
      return {
        ...tx,
        async exec() {
          await redis.set(
            `${retiredSubscriberGoalKeyPrefix}:t3_gone`,
            "tombstone",
          );
          throw new Error("2 UNKNOWN: redis: transaction failed");
        },
      };
    });
    await expect(
      saveLiveGoalSuccessor(redis as never, "t3_source", "t3_gone"),
    ).resolves.toBe(false);
    await expect(
      redis.hGet(autoCreateNextGoalSuccessorsKey, "t3_source"),
    ).resolves.toBeUndefined();
  });

  it("caps retirement retries and preserves the registry on exhaustion", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_stuck";
    await redis.zAdd(subscriberGoalPostRegistryKey, {
      member: postId,
      score: 1,
    });
    const original = redis.zRem.bind(redis);
    const remove = vi.spyOn(redis, "zRem");
    remove.mockImplementation(async (key, members) => {
      if (key === subscriberGoalPostRegistryKey)
        throw new Error("transaction not found");
      return original(key, members);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      retireSubscriberGoalPost(redis as never, postId, "deleted"),
    ).rejects.toThrow("registry");
    for (const delay of [60_000, 300_000, 900_000, 3_600_000]) {
      vi.setSystemTime(Date.now() + delay);
      await processDue(redis);
    }
    expect(
      remove.mock.calls.filter(
        ([key]) => key === subscriberGoalPostRegistryKey,
      ),
    ).toHaveLength(5);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"event":"job_runner_attempts_exhausted"'),
    );
    expect(await redis.zScore(subscriberGoalPostRegistryKey, postId)).toBe(1);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await resumeIncompleteRetirement(redis as never, postId, "registered");
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /subscriber_goal_retirement_replay_skipped.*"reason":"already_exhausted"/,
      ),
    );
    expect(await processDue(redis)).toEqual({
      status: "skipped",
      reason: "nothing_due",
    });
  });

  it("schedules no highlight repair and keeps another goal's pointer when the retired goal was not canonical (#353)", async () => {
    const redis = new FakeRedisImpl();
    const postId = "t3_dead" as const;
    redis.zsets.set(subscriberGoalPostRegistryKey, new Map([[postId, 1]]));
    await saveCanonicalGoalPointer(redis as never, {
      canonicalPostId: "t3_live",
      reconciledAt: 100,
    });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await retireSubscriberGoalPost(redis as never, postId, "deleted", 200);
      expect(redis.hashes.has(appRepairStateKey)).toBe(false);
      expect(redis.hashes.has(highlightManagementStateKey)).toBe(true);
      expect(redis.zsets.get(subscriberGoalPostRegistryKey)?.has(postId)).toBe(
        false,
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});
