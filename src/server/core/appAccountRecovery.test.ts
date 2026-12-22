import { resolveAppAccountRecoveryGate } from "../jobs/appAccountRecovery";
import { dueJobsKey } from "../jobs/queue";
import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import { diagnosticLines } from "../testing/diagnosticLines";
import { watchTestHash, watchTestString } from "../testing/testHashWatch";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  checkAppAccountHealth: vi.fn(),
}));

vi.mock("./appAccountHealth", () => ({
  appAccountHealthRetryStateKey: "app_account_health_v1_retry_state",
  checkAppAccountHealth: hoisted.checkAppAccountHealth,
  subscriberGoalAppUsername: "subscriber-goal",
}));

import { ModeratorInviteRejectedError } from "../utils/moderatorInviteApi";
import {
  appAccountInstallationStateKey,
  appAccountRecoveryDelayMs,
  appAccountRecoveryJobName,
  appAccountRecoveryLockKey,
  appAccountRecoveryStateKey,
  handleAppAccountModeratorAction,
  processAppAccountRecovery,
  recordLifecycleAndScheduleRecovery,
  scheduleAppAccountRecovery,
} from "./appAccountRecovery";

class TestRedis {
  private readonly queue = new FakeRedisImpl();
  zAdd = this.queue.zAdd.bind(this.queue);
  zRem = this.queue.zRem.bind(this.queue);
  zScore = this.queue.zScore.bind(this.queue);
  values = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();

  async watch(key: string) {
    if (this.values.has(key)) return watchTestString(this, key);
    return watchTestHash(this, key);
  }

  async set(
    key: string,
    value: string,
    options?: { nx?: boolean },
  ): Promise<void> {
    if (options?.nx && this.values.has(key)) return;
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

  async hSet(key: string, fields: Record<string, string>): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(fields)) hash.set(field, value);
    this.hashes.set(key, hash);
  }
}

type GetAppUser = () => Promise<{
  username: string;
  getModPermissionsForSubreddit: () => Promise<string[]>;
}>;

type RunRecoveryJob = Parameters<
  typeof resolveAppAccountRecoveryGate
>[0]["scheduler"]["runJob"];

