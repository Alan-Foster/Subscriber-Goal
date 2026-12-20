import { describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  CommunityGoalMutationInProgressError,
  communityGoalMutationLockKey,
  communityGoalMutationLockTtlMs,
  acquireCommunityGoalMutationLease,
  releaseCommunityGoalMutationLease,
  withCommunityGoalMutationLease,
} from "../core/communityGoalMutation";
import type { RedisClient } from "../types";
import { releaseOwnedRedisLock, withRedisLock } from "./redisOwnedLock";
import { watchTestString } from "../testing/testHashWatch";

function lockFixture() {
  const values = new Map<string, string>();
  const commands = {
    get: async (key: string) => values.get(key),
    del: async (key: string) => values.delete(key),
  };
  const watch = vi.fn((key: string) => watchTestString(commands, key));
  const set = vi.fn(
    async (key: string, token: string, options?: { nx?: boolean }) => {
      if (!options?.nx || !values.has(key)) values.set(key, token);
    },
  );
  return {
    redis: { ...commands, set, watch } as unknown as RedisClient,
    values,
    set,
    watch,
  };
}

describe("withRedisLock", () => {
  it("skips a concurrent caller and releases the lease so a subsequent caller can run", async () => {
    const { redis, values, set } = lockFixture();
    const skipped = vi.fn();
    const first = await withRedisLock(
      redis,
      "lease",
      30_000,
      async (token) => {
        expect(values.get("lease")).toBe(token);
        await expect(
          withRedisLock(redis, "lease", 30_000, skipped),
        ).resolves.toEqual({
          acquired: false,
        });
        expect(values.get("lease")).toBe(token);
        return "first";
      },
      { nowMs: 1_000 },
    );
    expect(first).toEqual({ acquired: true, result: "first" });
    expect(skipped).not.toHaveBeenCalled();
    expect(set).toHaveBeenNthCalledWith(1, "lease", expect.any(String), {
      nx: true,
      expiration: new Date(31_000),
    });
    expect(values.has("lease")).toBe(false);
    await expect(
      withRedisLock(redis, "lease", 30_000, async () => "second"),
    ).resolves.toEqual({ acquired: true, result: "second" });
  });

  it("keeps a successor's lease after the original lease expires", async () => {
    const { redis, values } = lockFixture();
    await withRedisLock(redis, "lease", 30_000, async () => {
      values.delete("lease");
      values.set("lease", "successor");
    });
    expect(values.get("lease")).toBe("successor");
  });

  it("releases the lease when work fails and lets the next attempt run", async () => {
    const { redis, values } = lockFixture();
    const failure = new Error("work failed");
    await expect(
      withRedisLock(redis, "lease", 30_000, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(values.has("lease")).toBe(false);
    await expect(
      withRedisLock(redis, "lease", 30_000, async () => "retried"),
    ).resolves.toEqual({ acquired: true, result: "retried" });
  });

  it("logs a release failure and preserves the work result or error", async () => {
    const { redis, watch, values } = lockFixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failure = new Error("work failed");
    watch.mockRejectedValue(new Error("Redis unavailable"));
    try {
      await expect(
        withRedisLock(redis, "lease", 30_000, async () => 42),
      ).resolves.toEqual({ acquired: true, result: 42 });
      expect(values.has("lease")).toBe(true);
      await expect(
        withRedisLock(redis, "other-lease", 30_000, async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("redis_lock_release_failed"),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("releaseOwnedRedisLock", () => {
  it("deletes a lease when the watched token still belongs to the caller", async () => {
    const values = new Map([["lease", "owner-a"]]);
    let queuedDelete: string | undefined;
    const transaction = {
      multi: vi.fn(async () => undefined),
      del: vi.fn(async (key: string) => {
        queuedDelete = key;
      }),
      exec: vi.fn(async () => {
        if (queuedDelete) values.delete(queuedDelete);
        return [1];
      }),
      discard: vi.fn(async () => undefined),
      unwatch: vi.fn(async () => transaction),
    };
    const redis = {
      get: vi.fn(async (key: string) => values.get(key)),
      watch: vi.fn(async () => transaction),
    } as unknown as RedisClient;

    await expect(
      releaseOwnedRedisLock(redis, "lease", "owner-a"),
    ).resolves.toBe(true);
    expect(values.has("lease")).toBe(false);
  });

  it("cannot delete a successor lease when ownership changes before EXEC", async () => {
    const values = new Map([["lease", "owner-a"]]);
    let version = 1;
    let watchedVersion = 0;
    const transaction = {
      multi: vi.fn(async () => undefined),
      del: vi.fn(async () => undefined),
      exec: vi.fn(async () => {
        values.set("lease", "owner-b");
        version += 1;
        if (version !== watchedVersion)
          throw new Error("2 UNKNOWN: redis: transaction failed");
        values.delete("lease");
        return [1];
      }),
      discard: vi.fn(async () => undefined),
      unwatch: vi.fn(async () => transaction),
    };
    const redis = {
      get: vi.fn(async (key: string) => values.get(key)),
      watch: vi.fn(async () => {
        watchedVersion = version;
        return transaction;
      }),
    } as unknown as RedisClient;

    // A conflict is never retried: the stored token is the only evidence of
    // ownership, and it now belongs to the successor.
    await expect(
      releaseOwnedRedisLock(redis, "lease", "owner-a"),
    ).rejects.toThrow("2 UNKNOWN: redis: transaction failed");
    expect(values.get("lease")).toBe("owner-b");
    expect(transaction.exec).toHaveBeenCalledOnce();
    expect(redis.watch).toHaveBeenCalledOnce();
    expect(transaction.discard).toHaveBeenCalledOnce();
    expect(transaction.unwatch).not.toHaveBeenCalled();
  });

  it("returns false when EXEC returns no results and the successor keeps the lease", async () => {
    const { redis, values, watch } = lockFixture();
    values.set("lease", "owner-a");
    const transaction = await watchTestString(redis, "lease");
    watch.mockResolvedValueOnce({
      ...transaction,
      exec: async () => {
        values.set("lease", "owner-b");
        return transaction.exec();
      },
    });

    await expect(
      releaseOwnedRedisLock(redis, "lease", "owner-a"),
    ).resolves.toBe(false);
    expect(values.get("lease")).toBe("owner-b");
  });

  it("rejects a client without WATCH support", async () => {
    const { redis } = lockFixture();
    const unsupported = {
      ...redis,
      watch: undefined,
    } as unknown as RedisClient;
    await expect(
      releaseOwnedRedisLock(unsupported, "lease", "owner-a"),
    ).rejects.toThrow("redis_watch_not_supported");
  });

  it("unwatches instead of discarding when reading the token fails before MULTI", async () => {
    const { redis, values, watch } = lockFixture();
    values.set("lease", "owner-a");
    const transaction = await watchTestString(redis, "lease");
    const unwatch = vi.spyOn(transaction, "unwatch");
    const discard = vi.spyOn(transaction, "discard");
    const multi = vi.spyOn(transaction, "multi");
    watch.mockResolvedValueOnce(transaction);
    const failure = new Error("could not read lease");
    vi.spyOn(redis, "get").mockRejectedValueOnce(failure);

    await expect(releaseOwnedRedisLock(redis, "lease", "owner-a")).rejects.toBe(
      failure,
    );
    expect(unwatch).toHaveBeenCalledOnce();
    expect(multi).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(values.get("lease")).toBe("owner-a");
  });

  it("unwatches without deleting when the token does not match", async () => {
    const transaction = {
      multi: vi.fn(),
      del: vi.fn(),
      exec: vi.fn(),
      discard: vi.fn(),
      unwatch: vi.fn(async () => transaction),
    };
    const redis = {
      get: vi.fn(async () => "owner-b"),
      watch: vi.fn(async () => transaction),
    } as unknown as RedisClient;

    await expect(
      releaseOwnedRedisLock(redis, "lease", "owner-a"),
    ).resolves.toBe(false);
    expect(transaction.unwatch).toHaveBeenCalledOnce();
    expect(transaction.del).not.toHaveBeenCalled();
  });

  it("names the running holder and how long it has held the lease when a second caller is refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const busyLines = () =>
      info.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes('"event":"community_lease_busy"'));
    try {
      const fake = new FakeRedisImpl();
      const client = fake as unknown as RedisClient;
      const refuse = () =>
        expect(
          withCommunityGoalMutationLease(
            client,
            async () => "never",
            undefined,
            undefined,
            "goal_creation",
          ),
        ).rejects.toBeInstanceOf(CommunityGoalMutationInProgressError);

      await withCommunityGoalMutationLease(
        client,
        async () => {
          vi.setSystemTime(Date.now() + 2_500);
          const get = vi.spyOn(fake, "get");
          const set = vi.spyOn(fake, "set");
          await refuse();
          // Only the lock's own SET NX and ownership read.
          expect([set.mock.calls.length, get.mock.calls.length]).toEqual([
            1, 1,
          ]);
        },
        undefined,
        undefined,
        "app_repair",
      );
      expect(busyLines()).toHaveLength(1);
      expect(busyLines()[0]).toMatch(
        /"label":"goal_creation".*"holder":"app_repair","holderHeldMs":2500/,
      );

      // A lock left by an earlier version has no readable holder.
      await fake.set(communityGoalMutationLockKey, "earlier-version-token");
      await refuse();
      expect(busyLines()[1]).toContain('"holder":"unknown"');
      expect(busyLines()[1]).not.toContain("holderHeldMs");
    } finally {
      info.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    ["the wrapper", "slow acquire", 6_000, 0, 6_000, 0],
    ["the wrapper", "slow work", 0, 6_000, 0, 6_000],
    ["a direct caller", "slow acquire", 6_000, 0, 6_000, 0],
    ["a direct caller", "slow work", 0, 6_000, 0, 6_000],
  ])(
    "counts time once for %s: %s",
    async (caller, _case, acquireMs, workMs, waitedMs, heldMs) => {
      vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
      try {
        const fake = new FakeRedisImpl();
        const client = fake as unknown as RedisClient;
        const set = fake.set.bind(fake);
        vi.spyOn(fake, "set").mockImplementation(async (...args) => {
          pass(acquireMs);
          return set(...args);
        });
        if (caller === "the wrapper") {
          await withCommunityGoalMutationLease(
            client,
            async () => pass(workMs),
            undefined,
            undefined,
            "app_repair",
          );
        } else {
          const lease = await acquireCommunityGoalMutationLease(
            client,
            Date.now(),
            "app_repair",
          );
          pass(workMs);
          await releaseCommunityGoalMutationLease(client, lease!);
        }
        const timing = info.mock.calls
          .map((args) => String(args[0]))
          .filter((line) => line.includes('"event":"community_lease_timing"'));
        expect(timing).toEqual([
          expect.stringContaining(
            `"label":"app_repair","waitedMs":${waitedMs},"heldMs":${heldMs}`,
          ),
        ]);
      } finally {
        info.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("lets a later caller acquire the community mutation lease after an unreleased lock expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const fake = new FakeRedisImpl();
      const client = fake as unknown as RedisClient;
      // Simulate a holder killed before releasing its lease.
      await fake.set(communityGoalMutationLockKey, "killed-holder", {
        nx: true,
        expiration: new Date(Date.now() + communityGoalMutationLockTtlMs),
      });

      await expect(
        withCommunityGoalMutationLease(
          client,
          async () => "never",
          undefined,
          undefined,
          "app_repair",
        ),
      ).rejects.toBeInstanceOf(CommunityGoalMutationInProgressError);
      expect(
        info.mock.calls.some((args) =>
          String(args[0]).includes("community_lease_busy"),
        ),
      ).toBe(true);

      // Once the 60 s TTL expires, the next caller acquires cleanly.
      vi.setSystemTime(Date.now() + communityGoalMutationLockTtlMs + 1);
      await expect(
        withCommunityGoalMutationLease(
          client,
          async () => "acquired",
          undefined,
          undefined,
          "app_repair",
        ),
      ).resolves.toBe("acquired");
    } finally {
      info.mockRestore();
      vi.useRealTimers();
    }
  });
});
