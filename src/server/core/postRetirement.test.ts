import { describe, expect, it, vi } from "vitest";
import { watchTestHash } from "../testing/testHashWatch";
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

class TestRedis {
  watch(key: string) {
    return watchTestHash(this, key);
  }

  values = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();
  sortedSets = new Map<string, Set<string>>();

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }
  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }
  async del(key: string): Promise<void> {
    this.values.delete(key);
    this.hashes.delete(key);
  }
  async hGetAll(key: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async hGet(key: string, field: string): Promise<string | undefined> {
    return this.hashes.get(key)?.get(field);
  }
  async hMGet(key: string, fields: string[]): Promise<(string | null)[]> {
    return fields.map((field) => this.hashes.get(key)?.get(field) ?? null);
  }
  async hSet(key: string, fields: Record<string, string>): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(fields)) hash.set(field, value);
    this.hashes.set(key, hash);
  }
  async hDel(key: string, fields: string[]): Promise<void> {
    const hash = this.hashes.get(key);
    for (const field of fields) hash?.delete(field);
  }
  async hScan(key: string): Promise<{
    cursor: number;
    fieldValues: { field: string; value: string }[];
  }> {
    return {
      cursor: 0,
      fieldValues: [...(this.hashes.get(key) ?? [])].map(([field, value]) => ({
        field,
        value,
      })),
    };
  }
  async zRem(key: string, members: string[]): Promise<void> {
    for (const member of members) this.sortedSets.get(key)?.delete(member);
  }
}

describe("subscriber goal post retirement", () => {
  it.each([{ others: [] }, { others: ["t3_other"] }])(
    "prunes the retired goal from the recent subscriber index (remaining: $others)",
    async ({ others }) => {
      const redis = new TestRedis();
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
    const redis = new TestRedis();
    const postId = "t3_dead" as const;
    for (const key of [
      subscriberGoalPostRegistryKey,
      postsKey,
      updatesKey,
      autoCreateNextGoalQueueKey,
    ]) {
      redis.sortedSets.set(key, new Set([postId]));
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
    expect(redis.hashes.get(autoCreateNextGoalSuccessorsKey)?.size).toBe(0);
    expect(redis.hashes.has(highlightManagementStateKey)).toBe(false);
    expect(redis.hashes.get(appRepairStateKey)?.get("status")).toBe("pending");
    for (const key of [subscriberGoalPostRegistryKey, postsKey, updatesKey]) {
      expect(redis.sortedSets.get(key)?.has(postId)).toBe(false);
    }
  });

  it("keeps an incomplete retirement replayable and finishes it once (R-W5-19, #346)", async () => {
    const redis = new TestRedis();
    const postId = "t3_partial" as const;
    for (const key of [subscriberGoalPostRegistryKey, postsKey, updatesKey]) {
      redis.sortedSets.set(key, new Set([postId]));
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
        await zRem(key, members);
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
      // The queue entry is gone, so only the tombstone and the registry
      // entry are left for discovery to find and finish.
      expect(redis.sortedSets.get(updatesKey)?.has(postId)).toBe(false);
      expect(
        redis.sortedSets.get(subscriberGoalPostRegistryKey)?.has(postId),
      ).toBe(true);
      expect(
        logs.some((line) => line.includes('"subscriber_goal_retired"')),
      ).toBe(false);

      failRegistry.mockImplementation(zRem);
      await resumeIncompleteRetirement(
        redis as never,
        postId,
        "registered",
        500,
      );
      await resumeIncompleteRetirement(
        redis as never,
        postId,
        "registered",
        600,
      );

      expect(
        redis.sortedSets.get(subscriberGoalPostRegistryKey)?.has(postId),
      ).toBe(false);
      expect(
        JSON.parse(
          redis.values.get(`${retiredSubscriberGoalKeyPrefix}:${postId}`) ??
            "{}",
        ),
      ).toEqual({ reason: "app_menu_deletion", retiredAt: 100 });
      const retired = logs.filter((line) =>
        line.includes('"subscriber_goal_retired"'),
      );
      expect(retired).toHaveLength(2);
      expect(retired[0]).toContain('"replay":true');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("logs a replay that fails again and leaves it for the next pass (#346)", async () => {
    const redis = new TestRedis();
    const postId = "t3_stuck" as const;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(redis, "zRem").mockRejectedValue(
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
      const redis = new TestRedis();
      const postId = "t3_dead" as const;
      for (const key of [subscriberGoalPostRegistryKey, postsKey, updatesKey]) {
        redis.sortedSets.set(key, new Set([postId]));
      }
      await redis.hSet(subscriberGoalsKey, {
        [`${postId}_goal`]: "1000",
        [`${postId}_post_kind`]: "subscriber-goal-v1",
      });
      await redis.hSet(autoCreateNextGoalSuccessorsKey, { t3_source: postId });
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
          if (failing && key === failKey && method !== "set") {
            throw new Error("transaction not found");
          }
          return original(key, ...rest);
        };
      }
      const discoverable = () =>
        [subscriberGoalPostRegistryKey, postsKey, updatesKey].some((key) =>
          redis.sortedSets.get(key)?.has(postId),
        ) || redis.hashes.get(subscriberGoalsKey)?.has(`${postId}_post_kind`);
      try {
        await expect(
          retireSubscriberGoalPost(redis as never, postId, "deleted", 200),
        ).rejects.toThrow(new RegExp(`Post retirement incomplete: .*${phase}`));
        expect(discoverable()).toBe(true);

        failing = false;
        await resumeIncompleteRetirement(
          redis as never,
          postId,
          "registered",
          300,
        );

        expect(discoverable()).toBe(false);
        expect(redis.hashes.has(highlightManagementStateKey)).toBe(false);
        expect(redis.hashes.get(autoCreateNextGoalSuccessorsKey)?.size).toBe(0);
        expect(redis.hashes.get(appRepairStateKey)?.get("status")).toBe(
          "pending",
        );
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("schedules no highlight repair and keeps another goal's pointer when the retired goal was not canonical (#353)", async () => {
    const redis = new TestRedis();
    const postId = "t3_dead" as const;
    redis.sortedSets.set(subscriberGoalPostRegistryKey, new Set([postId]));
    await saveCanonicalGoalPointer(redis as never, {
      canonicalPostId: "t3_live",
      reconciledAt: 100,
    });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await retireSubscriberGoalPost(redis as never, postId, "deleted", 200);
      expect(redis.hashes.has(appRepairStateKey)).toBe(false);
      expect(redis.hashes.has(highlightManagementStateKey)).toBe(true);
      expect(
        redis.sortedSets.get(subscriberGoalPostRegistryKey)?.has(postId),
      ).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