describe("app account recovery", () => {
  let redis: TestRedis;
  let permissions: string[];
  let moderatorResponses: Array<unknown[] | Error>;
  let reddit: {
    getAppUser: ReturnType<typeof vi.fn<GetAppUser>>;
    getModerators: ReturnType<typeof vi.fn>;
    sendPrivateMessage: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  let scheduler: { runJob: ReturnType<typeof vi.fn<RunRecoveryJob>> };

  beforeEach(() => {
    vi.resetAllMocks();
    redis = new TestRedis();
    permissions = ["posts"];
    moderatorResponses = [];
    reddit = {
      getAppUser: vi.fn<GetAppUser>().mockImplementation(async () => ({
        username: "subscriber-goal",
        getModPermissionsForSubreddit: vi.fn(async () => permissions),
      })),
      getModerators: vi.fn().mockImplementation(() => ({
        get: vi.fn(async () => {
          const response = moderatorResponses.shift() ?? [];
          if (response instanceof Error) throw response;
          return response;
        }),
      })),
      sendPrivateMessage: vi.fn().mockResolvedValue(undefined),
    };
    scheduler = {
      runJob: vi
        .fn<RunRecoveryJob>()
        .mockImplementation(
          async () => `job-${scheduler.runJob.mock.calls.length}`,
        ),
    };
    hoisted.checkAppAccountHealth.mockResolvedValue({
      status: "healthy",
      healthy: true,
      permissions: ["posts"],
    });
  });

  const moderator = () => ({ username: "subscriber-goal" });

  const seedTerminal = async (status = "insufficient_permissions") => {
    await redis.hSet(appAccountRecoveryStateKey, {
      status,
      incidentToken: "old",
      subredditName: "ExampleSub",
      reason: "removal",
    });
    const actual =
      await vi.importActual<typeof import("./appAccountHealth")>(
        "./appAccountHealth",
      );
    hoisted.checkAppAccountHealth.mockImplementation(
      actual.checkAppAccountHealth,
    );
  };
  const tick = (nowMs: number, deadlineMs?: number) =>
    resolveAppAccountRecoveryGate({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      now: () => nowMs,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    });

  it("indexes a legacy retry at its original deadline and deduplicates concurrent cron and one-off runs", async () => {
    const dueAt = 120_000;
    const legacyState = {
      status: "pending",
      incidentToken: "legacy-removal",
      subredditName: "ExampleSub",
      reason: "removal",
      removedBy: "RemovingMod",
      attempts: "1",
      dueAt: String(dueAt),
    };
    await redis.hSet(appAccountRecoveryStateKey, legacyState);
    await expect(tick(dueAt - 1)).resolves.toMatchObject({ status: "pending" });
    await expect(tick(dueAt, dueAt)).resolves.toMatchObject({
      status: "pending",
    });
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toEqual(
      legacyState,
    );
    expect(await redis.zScore(dueJobsKey, "app_account_recovery")).toBe(dueAt);
    expect(reddit.sendPrivateMessage).not.toHaveBeenCalled();

    const notification = new Gate();
    reddit.sendPrivateMessage.mockImplementationOnce(async () => {
      notification.arrive();
      await notification.released;
    });
    moderatorResponses = [[moderator()]];
    const first = tick(dueAt);
    try {
      await Promise.race([
        notification.reached,
        first.then(() => {
          throw new Error(
            "The scheduled recovery did not send its notification",
          );
        }),
      ]);
      await expect(tick(dueAt)).resolves.toMatchObject({
        status: "processing",
      });
      await expect(
        processAppAccountRecovery({
          reddit: reddit as never,
          redis: redis as never,
          scheduler,
          incidentToken: legacyState.incidentToken,
          nowMs: dueAt,
        }),
      ).resolves.toMatchObject({ status: "locked" });
    } finally {
      notification.release();
      await first;
    }
    await expect(first).resolves.toMatchObject({ status: "healthy" });
    await expect(tick(dueAt)).resolves.toMatchObject({ status: "healthy" });
    expect(reddit.sendPrivateMessage).toHaveBeenCalledOnce();
    expect(
      await redis.zScore(dueJobsKey, "app_account_recovery"),
    ).toBeUndefined();
    expect(await redis.hGetAll("app_account_recovery_job_v1_state")).toEqual(
      {},
    );
  });

  it("stays locked when its job is scheduled again during a successful recovery (#506)", async () => {
    const dueAt = 60_000;
    await redis.hSet(appAccountRecoveryStateKey, {
      status: "pending",
      incidentToken: "removal",
      subredditName: "ExampleSub",
      reason: "removal",
      removedBy: "RemovingMod",
      attempts: "1",
      dueAt: String(dueAt),
    });
    moderatorResponses = [[moderator()]];
    reddit.sendPrivateMessage.mockImplementationOnce(async () => {
      await redis.hSet("app_account_recovery_job_v1_state", {
        status: "pending",
      });
    });
    await expect(tick(dueAt)).resolves.toEqual({ status: "locked" });
    expect(reddit.sendPrivateMessage).toHaveBeenCalledOnce();
  });

  it("resumes a retry from the stored deadline after one-off scheduling fails", async () => {
    const dueAt = 60_000;
    await redis.hSet(appAccountRecoveryStateKey, {
      status: "pending",
      incidentToken: "removal",
      subredditName: "ExampleSub",
      reason: "removal",
      removedBy: "RemovingMod",
      attempts: "0",
      dueAt: String(dueAt),
    });
    moderatorResponses = [
      new Error("Reddit lookup unavailable"),
      [moderator()],
    ];
    scheduler.runJob.mockRejectedValueOnce(new Error("scheduler unavailable"));

    const retryAt = dueAt + appAccountRecoveryDelayMs;
    await expect(tick(dueAt)).resolves.toMatchObject({ status: "locked" });
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "pending",
      attempts: "1",
      dueAt: String(retryAt),
    });
    await expect(tick(retryAt - 1)).resolves.toMatchObject({
      status: "pending",
    });
    await expect(tick(retryAt)).resolves.toMatchObject({ status: "healthy" });
    await expect(tick(retryAt)).resolves.toMatchObject({ status: "healthy" });
    expect(reddit.getModerators).toHaveBeenCalledTimes(2);
    expect(reddit.sendPrivateMessage).toHaveBeenCalledOnce();
    expect(scheduler.runJob).toHaveBeenCalledOnce();
  });

  it.each([
    "missing",
    "insufficient_permissions",
    "acceptance_failed",
    "verification_failed",
    "exhausted",
  ])(
    "periodically restores persisted %s without a moderator event",
    async (status) => {
      await seedTerminal(status);
      await expect(tick(100)).resolves.toMatchObject({
        status: "healthy",
        incidentToken: "old",
      });
      expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
        status: "healthy",
        permissions: "posts",
      });
      expect(
        await redis.hGetAll("app_repair_community_highlights_v3_state"),
      ).toMatchObject({ status: "pending", reason: "permissions_restored" });
      expect(scheduler.runJob).not.toHaveBeenCalled();
      expect(reddit.sendPrivateMessage).not.toHaveBeenCalled();
    },
  );

  it.each([["posts"], ["all"]])(
    "restores terminal recovery through a permission edit with %j",
    async (permission) => {
      await seedTerminal();
      permissions = [permission];
      await handleAppAccountModeratorAction({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        action: "setpermissions",
        subredditName: "ExampleSub",
        nowMs: 100,
      });
      expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
        status: "healthy",
      });
      const repair = await redis.hGetAll(
        "app_repair_community_highlights_v3_state",
      );
      await tick(200);
      await handleAppAccountModeratorAction({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        action: "setpermissions",
        subredditName: "ExampleSub",
        nowMs: 300,
      });
      expect(
        await redis.hGetAll("app_repair_community_highlights_v3_state"),
      ).toEqual(repair);
    },
  );

  it("backs off unhealthy ticks up to one hour, and resumes with full permissions", async () => {
    await seedTerminal();
    permissions = [];
    let nowMs = 100;
    for (let attempt = 1; attempt <= 9; attempt++) {
      await expect(tick(nowMs)).resolves.toMatchObject({
        status: "insufficient_permissions",
      });
      const next = Number(
        (await redis.hGetAll(appAccountRecoveryStateKey)).nextVerificationAt,
      );
      expect(next - nowMs).toBe(
        Math.min(3_600_000, 60_000 * 2 ** (attempt - 1)),
      );
      const calls = reddit.getAppUser.mock.calls.length;
      await tick(next - 1);
      expect(reddit.getAppUser).toHaveBeenCalledTimes(calls);
      nowMs = next;
    }
    permissions = ["all"];
    await expect(tick(nowMs)).resolves.toMatchObject({ status: "healthy" });
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      permissions: "all",
    });
  });

  it("keeps temporary lookup failures blocked until a later verified tick", async () => {
    await seedTerminal("verification_failed");
    reddit.getAppUser.mockRejectedValueOnce(
      new Error("temporary Reddit API failure"),
    );
    await expect(tick(100)).resolves.toMatchObject({
      status: "verification_failed",
    });
    await expect(tick(60_100)).resolves.toMatchObject({ status: "healthy" });
  });

  it.each(["removal", "reinvite"] as const)(
    "does not clear a newer %s during periodic verification",
    async (reason) => {
      await seedTerminal();
      reddit.getAppUser.mockImplementationOnce(async () => {
        await scheduleAppAccountRecovery({
          redis: redis as never,
          scheduler,
          reason,
          subredditName: "ExampleSub",
          nowMs: 101,
        });
        return {
          username: "subscriber-goal",
          getModPermissionsForSubreddit: async () => ["posts"],
        };
      });
      await expect(tick(100)).resolves.toMatchObject({ status: "pending" });
      expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
        status: "pending",
        reason,
      });
      expect(
        await redis.hGetAll("app_repair_community_highlights_v3_state"),
      ).toEqual({});
    },
  );

  it("does not let an active worker verification overwrite a newer removal", async () => {
    const incidentToken = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "upgrade",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });
    moderatorResponses.push([moderator()]);
    hoisted.checkAppAccountHealth.mockImplementationOnce(async () => {
      await scheduleAppAccountRecovery({
        redis: redis as never,
        scheduler,
        reason: "removal",
        subredditName: "ExampleSub",
        nowMs: 101,
      });
      return { healthy: true };
    });
    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken,
        nowMs: 100,
      }),
    ).resolves.toMatchObject({ status: "stale" });
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "pending",
      reason: "removal",
    });
  });

  it("records install time, preserves it on upgrade, and deduplicates scheduling", async () => {
    const installToken = await recordLifecycleAndScheduleRecovery({
      redis: redis as never,
      scheduler,
      lifecycleSource: "install",
      subredditName: "ExampleSub",
      installerUsername: "u/InstallingMod",
      nowMs: 1_000,
    });
    const duplicateToken = await recordLifecycleAndScheduleRecovery({
      redis: redis as never,
      scheduler,
      lifecycleSource: "install",
      subredditName: "ExampleSub",
      installerUsername: "InstallingMod",
      nowMs: 1_001,
    });
    expect(duplicateToken).toBe(installToken);
    expect(scheduler.runJob).toHaveBeenCalledOnce();
    expect(scheduler.runJob).toHaveBeenCalledWith({
      name: appAccountRecoveryJobName,
      runAt: new Date(1_000 + appAccountRecoveryDelayMs),
      data: { incidentToken: installToken },
    });

    await recordLifecycleAndScheduleRecovery({
      redis: redis as never,
      scheduler,
      lifecycleSource: "upgrade",
      subredditName: "ExampleSub",
      nowMs: 10_000,
    });
    expect(await redis.hGetAll(appAccountInstallationStateKey)).toMatchObject({
      installedAt: "1000",
      latestLifecycleAt: "10000",
      latestLifecycleSource: "upgrade",
      installerUsername: "InstallingMod",
    });
  });

  it("resets install time and creates a new incident for a genuine reinstall", async () => {
    const firstToken = await recordLifecycleAndScheduleRecovery({
      redis: redis as never,
      scheduler,
      lifecycleSource: "install",
      subredditName: "ExampleSub",
      nowMs: 1_000,
    });
    await redis.hSet(appAccountRecoveryStateKey, { status: "healthy" });

    const reinstallToken = await recordLifecycleAndScheduleRecovery({
      redis: redis as never,
      scheduler,
      lifecycleSource: "install",
      subredditName: "ExampleSub",
      nowMs: 600_000,
    });

    expect(reinstallToken).not.toBe(firstToken);
    expect(scheduler.runJob).toHaveBeenCalledTimes(2);
    expect(scheduler.runJob).toHaveBeenLastCalledWith({
      name: appAccountRecoveryJobName,
      runAt: new Date(600_000 + appAccountRecoveryDelayMs),
      data: { incidentToken: reinstallToken },
    });
    expect(await redis.hGetAll(appAccountInstallationStateKey)).toMatchObject({
      installedAt: "600000",
      latestLifecycleAt: "600000",
      latestLifecycleSource: "install",
    });
  });

  it("does not let an upgrade replace a pending removal incident", async () => {
    const removalToken = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      removedBy: "RemovingMod",
      nowMs: 100_000,
    });

    const upgradeToken = await recordLifecycleAndScheduleRecovery({
      redis: redis as never,
      scheduler,
      lifecycleSource: "upgrade",
      subredditName: "ExampleSub",
      installerUsername: "UpgradingMod",
      nowMs: 101_000,
    });

    expect(upgradeToken).toBe(removalToken);
    expect(scheduler.runJob).toHaveBeenCalledOnce();
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      incidentToken: removalToken,
      status: "pending",
      reason: "removal",
      removedBy: "RemovingMod",
      dueAt: "160000",
    });
    expect(await redis.hGetAll(appAccountInstallationStateKey)).toMatchObject({
      latestLifecycleAt: "101000",
      latestLifecycleSource: "upgrade",
      installerUsername: "UpgradingMod",
    });
  });

  it("records an already healthy moderator without accepting an invitation", async () => {
    moderatorResponses = [[moderator()]];
    const acceptInvite = vi.fn();
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "upgrade",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "healthy" });
    expect(acceptInvite).not.toHaveBeenCalled();
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "healthy",
      permissions: "posts",
    });
  });

  it("ignores stale and overlapping scheduler jobs", async () => {
    moderatorResponses = [[moderator()]];
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "upgrade",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: "obsolete-token",
        nowMs: 0,
      }),
    ).resolves.toMatchObject({ status: "stale" });
    await redis.set(appAccountRecoveryLockKey, "another-worker");
    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
      }),
    ).resolves.toMatchObject({ status: "locked" });
    expect(reddit.getModerators).not.toHaveBeenCalled();
  });

  it.each(["lock_busy", "budget_exhausted"] as const)(
    "logs a %s deferral, keeps the incident due and the other owner's lock, then recovers (#348)",
    async (reason) => {
      moderatorResponses = [[moderator()]];
      const token = await scheduleAppAccountRecovery({
        redis: redis as never,
        scheduler,
        reason: "upgrade",
        subredditName: "ExampleSub",
        nowMs: 0,
        dueAtMs: 0,
      });
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      if (reason === "lock_busy") {
        await redis.set(appAccountRecoveryLockKey, "another-worker");
      }
      const before = await redis.hGetAll(appAccountRecoveryStateKey);
      try {
        await expect(
          processAppAccountRecovery({
            reddit: reddit as never,
            redis: redis as never,
            scheduler,
            incidentToken: token,
            nowMs: 0,
            ...(reason === "budget_exhausted" ? { canStart: () => false } : {}),
          }),
        ).resolves.toMatchObject({
          status: reason === "lock_busy" ? "locked" : "not_due",
        });
        expect(info).toHaveBeenCalledWith(
          expect.stringMatching(
            new RegExp(`app_account_recovery_deferred.*"reason":"${reason}"`),
          ),
        );
        expect(await redis.hGetAll(appAccountRecoveryStateKey)).toEqual(before);
        if (reason === "lock_busy") {
          expect(await redis.get(appAccountRecoveryLockKey)).toBe(
            "another-worker",
          );
          await redis.del(appAccountRecoveryLockKey);
        }
        await expect(
          processAppAccountRecovery({
            reddit: reddit as never,
            redis: redis as never,
            scheduler,
            incidentToken: token,
            nowMs: 0,
          }),
        ).resolves.toMatchObject({ status: "healthy" });
      } finally {
        info.mockRestore();
      }
    },
  );

  it("accepts a valid invitation and verifies membership and permissions", async () => {
    moderatorResponses = [[], [moderator()]];
    const acceptInvite = vi.fn().mockResolvedValue(undefined);
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "reinvite",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "healthy" });
    expect(acceptInvite).toHaveBeenCalledWith("ExampleSub");
    expect(reddit.getModerators).toHaveBeenCalledTimes(2);
  });

  it("accepts a private invitation and retries only propagation verification", async () => {
    moderatorResponses = [
      new Error("7 PERMISSION_DENIED: 403 Forbidden: private"),
      new Error("7 PERMISSION_DENIED: 403 Forbidden: private"),
      [moderator()],
    ];
    const acceptInvite = vi.fn().mockResolvedValue(undefined);
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "PrivateSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "pending" });
    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: appAccountRecoveryDelayMs,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "healthy" });
    expect(acceptInvite).toHaveBeenCalledWith("PrivateSub");
    expect(acceptInvite).toHaveBeenCalledOnce();
    expect(reddit.getModerators).toHaveBeenCalledTimes(3);
  });

  it("records a private subreddit with no valid invitation as terminally missing", async () => {
    moderatorResponses = [
      new Error("7 PERMISSION_DENIED: 403 Forbidden: private"),
    ];
    const acceptInvite = vi
      .fn()
      .mockRejectedValue(new ModeratorInviteRejectedError(["NO_INVITE"]));
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "PrivateSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "missing" });
    expect(scheduler.runJob).toHaveBeenCalledOnce();
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "missing",
      lastError: "NO_INVITE",
    });
  });

  it("does not claim success until accepted membership can be verified", async () => {
    moderatorResponses = [[], []];
    const acceptInvite = vi.fn().mockResolvedValue(undefined);
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "reinvite",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "pending" });
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "pending",
      attempts: "1",
      dueAt: "60000",
    });
  });

  it("records a structured rejection as missing without retrying", async () => {
    moderatorResponses = [[]];
    const acceptInvite = vi
      .fn()
      .mockRejectedValue(new ModeratorInviteRejectedError(["NO_INVITE"]));
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "missing" });
    expect(scheduler.runJob).toHaveBeenCalledTimes(1);
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "missing",
      lastError: "NO_INVITE",
    });
  });

  it("suppresses the general fallback after delivering the removal PM", async () => {
    moderatorResponses = [[]];
    const acceptInvite = vi
      .fn()
      .mockRejectedValue(new ModeratorInviteRejectedError(["NO_INVITE"]));
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      removedBy: "RemovingMod",
      nowMs: 0,
      dueAtMs: 0,
    });

    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: token,
      nowMs: 0,
      acceptInvite,
    });

    expect(reddit.sendPrivateMessage).toHaveBeenCalledOnce();
    expect(hoisted.checkAppAccountHealth).toHaveBeenCalledWith(
      expect.objectContaining({ notify: false }),
    );
  });

  it("retains general recovery guidance when the removal PM fails", async () => {
    moderatorResponses = [[]];
    reddit.sendPrivateMessage.mockRejectedValue(new Error("PM unavailable"));
    const acceptInvite = vi
      .fn()
      .mockRejectedValue(new ModeratorInviteRejectedError(["NO_INVITE"]));
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      removedBy: "RemovingMod",
      nowMs: 0,
      dueAtMs: 0,
    });

    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: token,
      nowMs: 0,
      acceptInvite,
    });

    expect(hoisted.checkAppAccountHealth).toHaveBeenCalledWith(
      expect.objectContaining({ notify: true }),
    );
  });

  it("deduplicates a removal event even after its incident is terminal", async () => {
    moderatorResponses = [[]];
    const acceptInvite = vi
      .fn()
      .mockRejectedValue(new ModeratorInviteRejectedError(["NO_INVITE"]));
    const event = {
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      action: "removemoderator",
      actionedAt: "2026-11-01T12:00:00.000Z",
      moderatorName: "RemovingMod",
      subredditName: "ExampleSub",
      nowMs: 0,
      acceptInvite,
    };
    const scheduled = await handleAppAccountModeratorAction(event);
    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: scheduled!.incidentToken!,
      nowMs: 60_000,
      acceptInvite,
    });

    await expect(
      handleAppAccountModeratorAction({ ...event, nowMs: 60_001 }),
    ).resolves.toMatchObject({
      status: "missing",
      incidentToken: scheduled!.incidentToken,
    });
    expect(scheduler.runJob).toHaveBeenCalledOnce();
    expect(reddit.sendPrivateMessage).toHaveBeenCalledOnce();
  });

  it("retries a transport failure once, then records acceptance failure", async () => {
    moderatorResponses = [[], []];
    const acceptInvite = vi.fn().mockRejectedValue(new Error("gateway down"));
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: token,
      nowMs: 0,
      acceptInvite,
    });
    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 60_000,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "acceptance_failed" });
    expect(acceptInvite).toHaveBeenCalledTimes(2);
    expect(scheduler.runJob).toHaveBeenCalledTimes(2);
  });

  it("records insufficient permissions without trying invitation acceptance", async () => {
    permissions = ["flair"];
    moderatorResponses = [[moderator()]];
    const acceptInvite = vi.fn();
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "upgrade",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });

    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 0,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "insufficient_permissions" });
    expect(acceptInvite).not.toHaveBeenCalled();
  });

  it("delays and deduplicates the exact removal notification", async () => {
    moderatorResponses = [[moderator()]];
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      removedBy: "RemovingMod",
      nowMs: 0,
      dueAtMs: 60_000,
    });
    await expect(
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken: token,
        nowMs: 59_999,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(reddit.sendPrivateMessage).not.toHaveBeenCalled();

    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: token,
      nowMs: 60_000,
    });
    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: token,
      nowMs: 60_001,
    });
    expect(reddit.sendPrivateMessage).toHaveBeenCalledOnce();
    expect(reddit.sendPrivateMessage).toHaveBeenCalledWith({
      to: "RemovingMod",
      subject: "Subscriber Goal Moderator Account Removed",
      text:
        "Subscriber Goal lost moderator access in r/ExampleSub.\n\n" +
        "To restore it, invite u/subscriber-goal with Manage Posts permission. To remove the app, uninstall it from your community’s App Installation Page:\n\n" +
        "[https://developers.reddit.com/r/ExampleSub/apps/subscriber-goal](https://developers.reddit.com/r/ExampleSub/apps/subscriber-goal)\n\n" +
        "This notice was sent to u/RemovingMod. This is an automated message.",
    });
  });

  it("does not guess a recipient when the removing moderator is masked", async () => {
    moderatorResponses = [[moderator()]];
    const token = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      nowMs: 0,
      dueAtMs: 0,
    });
    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: token,
      nowMs: 0,
    });
    expect(reddit.sendPrivateMessage).not.toHaveBeenCalled();
  });

  it("does not accept reinvitations during the initial setup window", async () => {
    await redis.hSet(appAccountInstallationStateKey, { installedAt: "1000" });
    const acceptInvite = vi.fn();
    await expect(
      handleAppAccountModeratorAction({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        action: "invitemoderator",
        subredditName: "ExampleSub",
        nowMs: 60_999,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "not_due" });
    expect(acceptInvite).not.toHaveBeenCalled();
    expect(scheduler.runJob).not.toHaveBeenCalled();
  });

  it("accepts a subsequent reinvitation after the setup window", async () => {
    await redis.hSet(appAccountInstallationStateKey, { installedAt: "1000" });
    moderatorResponses = [[], [moderator()]];
    const acceptInvite = vi.fn().mockResolvedValue(undefined);
    await expect(
      handleAppAccountModeratorAction({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        action: "invitemoderator",
        subredditName: "ExampleSub",
        nowMs: 61_000,
        acceptInvite,
      }),
    ).resolves.toMatchObject({ status: "healthy" });
    expect(acceptInvite).toHaveBeenCalledOnce();
  });

  it("deduplicates redelivered reinvitation events", async () => {
    await redis.hSet(appAccountInstallationStateKey, { installedAt: "1" });
    moderatorResponses = [[], [moderator()]];
    const acceptInvite = vi.fn().mockResolvedValue(undefined);
    const event = {
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      action: "invitemoderator",
      actionedAt: "2026-11-01T12:01:00.000Z",
      subredditName: "ExampleSub",
      nowMs: 61_000,
      acceptInvite,
    };

    await handleAppAccountModeratorAction(event);
    await handleAppAccountModeratorAction({ ...event, nowMs: 61_001 });

    expect(acceptInvite).toHaveBeenCalledOnce();
    expect(scheduler.runJob).toHaveBeenCalledOnce();
  });

  it("accepts a reinvitation without replacing the delayed removal incident", async () => {
    await redis.hSet(appAccountInstallationStateKey, { installedAt: "1" });
    moderatorResponses = [[], [moderator()], [moderator()]];
    const acceptInvite = vi.fn().mockResolvedValue(undefined);
    const removalToken = await scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason: "removal",
      subredditName: "ExampleSub",
      removedBy: "RemovingMod",
      nowMs: 60_000,
      dueAtMs: 120_000,
    });

    await expect(
      handleAppAccountModeratorAction({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        action: "invitemoderator",
        subredditName: "ExampleSub",
        nowMs: 61_000,
        acceptInvite,
      }),
    ).resolves.toMatchObject({
      status: "healthy",
      incidentToken: removalToken,
    });
    expect(reddit.sendPrivateMessage).not.toHaveBeenCalled();
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "pending",
      reason: "removal",
      incidentToken: removalToken,
      recoveredAt: "61000",
    });

    await processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken: removalToken,
      nowMs: 120_000,
      acceptInvite,
    });
    expect(reddit.sendPrivateMessage).toHaveBeenCalledOnce();
    expect(acceptInvite).toHaveBeenCalledOnce();
  });

  describe("sweep 08A transition lines (R-W6-06)", () => {
    let info: ReturnType<typeof vi.spyOn>;
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      return () => {
        info.mockRestore();
        warn.mockRestore();
      };
    });
    const schedule = () =>
      scheduleAppAccountRecovery({
        redis: redis as never,
        scheduler,
        reason: "removal",
        subredditName: "ExampleSub",
        nowMs: 0,
        dueAtMs: 0,
      });
    const run = (
      incidentToken: string,
      nowMs: number,
      acceptInvite: (subredditName: string) => Promise<void>,
    ) =>
      processAppAccountRecovery({
        reddit: reddit as never,
        redis: redis as never,
        scheduler,
        incidentToken,
        nowMs,
        acceptInvite,
      });

    it("logs the scheduled retry, then one exhaustion warning with attempts and the error", async () => {
      moderatorResponses = [[], []];
      const acceptInvite = vi.fn().mockRejectedValue(new Error("gateway down"));
      const token = await schedule();

      await expect(run(token, 0, acceptInvite)).resolves.toMatchObject({
        status: "pending",
      });
      expect(
        diagnosticLines(info, "app_account_recovery_retry_scheduled"),
      ).toEqual([
        expect.objectContaining({
          incidentToken: token,
          attempts: 1,
          dueAt: 60_000,
          pendingOutcome: "acceptance_failed",
        }),
      ]);
      expect(diagnosticLines(warn, "app_account_recovery_exhausted")).toEqual(
        [],
      );

      await expect(run(token, 60_000, acceptInvite)).resolves.toMatchObject({
        status: "acceptance_failed",
      });
      expect(diagnosticLines(warn, "app_account_recovery_exhausted")).toEqual([
        expect.objectContaining({
          incidentToken: token,
          outcome: "acceptance_failed",
          attempts: 2,
          lastError: expect.stringContaining("gateway down"),
        }),
      ]);
      expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
        status: "acceptance_failed",
        attempts: "2",
      });
    });

    it("keeps the pending incident and its retry line when scheduler delivery fails", async () => {
      moderatorResponses = [[]];
      const token = await schedule();
      scheduler.runJob.mockRejectedValueOnce(
        new Error("scheduler unavailable"),
      );
      await expect(
        run(token, 0, vi.fn().mockRejectedValue(new Error("gateway down"))),
      ).rejects.toThrow("scheduler unavailable");
      expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
        status: "pending",
        attempts: "1",
        dueAt: "60000",
        schedulerJobId: "",
      });
      expect(
        diagnosticLines(info, "app_account_recovery_retry_scheduled"),
      ).toHaveLength(1);
    });

    it("logs a superseded retry and schedules nothing when a new incident replaces this one", async () => {
      moderatorResponses = [[]];
      const token = await schedule();
      const jobs = scheduler.runJob.mock.calls.length;
      const acceptInvite = vi.fn(async () => {
        await redis.hSet(appAccountRecoveryStateKey, {
          incidentToken: "newer",
        });
        throw new Error("gateway down");
      });
      await expect(run(token, 0, acceptInvite)).resolves.toMatchObject({
        status: "stale",
      });
      expect(diagnosticLines(info, "app_account_recovery_superseded")).toEqual([
        expect.objectContaining({ phase: "retry", incidentToken: token }),
      ]);
      expect(
        diagnosticLines(info, "app_account_recovery_retry_scheduled"),
      ).toEqual([]);
      expect(scheduler.runJob).toHaveBeenCalledTimes(jobs);
    });

    it("returns stale, not a terminal failure, when a newer incident wins the final attempt", async () => {
      moderatorResponses = [[], []];
      const token = await schedule();
      await run(token, 0, vi.fn().mockRejectedValue(new Error("gateway down")));
      const acceptInvite = vi.fn(async () => {
        await redis.hSet(appAccountRecoveryStateKey, {
          incidentToken: "newer",
        });
        throw new Error("gateway down");
      });
      await expect(run(token, 60_000, acceptInvite)).resolves.toEqual({
        status: "stale",
        incidentToken: token,
      });
      const state = await redis.hGetAll(appAccountRecoveryStateKey);
      expect(state.incidentToken).toBe("newer");
      expect(state.status).not.toBe("acceptance_failed");
      expect(diagnosticLines(warn, "app_account_recovery_exhausted")).toEqual(
        [],
      );
      expect(diagnosticLines(info, "app_account_recovery_superseded")).toEqual([
        expect.objectContaining({ phase: "exhaust", incidentToken: token }),
      ]);
    });

    it("logs no retry or exhaustion line for a recovery that succeeds", async () => {
      moderatorResponses = [[], [moderator()]];
      const token = await schedule();
      await expect(
        run(token, 0, vi.fn().mockResolvedValue(undefined)),
      ).resolves.toMatchObject({ status: "healthy" });
      expect(
        diagnosticLines(info, "app_account_recovery_retry_scheduled"),
      ).toEqual([]);
      expect(diagnosticLines(warn, "app_account_recovery_exhausted")).toEqual(
        [],
      );
    });

    it("counts a stale processing claim as an attempt and exhausts after maxAttempts (#206 F-12-3)", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const token = await schedule();
        // Simulate a removal incident whose DM was already delivered before
        // the prior run was killed mid-flight with status=processing.
        await redis.hSet(appAccountRecoveryStateKey, {
          status: "processing",
          attempts: "0",
          dueAt: "0",
          removedBy: "ModAlice",
          notification: "sent",
        });
        await redis.set(
          `app_account_recovery_v1_notification:${token}`,
          "sent",
        );
        moderatorResponses = [[]];
        hoisted.checkAppAccountHealth.mockResolvedValue({
          status: "unhealthy",
          healthy: false,
        });
        await expect(
          run(
            token,
            1_000,
            vi.fn().mockRejectedValue(new Error("gateway down")),
          ),
        ).resolves.toMatchObject({ status: "acceptance_failed" });
        expect(
          diagnosticLines(warn, "app_account_recovery_claim_interrupted"),
        ).toEqual([
          expect.objectContaining({ incidentToken: token, attempts: 1 }),
        ]);
        expect(reddit.sendPrivateMessage).not.toHaveBeenCalled();

        // Second incident killed twice: no removal DM sent -> notify: true.
        const token2 = await schedule();
        await redis.hSet(appAccountRecoveryStateKey, {
          status: "processing",
          attempts: "1",
          dueAt: "0",
          removedBy: "ModAlice",
        });
        hoisted.checkAppAccountHealth.mockClear();
        const acceptInvite = vi.fn();
        await expect(run(token2, 2_000, acceptInvite)).resolves.toEqual({
          status: "exhausted",
          incidentToken: token2,
        });
        expect(acceptInvite).not.toHaveBeenCalled();
        expect(hoisted.checkAppAccountHealth).toHaveBeenCalledWith(
          expect.objectContaining({ notify: true }),
        );
        expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
          status: "exhausted",
          outcome: "exhausted",
          attempts: "2",
        });
        expect(
          diagnosticLines(errorSpy, "app_account_recovery_exhausted"),
        ).toEqual([
          expect.objectContaining({
            incidentToken: token2,
            attempts: 2,
            reason: "claim_interrupted",
          }),
        ]);

        // Re-running after exhaustion is a no-op.
        reddit.getModerators.mockClear();
        hoisted.checkAppAccountHealth.mockClear();
        await expect(run(token2, 3_000, acceptInvite)).resolves.toEqual({
          status: "exhausted",
          incidentToken: token2,
        });
        expect(reddit.getModerators).not.toHaveBeenCalled();
        expect(hoisted.checkAppAccountHealth).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("persists exhausted before checkAppAccountHealth so a failing health check cannot loop (#206 F-12-3)", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const token = await schedule();
        await redis.hSet(appAccountRecoveryStateKey, {
          status: "processing",
          attempts: "1",
          dueAt: "0",
          removedBy: "ModAlice",
          notification: "sent",
        });
        hoisted.checkAppAccountHealth.mockRejectedValueOnce(
          new Error("health check timed out"),
        );
        await expect(run(token, 2_000, vi.fn())).resolves.toEqual({
          status: "exhausted",
          incidentToken: token,
        });
        expect(hoisted.checkAppAccountHealth).toHaveBeenCalledWith(
          expect.objectContaining({ notify: false }),
        );
        expect(
          diagnosticLines(
            warn,
            "app_account_recovery_exhaustion_health_failed",
          ),
        ).toEqual([
          expect.objectContaining({ incidentToken: token, attempts: 2 }),
        ]);
        expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
          status: "exhausted",
          outcome: "exhausted",
          attempts: "2",
        });
        // Next run does not repeat the give-up step or call checkAppAccountHealth again.
        hoisted.checkAppAccountHealth.mockClear();
        await expect(run(token, 3_000, vi.fn())).resolves.toEqual({
          status: "exhausted",
          incidentToken: token,
        });
        expect(hoisted.checkAppAccountHealth).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("suppresses health alert when only the notification claim key was saved before kill (#206 F-12-3)", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const token = await schedule();
        // Run was killed after setting the notification claim key and sending
        // the DM, before writing notification="sent" to the state hash.
        await redis.hSet(appAccountRecoveryStateKey, {
          status: "processing",
          attempts: "1",
          dueAt: "0",
          removedBy: "ModAlice",
        });
        await redis.set(
          `app_account_recovery_v1_notification:${token}`,
          "claim-token",
        );
        hoisted.checkAppAccountHealth.mockResolvedValueOnce({
          status: "unhealthy",
          healthy: false,
        });
        await expect(run(token, 2_000, vi.fn())).resolves.toEqual({
          status: "exhausted",
          incidentToken: token,
        });
        expect(hoisted.checkAppAccountHealth).toHaveBeenCalledWith(
          expect.objectContaining({ notify: false }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("returns healthy without logging exhausted when checkAppAccountHealth confirms recovery (#206 F-12-3)", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const token = await schedule();
        await redis.hSet(appAccountRecoveryStateKey, {
          status: "processing",
          attempts: "1",
          dueAt: "0",
        });
        hoisted.checkAppAccountHealth.mockResolvedValueOnce({
          status: "healthy",
          healthy: true,
        });
        await expect(run(token, 2_000, vi.fn())).resolves.toEqual({
          status: "healthy",
          incidentToken: token,
        });
        expect(
          diagnosticLines(errorSpy, "app_account_recovery_exhausted"),
        ).toEqual([]);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("does not count a budget-deferred pending run as an interrupted claim (#206 F-12-3)", async () => {
      const token = await schedule();
      await expect(
        processAppAccountRecovery({
          reddit: reddit as never,
          redis: redis as never,
          scheduler,
          incidentToken: token,
          nowMs: 1_000,
          canStart: () => false,
        }),
      ).resolves.toEqual({ status: "not_due", incidentToken: token });
      expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
        status: "pending",
        attempts: "0",
      });
      expect(
        diagnosticLines(warn, "app_account_recovery_claim_interrupted"),
      ).toEqual([]);
    });

    it("returns stale if a newer incident replaces an interrupted claim before exhaustion commits", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const token = await schedule();
        await redis.hSet(appAccountRecoveryStateKey, {
          status: "processing",
          attempts: "1",
          dueAt: "0",
        });
        const originalWatch = redis.watch.bind(redis);
        vi.spyOn(redis, "watch").mockImplementationOnce(async (key) => {
          const tx = await originalWatch(key);
          if (key === appAccountRecoveryStateKey) {
            await redis.hSet(appAccountRecoveryStateKey, {
              incidentToken: "newer-incident",
              status: "pending",
            });
          }
          return tx;
        });
        await expect(run(token, 2_000, vi.fn())).resolves.toEqual({
          status: "stale",
          incidentToken: token,
        });
        expect(reddit.getModerators).not.toHaveBeenCalled();
        expect(hoisted.checkAppAccountHealth).not.toHaveBeenCalled();
        expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
          incidentToken: "newer-incident",
          status: "pending",
        });
        expect(
          diagnosticLines(errorSpy, "app_account_recovery_exhausted"),
        ).toEqual([]);
        expect(
          diagnosticLines(info, "app_account_recovery_superseded"),
        ).toEqual([
          expect.objectContaining({ phase: "exhaust", incidentToken: token }),
        ]);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});
