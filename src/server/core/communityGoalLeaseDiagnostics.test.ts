import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";

const lock = vi.hoisted(() => ({
  owner: undefined as string | undefined,
}));

const released = vi.hoisted(() => ({ count: 0 }));

vi.mock("../utils/redisOwnedLock", () => ({
  acquireRedisLock: vi.fn(
    async (
      _redis: unknown,
      _key: string,
      _ttlMs: number,
      options: { token: string; onBusy?: (owner?: string) => void },
    ) => {
      if (lock.owner) {
        options.onBusy?.(lock.owner);
        return undefined;
      }
      lock.owner = options.token;
      return options.token;
    },
  ),
  releaseRedisLock: vi.fn(async () => {
    released.count += 1;
    lock.owner = undefined;
  }),
}));

import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
} from "./communityGoalMutation";
import {
  communityLeaseLabels,
  createLeaseToken,
  leaseHoldLogThresholdMs,
  parseLeaseHolder,
} from "./communityGoalLeaseDiagnostics";

// The lock itself is mocked above, so any call on this client is a
// diagnostic Redis call, which the lease must not make.
function createRedis() {
  const unexpected = vi.fn(async () => {
    throw new Error("unexpected diagnostic Redis call");
  });
  return {
    unexpected,
    redis: { get: unexpected, set: unexpected } as unknown as RedisClient,
  };
}

const events = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map(
    (call) =>
      JSON.parse(String(call[0]).replace("[diagnostic] ", "")) as Record<
        string,
        unknown
      >,
  );

beforeEach(() => {
  lock.owner = undefined;
  released.count = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("community lease diagnostics", () => {
  it("takes and releases the lease with no Redis call beyond the lock", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis, unexpected } = createRedis();

    await expect(
      withCommunityGoalMutationLease(
        redis,
        async () => "done",
        undefined,
        undefined,
        "goal_creation",
      ),
    ).resolves.toBe("done");

    expect(unexpected).not.toHaveBeenCalled();
    expect(released.count).toBe(1);
  });

  it("names the waiter and its wait when the lease is busy, with no Redis call", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis, unexpected } = createRedis();
    lock.owner = "someone-else";

    await expect(
      withCommunityGoalMutationLease(
        redis,
        async () => "never",
        undefined,
        undefined,
        "goal_creation",
      ),
    ).rejects.toBeInstanceOf(CommunityGoalMutationInProgressError);

    expect(unexpected).not.toHaveBeenCalled();
    expect(
      events(info).find((e) => e.event === "community_lease_busy"),
    ).toMatchObject({ label: "goal_creation", reason: "lock_busy" });
  });

  it.each([
    ["a token from an earlier version", "6f1c8f0e-8f3a-4c57-9a53-0b7b0a2f5d11"],
    ["a caller that is not listed", "someone|1000|uuid"],
    ["a listed caller with a malformed time", "app_repair|soon|uuid"],
    ["a listed caller with no unique part", "app_repair|1000"],
    ["a lock that expired before it was read", undefined],
  ])("does not guess the holder from %s", (_name, token) => {
    expect(parseLeaseHolder(token)).toBeUndefined();
  });

  it.each(communityLeaseLabels)("reads %s back from its own token", (label) => {
    expect(parseLeaseHolder(createLeaseToken(label, 1_000))).toEqual({
      label,
      acquiredAtMs: 1_000,
    });
  });

  it("makes a different token each time, even for the same caller and time", () => {
    const first = createLeaseToken("app_repair", 1_000);
    expect(createLeaseToken("app_repair", 1_000)).not.toBe(first);
    expect(parseLeaseHolder(first)).toEqual({
      label: "app_repair",
      acquiredAtMs: 1_000,
    });
  });

  it("logs long holds at release, and stays quiet for short ones", async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis } = createRedis();

    await withCommunityGoalMutationLease(
      redis,
      async () => "fast",
      undefined,
      undefined,
      "goal_creation",
    );
    await withCommunityGoalMutationLease(
      redis,
      async () => {
        vi.advanceTimersByTime(leaseHoldLogThresholdMs + 1);
        return "slow";
      },
      undefined,
      undefined,
      "app_repair",
    );

    const timing = events(info).filter(
      (e) => e.event === "community_lease_timing",
    );
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatchObject({ label: "app_repair" });
    expect(Number(timing[0]?.heldMs)).toBeGreaterThan(leaseHoldLogThresholdMs);
  });
});
