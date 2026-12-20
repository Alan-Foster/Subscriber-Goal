import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  checkAppAccountHealth: vi.fn(),
  ensureSubscriberGoalPostFlair: vi.fn(),
  backfillSubscriberGoalPostFlair: vi.fn(),
  ensureCommunityPostActivityBackfill: vi.fn(),
  initializeLegacyAfterSubscribeActionMigration: vi.fn(),
  initializePostKindMigration: vi.fn(),
  getSubscriberGoalCandidatePostIds: vi.fn(),
  getTrackedPosts: vi.fn(),
  queueUpdates: vi.fn(),
  ensureExistingSubscriberGoalHighlighted: vi.fn(),
  resumeDeferredLifecycleOnboarding: vi.fn(),
}));

vi.mock("./appAccountHealth", () => ({
  checkAppAccountHealth: hoisted.checkAppAccountHealth,
}));
vi.mock("./subscriberGoalPostFlair", () => ({
  ensureSubscriberGoalPostFlair: hoisted.ensureSubscriberGoalPostFlair,
  backfillSubscriberGoalPostFlair: hoisted.backfillSubscriberGoalPostFlair,
}));
vi.mock("../data/ctaActivity", () => ({
  ensureCommunityPostActivityBackfill:
    hoisted.ensureCommunityPostActivityBackfill,
}));
vi.mock("../data/legacyAfterSubscribeActionMigration", () => ({
  initializeLegacyAfterSubscribeActionMigration:
    hoisted.initializeLegacyAfterSubscribeActionMigration,
}));
vi.mock("../data/postKindMigration", () => ({
  initializePostKindMigration: hoisted.initializePostKindMigration,
}));
vi.mock("../data/subscriberGoalCandidates", () => ({
  getSubscriberGoalCandidatePostIds: hoisted.getSubscriberGoalCandidatePostIds,
}));
vi.mock("../data/updaterData", () => ({
  getTrackedPosts: hoisted.getTrackedPosts,
  queueUpdates: hoisted.queueUpdates,
}));
vi.mock("./appRepairLifecycleOnboarding", () => ({
  resumeDeferredLifecycleOnboarding: hoisted.resumeDeferredLifecycleOnboarding,
}));
vi.mock("./highlightReconciliation", () => ({
  ensureExistingSubscriberGoalHighlighted:
    hoisted.ensureExistingSubscriberGoalHighlighted,
}));

import {
  appRepairLockKey,
  appRepairStateKey,
  missingLifecycleRepairDelayMs,
  processDueAppRepair,
  recurringHighlightRepairIntervalMs,
  scheduleAppRepair,
} from "./appRepair";
import { communityGoalMutationLockKey } from "./communityGoalMutation";
import { unknownGoalIdentityStreakKey } from "./unknownGoalIdentityStreak";
import { appRepairJob, scheduleHighlightRepair } from "../data/highlightRepair";
import { watchTestHash, watchTestString } from "../testing/testHashWatch";
import { diagnosticLines } from "../testing/diagnosticLines";
import { FakeRedisImpl } from "../testing/faultHarness";
import { dueJobsKey } from "../jobs/queue";
import {
  subscriberStatsKey,
  subscriberStatsLegacyMembersByUserIdKey,
} from "../data/subscriberStatsKeys";
import {
  retiredLogBatchSize,
  retiredLogFinishReserveMs,
  retiredLogMaxBatchesPerRun,
} from "../data/subscriberStatsRemoval";

class TestRedis {
  private readonly queue = new FakeRedisImpl();
  zScore = this.queue.zScore.bind(this.queue);
  zAdd = this.queue.zAdd.bind(this.queue);
  zRem = this.queue.zRem.bind(this.queue);
  zRange = this.queue.zRange.bind(this.queue);
  zCard = this.queue.zCard.bind(this.queue);
  zRemRangeByRank = this.queue.zRemRangeByRank.bind(this.queue);

  values = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }
  async set(
    key: string,
    value: string,
    options?: { nx?: boolean },
  ): Promise<void> {
    if (options?.nx && this.values.has(key)) return;
    this.values.set(key, value);
  }
  async exists(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      if (this.values.has(key) || (this.hashes.get(key)?.size ?? 0) > 0) {
        count += 1;
      } else {
        count += await this.queue.exists(key);
      }
    }
    return count;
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
  async hDel(key: string, fields: string[]): Promise<void> {
    const hash = this.hashes.get(key);
    for (const field of fields) hash?.delete(field);
    if (hash?.size === 0) this.hashes.delete(key);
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
  async hSet(key: string, fields: Record<string, string>): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    Object.entries(fields).forEach(([field, value]) => hash.set(field, value));
    this.hashes.set(key, hash);
  }
  async hMGet(key: string, fields: string[]): Promise<(string | undefined)[]> {
    const hash = this.hashes.get(key);
    return fields.map((field) => hash?.get(field));
  }
  async watch(
    key: string,
  ): Promise<
    Pick<
      Awaited<ReturnType<typeof watchTestHash>>,
      "multi" | "discard" | "unwatch" | "del" | "exec"
    >
  > {
    return (await this.get(key)) === undefined
      ? watchTestHash(this, key)
      : watchTestString(this, key);
  }
}

describe("scheduled app repair", () => {
  let redis: TestRedis;
  const reddit = {
    getCurrentSubreddit: vi.fn(),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    redis = new TestRedis();
    reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      type: "public",
      nsfw: false,
    });
    hoisted.checkAppAccountHealth.mockResolvedValue({ status: "healthy" });
    hoisted.ensureSubscriberGoalPostFlair.mockResolvedValue({ id: "flair_1" });
    hoisted.backfillSubscriberGoalPostFlair.mockResolvedValue({
      applied: 0,
      failed: [],
    });
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([
      "t3_registered",
    ]);
    hoisted.getTrackedPosts.mockResolvedValue(["t3_tracked"]);
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "existing",
      reconciliationOutcome: "complete",
      eligiblePostIds: ["t3_registered"],
    });
  });

  it("indexes an old v3 repair and runs it once at its original deadline", async () => {
    const start = 100_000;
    const nextRunAt = start + 3 * 60 * 60 * 1000;
    const legacy = {
      version: "app_repair_community_highlights_v3",
      status: "pending",
      reason: "lifecycle_upgrade",
      attempts: "2",
      nextRunAt: String(nextRunAt),
      scheduledAt: String(start),
      targetPostId: "t3_registered",
    };
    await redis.hSet(appRepairStateKey, legacy);
    const run = (nowMs: number) =>
      processDueAppRepair({
        redis: redis as never,
        reddit: reddit as never,
        nowMs,
      });

    await expect(run(start)).resolves.toBe("not_due");
    await expect(run(nextRunAt - 1)).resolves.toBe("not_due");
    expect(await redis.hGetAll(appRepairStateKey)).toEqual(legacy);
    expect(await redis.zRange(dueJobsKey, 0, -1)).toEqual([
      { member: "app_repair", score: nextRunAt },
    ]);
    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).not.toHaveBeenCalled();

    await expect(run(nextRunAt)).resolves.toBe("complete");
    await expect(run(nextRunAt)).resolves.toBe("not_due");
    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).toHaveBeenCalledOnce();
    expect(await redis.zRange(dueJobsKey, 0, -1)).toEqual([
      {
        member: "app_repair",
        score: nextRunAt + recurringHighlightRepairIntervalMs,
      },
    ]);
  });

  it("lets one of two overlapping repairs act (08B)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    await scheduleHighlightRepair(redis as never, {
      nowMs: 0,
      delayMs: 0,
      force: true,
    });
    const run = () =>
      processDueAppRepair({
        redis: redis as never,
        reddit: reddit as never,
        nowMs: 0,
      });
    const results = await Promise.all([run(), run()]);
    expect(results).toContain("complete");
    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).toHaveBeenCalledOnce();
    expect(hoisted.queueUpdates).toHaveBeenCalledOnce();
  });

  it("logs a failed update-queue batch and queues it again on the retry (08B)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    hoisted.queueUpdates.mockRejectedValueOnce(new Error("zAdd failed"));
    await scheduleHighlightRepair(redis as never, {
      nowMs: 0,
      delayMs: 0,
      force: true,
    });
    const run = (nowMs: number) =>
      processDueAppRepair({
        redis: redis as never,
        reddit: reddit as never,
        nowMs,
      });
    await expect(run(0)).resolves.toBe("retry");
    expect(diagnosticLines(warn, "app_repair_phase_failed")).toEqual([
      expect.objectContaining({ phase: "update_queue" }),
    ]);
    const { nextRunAt } = appRepairJob.codec.parse(
      await redis.hGetAll(appRepairStateKey),
    );
    await expect(run(nextRunAt ?? 0)).resolves.toBe("complete");
    expect(hoisted.queueUpdates).toHaveBeenCalledTimes(2);
    expect(hoisted.queueUpdates).toHaveBeenLastCalledWith(redis, [
      "t3_tracked",
    ]);
  });

  it("logs the stored repair reason and target beside the highlight result (08A)", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValueOnce({
      status: "existing",
      postId: "t3_registered",
      selectedWasAlreadyHighlighted: false,
      verificationResult: "highlighted",
      eligiblePostIds: ["t3_registered"],
      unhighlightedEligiblePostIds: [],
    });
    await scheduleHighlightRepair(redis as never, {
      nowMs: 0,
      delayMs: 0,
      force: true,
      reason: "permissions_restored",
      targetPostId: "t3_registered",
    });
    await expect(
      processDueAppRepair({
        redis: redis as never,
        reddit: reddit as never,
        nowMs: 0,
      }),
    ).resolves.toBe("complete");
    expect(diagnosticLines(info, "app_repair_highlight_checked")).toEqual([
      expect.objectContaining({
        repairReason: "permissions_restored",
        targetPostId: "t3_registered",
        outcome: "existing",
        postId: "t3_registered",
        selectedWasAlreadyHighlighted: false,
        verificationResult: "highlighted",
      }),
    ]);
    info.mockRestore();
  });

  it("waits for the recurring check with a repeat count when a goal's identity is unknown (#225, #344)", async () => {
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "missing",
      eligiblePostIds: [],
      unknownPostIds: ["t3_legacy"],
    });
    const warn = vi.spyOn(console, "warn");
    const skips = () =>
      warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) =>
          line.includes('"event":"app_repair_highlight_skipped"'),
        );
    const runAt = async (nowMs: number) => {
      await scheduleAppRepair(redis as never, nowMs, 0);
      return processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs,
      });
    };

    await expect(runAt(100)).resolves.toBe("complete");
    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "complete",
      recurring: "true",
      nextRunAt: String(100 + recurringHighlightRepairIntervalMs),
    });
    await expect(runAt(200)).resolves.toBe("complete");
    expect(skips()).toHaveLength(2);
    expect(skips()[1]).toContain('"repeatCount":2');
    expect(skips()[1]).toContain('"firstSeenMs":100');

    // A run with no unknown posts clears the streak.
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "existing",
      reconciliationOutcome: "complete",
      eligiblePostIds: ["t3_registered"],
    });
    await expect(runAt(300)).resolves.toBe("complete");
    expect(await redis.get(unknownGoalIdentityStreakKey)).toBeUndefined();
  });

  it("discovers candidates and initializes the legacy after-subscribe migration in NSFW communities", async () => {
    reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      type: "public",
      nsfw: true,
    });
    await scheduleAppRepair(redis as never, 100, 0);

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("complete");

    expect(hoisted.initializePostKindMigration).toHaveBeenCalledWith(
      expect.anything(),
      ["t3_tracked"],
    );
    expect(
      hoisted.initializeLegacyAfterSubscribeActionMigration,
    ).toHaveBeenCalledWith(expect.anything(), ["t3_registered"], {
      name: "ExampleSub",
      type: "public",
    });
    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "complete",
      recurring: "true",
      nextRunAt: String(100 + recurringHighlightRepairIntervalMs),
      targetPostId: "",
    });
  });

  it("holds the community mutation lease only during highlight reconciliation", async () => {
    for (const phase of [
      hoisted.ensureCommunityPostActivityBackfill,
      hoisted.checkAppAccountHealth,
    ]) {
      phase.mockImplementation(async () =>
        expect(await redis.get(communityGoalMutationLockKey)).toBeUndefined(),
      );
    }
    hoisted.backfillSubscriberGoalPostFlair.mockImplementation(async () => {
      expect(await redis.get(communityGoalMutationLockKey)).toBeUndefined();
      return { applied: 0, failed: [] };
    });
    hoisted.ensureSubscriberGoalPostFlair.mockImplementation(async () => {
      expect(await redis.get(communityGoalMutationLockKey)).toBeUndefined();
      return { id: "flair_1" };
    });
    hoisted.ensureExistingSubscriberGoalHighlighted.mockImplementation(
      async ({ mutationLease }) => {
        expect(await redis.get(communityGoalMutationLockKey)).toBe(
          mutationLease.token,
        );
        return {
          status: "existing",
          reconciliationOutcome: "complete",
          eligiblePostIds: ["t3_registered"],
        };
      },
    );
    await scheduleAppRepair(redis as never, 100, 0);
    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("complete");
    expect(await redis.get(communityGoalMutationLockKey)).toBeUndefined();
    expect(hoisted.backfillSubscriberGoalPostFlair).toHaveBeenCalledOnce();
    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).toHaveBeenCalledOnce();
  });

  describe("a deferred install/upgrade reconciliation (#209, #350)", () => {
    const deferLikeTheTrigger = () =>
      scheduleAppRepair(redis as never, 100, 0, {
        force: true,
        reason: "lifecycle_upgrade",
        lifecycleOnboarding: {
          source: "upgrade",
          allowOnboardingRearm: true,
          reason: "community_mutation_in_progress",
        },
      });
    const run = (nowMs: number) =>
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs,
      });

    it("skips the phase when nothing was deferred", async () => {
      await scheduleAppRepair(redis as never, 100, 0);
      await expect(run(100)).resolves.toBe("complete");
      expect(hoisted.resumeDeferredLifecycleOnboarding).not.toHaveBeenCalled();
    });

    it("runs it with the claimed record and completes once it reconciles", async () => {
      await deferLikeTheTrigger();
      hoisted.resumeDeferredLifecycleOnboarding.mockResolvedValue("reconciled");

      await expect(run(100)).resolves.toBe("complete");
      expect(hoisted.resumeDeferredLifecycleOnboarding).toHaveBeenCalledWith(
        expect.objectContaining({
          nowMs: 100,
          record: expect.objectContaining({
            lifecycleOnboardingSource: "upgrade",
            lifecycleOnboardingReason: "community_mutation_in_progress",
          }),
        }),
      );
    });

    it("defers at the base delay without counting a failure while the lock stays busy", async () => {
      await deferLikeTheTrigger();
      hoisted.resumeDeferredLifecycleOnboarding.mockResolvedValue("deferred");

      await expect(run(100)).resolves.toBe("retry");
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: "0",
        nextRunAt: String(100 + 300_000),
        lastError: "",
        lifecycleOnboardingSource: "upgrade",
      });
    });

    it("retries a failed reconciliation with backoff and keeps the deferral", async () => {
      await deferLikeTheTrigger();
      hoisted.resumeDeferredLifecycleOnboarding.mockRejectedValueOnce(
        new Error("workflow write failed"),
      );

      await expect(run(100)).resolves.toBe("retry");
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: "1",
        lastError: "lifecycle_onboarding: workflow write failed",
        lifecycleOnboardingSource: "upgrade",
      });
    });
  });

  it("defers three busy highlight phases at the base delay without counting failures", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await redis.set(communityGoalMutationLockKey, "manual-creation");
    await scheduleAppRepair(redis as never, 100, 0);

    for (const nowMs of [100, 300_100, 600_100]) {
      await expect(
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          nowMs,
        }),
      ).resolves.toBe("retry");
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: "0",
        nextRunAt: String(nowMs + 300_000),
        lastError: "",
      });
    }
    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).not.toHaveBeenCalled();
    expect(hoisted.backfillSubscriberGoalPostFlair).toHaveBeenCalledOnce();
    expect(hoisted.checkAppAccountHealth).toHaveBeenCalledTimes(3);
    expect(
      info.mock.calls.filter(([line]) =>
        String(line).includes(
          '"event":"community_lease_busy","workflow":"community_goal_mutation","phase":"acquire","reason":"lock_busy","label":"app_repair"',
        ),
      ),
    ).toHaveLength(3);
    info.mockRestore();
    expect(await redis.get(communityGoalMutationLockKey)).toBe(
      "manual-creation",
    );
  });

  it.each([0, 9_000])(
    "defers highlight repair without acquiring its lease when only %d ms remain",
    async (remaining) => {
      let now = 100;
      const deadlineMs = 20_100;
      const set = vi.spyOn(redis, "set");
      hoisted.ensureSubscriberGoalPostFlair.mockImplementationOnce(async () => {
        now = deadlineMs - remaining;
        return { id: "flair_1" };
      });
      await scheduleAppRepair(redis as never, 100, 0);
      await expect(
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          now: () => now,
          deadlineMs,
        }),
      ).resolves.toBe("retry");
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: "0",
        nextRunAt: "60100",
        lastError: "",
      });
      expect(
        set.mock.calls.some(([key]) => key === communityGoalMutationLockKey),
      ).toBe(false);
      expect(
        hoisted.ensureExistingSubscriberGoalHighlighted,
      ).not.toHaveBeenCalled();
      expect(hoisted.backfillSubscriberGoalPostFlair).not.toHaveBeenCalled();
      expect(hoisted.checkAppAccountHealth).toHaveBeenCalledTimes(
        remaining > 0 ? 1 : 0,
      );
    },
  );

  it("repairs highlights and account health first, then resumes bulk flair across runs", async () => {
    let now = 100;
    const postIds = Array.from(
      { length: 200 },
      (_, i) => `t3_${String(i).padStart(3, "0")}`,
    );
    const alreadyFlaired = postIds[0];
    const flaired = new Set([alreadyFlaired]);
    const redditWithFlair = {
      ...reddit,
      getPostById: vi.fn(async (id: string) => {
        now += 150;
        return {
          id,
          subredditId: "t5_example",
          flair: flaired.has(id) ? { templateId: "flair_1" } : undefined,
        };
      }),
      setPostFlair: vi.fn(async ({ postId }: { postId: string }) => {
        now += 150;
        flaired.add(postId);
      }),
    };
    const { backfillSubscriberGoalPostFlair } = await vi.importActual<
      typeof import("./subscriberGoalPostFlair")
    >("./subscriberGoalPostFlair");
    hoisted.backfillSubscriberGoalPostFlair.mockImplementation(
      backfillSubscriberGoalPostFlair,
    );
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue(
      [...postIds].reverse(),
    );
    const run = () =>
      processDueAppRepair({
        reddit: redditWithFlair as never,
        redis: redis as never,
        now: () => now,
        deadlineMs: now + 20_000,
      });

    await scheduleAppRepair(redis as never, now, 0);
    await expect(run()).resolves.toBe("retry"); // The runner maps a defer to this result.
    expect(now).toBeLessThan(20_100);
    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        highlightVerification: { deadlineMs: 20_100 },
      }),
    );
    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).toHaveBeenCalledBefore(hoisted.backfillSubscriberGoalPostFlair);
    expect(hoisted.checkAppAccountHealth).toHaveBeenCalledBefore(
      hoisted.backfillSubscriberGoalPostFlair,
    );
    const deferred = await redis.hGetAll(appRepairStateKey);
    expect(deferred).toMatchObject({
      status: "pending",
      attempts: "0",
      flairBackfillComplete: "false",
    });
    expect(deferred.flairBackfillAfterPostId).toBeTruthy();
    expect(flaired.size).toBeLessThan(postIds.length);

    now = Number(deferred.nextRunAt);
    await scheduleAppRepair(redis as never, now, 0, { force: true });
    for (let pass = 0; pass < 4; pass += 1) {
      if ((await run()) === "complete") break;
      now = Number((await redis.hGetAll(appRepairStateKey)).nextRunAt);
    }
    const completed = await redis.hGetAll(appRepairStateKey);
    expect(completed).toMatchObject({
      status: "complete",
      flairBackfillComplete: "true",
      recurring: "true",
    });
    expect(
      redditWithFlair.getPostById.mock.calls.filter(
        ([id]) => id === alreadyFlaired,
      ),
    ).toHaveLength(1);
    expect(redditWithFlair.setPostFlair).toHaveBeenCalledTimes(199);
    expect(redditWithFlair.setPostFlair).not.toHaveBeenCalledWith(
      expect.objectContaining({ postId: alreadyFlaired }),
    );
    expect(flaired).toEqual(new Set(postIds));

    now = Number(completed.nextRunAt);
    await expect(run()).resolves.toBe("complete");
    expect(redditWithFlair.setPostFlair).toHaveBeenCalledTimes(199);
    expect(hoisted.backfillSubscriberGoalPostFlair).toHaveBeenCalledTimes(4);
  });

  it("rechecks due state after acquiring the app repair lock", async () => {
    await scheduleAppRepair(redis as never, 100, 0);
    const set = redis.set.bind(redis);
    vi.spyOn(redis, "set").mockImplementationOnce(
      async (key, token, options) => {
        expect(key).toBe(appRepairLockKey);
        await redis.hSet(appRepairStateKey, {
          status: "complete",
          recurring: "false",
        });
        await set(key, token, options);
      },
    );

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("not_due");
    expect(hoisted.ensureCommunityPostActivityBackfill).not.toHaveBeenCalled();
    expect(await redis.get(appRepairLockKey)).toBeUndefined();
  });

  it.each(["success", "phase failure", "execution failure"] as const)(
    "keeps a forced target scheduled during %s",
    async (outcome) => {
      const nowMs = 100;
      const run = (at: number) =>
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: at,
        });
      await scheduleAppRepair(redis as never, nowMs, 0);
      await redis.hSet(appRepairStateKey, { attempts: "2" });
      const scheduleDuringRun = async () => {
        expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
          status: "processing",
        });
        await scheduleHighlightRepair(redis as never, {
          nowMs,
          delayMs: (outcome === "execution failure" ? 60 : 5) * 60 * 1000,
          force: true,
          reason: "manual_creation_highlight_degraded",
          targetPostId: "t3_expected",
        });
        if (outcome !== "success") throw new Error("repair failure");
      };
      if (outcome === "execution failure") {
        reddit.getCurrentSubreddit.mockImplementationOnce(scheduleDuringRun);
      } else {
        hoisted.checkAppAccountHealth.mockImplementationOnce(scheduleDuringRun);
      }

      await expect(run(nowMs)).resolves.toBe("retry");
      const nextRunAt =
        nowMs + (outcome === "execution failure" ? 20 : 5) * 60 * 1000;
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        nextRunAt: String(nextRunAt),
        scheduledAt: String(nowMs),
        targetPostId: "t3_expected",
        reason: "manual_creation_highlight_degraded",
        attempts: outcome === "success" ? "2" : "3",
      });
      await expect(run(nextRunAt - 1)).resolves.toBe("not_due");
      await expect(run(nextRunAt)).resolves.toBe("complete");
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "complete",
        targetPostId: "",
      });
    },
  );

  it("retries the completion write if a forced request lands after its read", async () => {
    await scheduleAppRepair(redis as never, 100, 0);
    hoisted.checkAppAccountHealth.mockImplementationOnce(async () => {
      const watch = redis.watch.bind(redis);
      vi.spyOn(redis, "watch").mockImplementationOnce(async (key) => {
        const transaction = await watch(key);
        return {
          ...transaction,
          exec: async () => {
            await scheduleHighlightRepair(redis as never, {
              nowMs: 101,
              delayMs: 300_000,
              force: true,
              reason: "manual_creation_highlight_degraded",
              targetPostId: "t3_expected",
            });
            return transaction.exec();
          },
        };
      });
    });

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("retry");
    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
      nextRunAt: "300101",
      scheduledAt: "101",
      targetPostId: "t3_expected",
    });
  });

  it("keeps a forced follow-up scheduled by highlight reconciliation", async () => {
    const nowMs = 100;
    const delayMs = 60 * 60 * 1000;
    await scheduleAppRepair(redis as never, nowMs, 0);
    await redis.hSet(appRepairStateKey, { attempts: "5" });
    hoisted.ensureExistingSubscriberGoalHighlighted.mockImplementationOnce(
      async () => {
        await scheduleHighlightRepair(redis as never, {
          nowMs,
          delayMs,
          force: true,
          reason: "contradictory_highlight_state",
        });
        return {
          status: "existing_not_highlighted",
          reconciliationOutcome: "degraded",
        };
      },
    );

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs,
      }),
    ).resolves.toBe("retry");
    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
      nextRunAt: String(nowMs + delayMs),
      reason: "contradictory_highlight_state",
      attempts: "6",
    });
  });

  it("runs reconciliation again when the recurring active-surface check is due", async () => {
    await redis.hSet(appRepairStateKey, {
      version: "app_repair_community_highlights_v3",
      status: "complete",
      recurring: "true",
      nextRunAt: "200",
    });

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 199,
      }),
    ).resolves.toBe("not_due");
    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 200,
      }),
    ).resolves.toBe("complete");

    expect(
      hoisted.ensureExistingSubscriberGoalHighlighted,
    ).toHaveBeenCalledOnce();
    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "complete",
      recurring: "true",
      nextRunAt: String(200 + recurringHighlightRepairIntervalMs),
    });
  });

  it("can schedule another lifecycle repair after completion", async () => {
    await redis.hSet(appRepairStateKey, {
      version: "app_repair_community_highlights_v3",
      status: "complete",
      completedAt: "90",
      attempts: "4",
      lastError: "old failure",
    });

    await scheduleAppRepair(redis as never, 100, 0);

    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
      nextRunAt: "100",
      attempts: "0",
      lastError: "",
      scheduledAt: "100",
    });
  });

  it("retries discovery failures without completing empty migrations", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    hoisted.getSubscriberGoalCandidatePostIds.mockRejectedValue(
      new Error("registry unavailable"),
    );
    await scheduleAppRepair(redis as never, 100, 0);

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("retry");

    expect(hoisted.initializePostKindMigration).not.toHaveBeenCalled();
    expect(
      hoisted.initializeLegacyAfterSubscribeActionMigration,
    ).not.toHaveBeenCalled();
    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
      attempts: "1",
    });
  });

  it.each(["only_removed", "live_unpinned", "live_degraded"])(
    "handles removal pauses without hiding live repair failures (%s)",
    async (scenario) => {
      hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
        status: "existing_not_highlighted",
        pausedByRemovedGoal: true,
        removedGoalBlockerPostIds: ["t3_removed"],
        eligiblePostIds: ["t3_removed", "t3_live"],
        unhighlightedEligiblePostIds:
          scenario === "live_unpinned"
            ? ["t3_removed", "t3_live"]
            : ["t3_removed"],
        ...(scenario === "live_degraded"
          ? { reconciliationOutcome: "degraded" }
          : {}),
      });
      await scheduleAppRepair(redis as never, 100, 0);
      const run = (nowMs: number) =>
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          nowMs,
        });
      await expect(run(100)).resolves.toBe(
        scenario === "only_removed" ? "complete" : "retry",
      );
      if (scenario === "only_removed") {
        expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
          status: "complete",
          recurring: "true",
          attempts: "0",
          nextRunAt: String(100 + recurringHighlightRepairIntervalMs),
        });
        await expect(
          run(100 + recurringHighlightRepairIntervalMs),
        ).resolves.toBe("complete");
        expect(
          hoisted.ensureExistingSubscriberGoalHighlighted,
        ).toHaveBeenCalledTimes(2);
      } else {
        expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
          status: "pending",
          attempts: "1",
        });
      }
    },
  );

  it("completes a capacity-only pass and schedules the normal recurring check", async () => {
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "existing_not_highlighted",
      capacityOnly: true,
      reconciliationOutcome: "failed",
      eligiblePostIds: ["t3_full"],
      unhighlightedEligiblePostIds: ["t3_full"],
    });
    await scheduleAppRepair(redis as never, 100, 0);
    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("complete");
    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "complete",
      recurring: "true",
      attempts: "0",
      nextRunAt: String(100 + recurringHighlightRepairIntervalMs),
    });
  });

  it("retries when Community Highlight reconciliation cannot safely complete", async () => {
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "existing_not_highlighted",
      errorMessage: "All six Community Highlight slots are protected.",
    });
    await scheduleAppRepair(redis as never, 100, 0);

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("retry");

    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
      attempts: "1",
      lastError: expect.stringContaining("six Community Highlight slots"),
    });
  });

  it("backs off repeated degraded highlight results instead of scheduling itself in five minutes", async () => {
    const minuteMs = 60_000;
    hoisted.ensureExistingSubscriberGoalHighlighted.mockImplementation(
      async ({ nowMs, scheduleRepairOnDegraded }) => {
        if (scheduleRepairOnDegraded !== false) {
          await scheduleHighlightRepair(redis as never, {
            nowMs,
            delayMs: 5 * minuteMs,
            force: true,
            reason: "highlight_reconciliation_degraded",
          });
        }
        return {
          status: "existing_not_highlighted",
          reconciliationOutcome: "degraded",
          errorMessage: "Missing Manage Posts permission.",
        };
      },
    );
    let nowMs = 100;
    await scheduleAppRepair(redis as never, nowMs, 0);
    for (const [index, delayMinutes] of [5, 10, 20, 40, 60, 60].entries()) {
      await expect(
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          nowMs,
        }),
      ).resolves.toBe("retry");
      const nextRunAt = nowMs + delayMinutes * minuteMs;
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: String(index + 1),
        nextRunAt: String(nextRunAt),
      });
      nowMs = nextRunAt;
    }
  });

  it("completes after a successful discovery finds no eligible post", async () => {
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "missing",
    });
    await scheduleAppRepair(redis as never, 100, 0);

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("complete");

    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "complete",
      recurring: "false",
      lastError: "",
    });
  });

  // #387: on an install whose index migration never completed, the retired
  // log drains in bounded chunks. A partial drain must schedule another run
  // even when the recurring highlight check is off.
  describe("draining the retired subscriber log (#387)", () => {
    const seedRetiredLog = async (members: number) => {
      for (let index = 0; index < members; index += 1) {
        await redis.zAdd(subscriberStatsKey, {
          member: `t2_m${index}:User${index}:1`,
          score: index,
        });
      }
      await redis.hSet(subscriberStatsLegacyMembersByUserIdKey, {
        t2_m0: JSON.stringify(["t2_m0:User0:1"]),
      });
    };
    const run = (nowMs: number) =>
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs,
      });

    beforeEach(() => {
      // No eligible goal, so the recurring highlight check stays off.
      hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
        status: "missing",
      });
      vi.spyOn(console, "info").mockImplementation(() => undefined);
    });

    it("schedules another run after a partial drain and finishes on it", async () => {
      const total = retiredLogBatchSize * retiredLogMaxBatchesPerRun + 2_500;
      await seedRetiredLog(total);
      await scheduleAppRepair(redis as never, 100, 0);

      await run(100);

      expect(await redis.zCard(subscriberStatsKey)).toBe(2_500);
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: "0",
        nextRunAt: String(100 + 300_000),
      });
      expect(await redis.zScore(dueJobsKey, "app_repair")).toBe(100 + 300_000);

      await expect(run(100 + 300_000)).resolves.toBe("complete");

      expect(
        await redis.exists(
          subscriberStatsKey,
          subscriberStatsLegacyMembersByUserIdKey,
        ),
      ).toBe(0);
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "complete",
        recurring: "false",
      });
    });

    // The drain's time reserve is for saving the next run, so app repair
    // must stop there instead of starting discovery or other phases.
    it("defers without starting later phases once the drain reaches its time reserve", async () => {
      await seedRetiredLog(retiredLogBatchSize * 3 + 500);
      await scheduleAppRepair(redis as never, 100, 0);
      let clock = 100;
      const zRemRangeByRank = redis.zRemRangeByRank.bind(redis);
      vi.spyOn(redis, "zRemRangeByRank").mockImplementation(
        async (...args: Parameters<typeof redis.zRemRangeByRank>) => {
          const removed = await zRemRangeByRank(...args);
          clock += 1_000;
          return removed;
        },
      );

      await processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        now: () => clock,
        deadlineMs: 100 + retiredLogFinishReserveMs + 2_500,
      });

      // Three commands fit above the reserve; the fourth would not.
      expect(redis.zRemRangeByRank).toHaveBeenCalledTimes(3);
      expect(hoisted.getSubscriberGoalCandidatePostIds).not.toHaveBeenCalled();
      expect(hoisted.getTrackedPosts).not.toHaveBeenCalled();
      expect(
        hoisted.ensureExistingSubscriberGoalHighlighted,
      ).not.toHaveBeenCalled();
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: "0",
      });
      expect(await redis.zCard(subscriberStatsKey)).toBe(500);
    });

    it("defers without starting later phases when the drain finishes inside its time reserve", async () => {
      await seedRetiredLog(2_500);
      await scheduleAppRepair(redis as never, 100, 0);
      let clock = 100;
      // The last drain command starts above the reserve and ends inside it.
      const hDel = redis.hDel.bind(redis);
      vi.spyOn(redis, "hDel").mockImplementation(
        async (...args: Parameters<typeof redis.hDel>) => {
          const removed = await hDel(...args);
          clock += 2_000;
          return removed;
        },
      );

      await processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        now: () => clock,
        deadlineMs: 100 + retiredLogFinishReserveMs + 1_500,
      });

      expect(
        await redis.exists(
          subscriberStatsKey,
          subscriberStatsLegacyMembersByUserIdKey,
        ),
      ).toBe(0);
      expect(hoisted.getSubscriberGoalCandidatePostIds).not.toHaveBeenCalled();
      expect(hoisted.getTrackedPosts).not.toHaveBeenCalled();
      expect(
        hoisted.ensureExistingSubscriberGoalHighlighted,
      ).not.toHaveBeenCalled();
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        attempts: "0",
      });
    });

    it("retries after a failure between draining the set and the member list", async () => {
      await seedRetiredLog(1_500);
      await scheduleAppRepair(redis as never, 100, 0);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const hDel = vi
        .spyOn(redis, "hDel")
        .mockRejectedValueOnce(new Error("redis unavailable"));

      await expect(run(100)).resolves.toBe("retry");
      expect(await redis.zCard(subscriberStatsKey)).toBe(0);
      expect(await redis.exists(subscriberStatsLegacyMembersByUserIdKey)).toBe(
        1,
      );
      const state = await redis.hGetAll(appRepairStateKey);
      expect(state).toMatchObject({ status: "pending", attempts: "1" });

      hDel.mockRestore();
      await expect(run(Number(state.nextRunAt))).resolves.toBe("complete");
      expect(await redis.exists(subscriberStatsLegacyMembersByUserIdKey)).toBe(
        0,
      );
    });
  });

  it("retries when an expected repair target is still missing", async () => {
    hoisted.ensureExistingSubscriberGoalHighlighted.mockResolvedValue({
      status: "missing",
    });
    await scheduleAppRepair(redis as never, 100, 0);
    await redis.hSet(appRepairStateKey, { targetPostId: "t3_expected" });

    await expect(
      processDueAppRepair({
        reddit: reddit as never,
        redis: redis as never,
        nowMs: 100,
      }),
    ).resolves.toBe("retry");

    expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
      attempts: "1",
      lastError: expect.stringContaining("reconciliation failed"),
    });
  });

  it("recovers a missing lifecycle repair marker after the grace delay and runs once (#513)", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    try {
      // Tick 1: schedules recovery after the grace delay without racing in-flight work.
      await expect(
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: 100,
        }),
      ).resolves.toBe("not_due");
      expect(reddit.getCurrentSubreddit).not.toHaveBeenCalled();
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        reason: "missing_lifecycle_repair_recovery",
        nextRunAt: String(100 + missingLifecycleRepairDelayMs),
      });
      expect(infoSpy.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(
          /app_repair_missing_state_recovered.*"reason":"missing_lifecycle_repair_recovery".*"record":"R-W5-13"/,
        ),
      );

      // Tick 2 (after grace delay): runs repair and marks state complete.
      await expect(
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: 100 + missingLifecycleRepairDelayMs,
        }),
      ).resolves.toBe("complete");
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "complete",
      });

      // Tick 3: settled repair state is not re-scheduled.
      await expect(
        processDueAppRepair({
          reddit: reddit as never,
          redis: redis as never,
          nowMs: 100 + missingLifecycleRepairDelayMs * 2,
        }),
      ).resolves.toBe("not_due");
    } finally {
      infoSpy.mockRestore();
    }
  });
});
