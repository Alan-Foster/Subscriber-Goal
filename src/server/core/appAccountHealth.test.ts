import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import { diagnosticLines } from "../testing/diagnosticLines";
import { resolveAppAccountHealthGate } from "../jobs/appAccountHealth";
import { dueJobsKey } from "../jobs/queue";
import { highlightPermissionIncidentKey } from "../utils/highlightFailureNotifications";
import { watchTestHash, watchTestString } from "../testing/testHashWatch";
import { appAccountRecoveryStateKey } from "./appAccountRecoveryState";
import * as highlightRepair from "../data/highlightRepair";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  appAccountHealthStateKey,
  appAccountHealthRetryStateKey,
  appAccountInstallerKey,
  checkAppAccountHealth,
  rememberAppInstaller,
} from "./appAccountHealth";

class TestRedis {
  private readonly queue = new FakeRedisImpl();
  zAdd = this.queue.zAdd.bind(this.queue);
  zRem = this.queue.zRem.bind(this.queue);
  zScore = this.queue.zScore.bind(this.queue);
  values = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();

  beforeExec?: () => Promise<void>;
  private execChain: Promise<unknown> = Promise.resolve();
  async watch(key: string, ...otherKeys: string[]) {
    if (this.values.has(key)) return watchTestString(this, key);
    // Every watched hash takes part in the conflict check, like Redis WATCH.
    const others = async () =>
      JSON.stringify(await Promise.all(otherKeys.map((k) => this.hGetAll(k))));
    const snapshot = await others();
    const tx = await watchTestHash(this, key, async () => {
      await this.beforeExec?.();
      if ((await others()) !== snapshot)
        throw new Error("2 UNKNOWN: redis: transaction failed");
    });
    // EXEC is atomic in Redis: one transaction's check and writes finish
    // before the next transaction's check starts.
    const exec = tx.exec;
    tx.exec = () => {
      const run = this.execChain.then(exec, exec);
      this.execChain = run.catch(() => undefined);
      return run;
    };
    return tx;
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

describe("app account health", () => {
  let redis: TestRedis;
  let permissions: string[];
  let reddit: {
    getAppUser: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
    modMail: {
      createModNotification: ReturnType<typeof vi.fn<() => Promise<string>>>;
    };
    sendPrivateMessage: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    redis = new TestRedis();
    permissions = ["posts"];
    reddit = {
      getAppUser: vi.fn().mockResolvedValue({
        username: "subscriber-goal",
        getModPermissionsForSubreddit: vi.fn(async () => permissions),
      }),
      modMail: {
        createModNotification: vi
          .fn<() => Promise<string>>()
          .mockResolvedValue("conv_1"),
      },
      sendPrivateMessage: vi.fn().mockResolvedValue(undefined),
    };
  });

  const check = (notify = true) =>
    checkAppAccountHealth({
      reddit: reddit as never,
      redis: redis as never,
      subredditName: "ExampleSub",
      subredditId: "t5_example",
      nowMs: 100,
      notify,
    });

  const tick = (nowMs: number, deadlineMs?: number) =>
    resolveAppAccountHealthGate({
      reddit: reddit as never,
      redis: redis as never,
      now: () => nowMs,
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    });

  it("stores a normalized installer username", async () => {
    await rememberAppInstaller(redis as never, "u/InstallingMod");
    expect(await redis.get(appAccountInstallerKey)).toBe("InstallingMod");
  });

  it("accepts Posts without requiring Flair and records healthy state", async () => {
    await expect(check()).resolves.toMatchObject({
      status: "healthy",
      healthy: true,
      permissions: ["posts"],
      notification: "not_needed",
    });
    expect(await redis.hGetAll(appAccountHealthStateKey)).toMatchObject({
      status: "healthy",
      permissions: "posts",
    });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("sends one mod notification per unhealthy incident", async () => {
    permissions = [];

    await expect(check()).resolves.toMatchObject({
      status: "unhealthy",
      healthy: false,
      notification: "modmail",
    });
    await expect(check()).resolves.toMatchObject({
      healthy: false,
      notification: "deduplicated",
    });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();

    permissions = ["all"];
    await check();
    permissions = [];
    await check();
    expect(reddit.modMail.createModNotification).toHaveBeenCalledTimes(2);
  });

  it.each(["sent", "failed"])(
    "keeps a busy highlight notice pending when the lock holder later %s",
    async (holderOutcome) => {
      permissions = [];
      await rememberAppInstaller(redis as never, "InstallingMod");
      const lockKey = `${highlightPermissionIncidentKey}:lock`;
      await redis.set(lockKey, "other-run");

      await expect(check()).resolves.toMatchObject({ notification: "busy" });
      await expect(
        redis.hGetAll(appAccountHealthStateKey),
      ).resolves.toMatchObject({
        notification: "notifying",
      });
      expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
      expect(reddit.sendPrivateMessage).not.toHaveBeenCalled();
      await expect(redis.get(lockKey)).resolves.toBe("other-run");

      await expect(check(false)).resolves.toMatchObject({
        notification: "not_needed",
      });
      await expect(
        redis.hGetAll(appAccountHealthStateKey),
      ).resolves.toMatchObject({ notification: "notifying" });

      if (holderOutcome === "sent") {
        await redis.set(highlightPermissionIncidentKey, "other-run");
      }
      await redis.del(lockKey);
      const retry = await redis.hGetAll(appAccountHealthRetryStateKey);
      expect(retry.status).toBe("pending");
      await expect(tick(Number(retry.nextRunAt))).resolves.toMatchObject({
        notification: holderOutcome === "sent" ? "deduplicated" : "modmail",
      });
      expect(reddit.modMail.createModNotification).toHaveBeenCalledTimes(
        holderOutcome === "sent" ? 0 : 1,
      );
    },
  );

  it("preserves delivery recorded during a non-notifying health check", async () => {
    permissions = [];
    await redis.hSet(appAccountHealthStateKey, {
      status: "unhealthy",
      notification: "notifying",
    });
    const write = redis.hSet.bind(redis);
    vi.spyOn(redis, "hSet").mockImplementation(async (key, fields) => {
      if (key === appAccountHealthStateKey) {
        await write(key, { notification: "installer_dm" });
      }
      await write(key, fields);
    });

    await check(false);

    await expect(
      redis.hGetAll(appAccountHealthStateKey),
    ).resolves.toMatchObject({ notification: "installer_dm" });
  });

  it("falls back to the stored installer when modmail fails", async () => {
    permissions = [];
    await rememberAppInstaller(redis as never, "InstallingMod");
    reddit.modMail.createModNotification.mockRejectedValue(
      new Error("not a moderator"),
    );

    await expect(check()).resolves.toMatchObject({
      healthy: false,
      notification: "installer_dm",
    });
    expect(reddit.sendPrivateMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: "InstallingMod" }),
    );
  });

  it("does not duplicate alerts during overlapping health checks", async () => {
    permissions = [];
    let releaseNotification!: () => void;
    let markNotificationStarted!: () => void;
    const notificationStarted = new Promise<void>((resolve) => {
      markNotificationStarted = resolve;
    });
    reddit.modMail.createModNotification.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          markNotificationStarted();
          releaseNotification = () => resolve("conv_1");
        }),
    );

    const first = check();
    await notificationStarted;
    const second = await check();
    releaseNotification();

    await expect(first).resolves.toMatchObject({ notification: "modmail" });
    expect(second).toMatchObject({ notification: "busy" });
    await expect(check()).resolves.toMatchObject({
      notification: "deduplicated",
    });
    expect(reddit.modMail.createModNotification).toHaveBeenCalledOnce();
  });

  it("records lookup failures as unknown without changing incident state or notifying", async () => {
    reddit.getAppUser.mockRejectedValue(new Error("permission denied"));

    await expect(check()).resolves.toMatchObject({
      status: "unknown",
      healthy: false,
      permissions: [],
      notification: "not_needed",
    });
    expect(await redis.hGetAll(appAccountHealthStateKey)).toEqual({});
    expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toMatchObject({
      status: "pending",
      attempts: "1",
      subredditName: "ExampleSub",
    });
    expect(reddit.modMail.createModNotification).not.toHaveBeenCalled();
  });

  it("marks repeated unknown-health failures for continued backoff", async () => {
    reddit.getAppUser.mockRejectedValue(new Error("permission denied"));

    await check();
    await check();
    await check();

    expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toMatchObject({
      status: "exhausted",
      attempts: "3",
      subredditName: "ExampleSub",
    });
  });

  it.each([
    { failure: "unhealthy", restoredPermission: "posts" },
    { failure: "unhealthy", restoredPermission: "all" },
    { failure: "unknown", restoredPermission: "posts" },
    { failure: "unknown", restoredPermission: "all" },
  ])(
    "rechecks exhausted $failure health and restores $restoredPermission without an event",
    async ({ failure, restoredPermission }) => {
      permissions = [];
      if (failure === "unknown")
        reddit.getAppUser.mockRejectedValue(
          new Error("temporary Reddit failure"),
        );
      await check();
      for (let attempt = 2; attempt <= 3; attempt++) {
        const retry = await redis.hGetAll(appAccountHealthRetryStateKey);
        await tick(Number(retry.nextRunAt));
      }
      const exhausted = await redis.hGetAll(appAccountHealthRetryStateKey);
      expect(exhausted).toMatchObject({ status: "exhausted", attempts: "3" });
      permissions = [restoredPermission];
      reddit.getAppUser.mockResolvedValue({
        username: "subscriber-goal",
        getModPermissionsForSubreddit: async () => permissions,
      });
      const calls = reddit.getAppUser.mock.calls.length;
      await expect(
        tick(Number(exhausted.nextRunAt) - 1),
      ).resolves.toMatchObject({ healthy: false, status: failure });
      expect(reddit.getAppUser).toHaveBeenCalledTimes(calls);
      await expect(tick(Number(exhausted.nextRunAt))).resolves.toMatchObject({
        status: "healthy",
        healthy: true,
      });
      expect(reddit.getAppUser).toHaveBeenCalledTimes(calls + 1);
      expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toEqual({});
      expect(
        await redis.hGetAll("app_repair_community_highlights_v3_state"),
      ).toMatchObject({ status: "pending", reason: "permissions_restored" });
      expect(reddit.modMail.createModNotification).toHaveBeenCalledTimes(
        failure === "unhealthy" ? 1 : 0,
      );
    },
  );

  it.each(["unhealthy", "unknown"])(
    "continues %s checks with bounded counters and at most hourly backoff",
    async (failure) => {
      permissions = [];
      if (failure === "unknown")
        reddit.getAppUser.mockRejectedValue(
          new Error("temporary Reddit failure"),
        );
      await check();
      for (let attempt = 2; attempt <= 12; attempt++) {
        const nowMs = Number(
          (await redis.hGetAll(appAccountHealthRetryStateKey)).nextRunAt,
        );
        await tick(nowMs);
        const next = await redis.hGetAll(appAccountHealthRetryStateKey);
        expect(next.attempts).toBe(String(Math.min(7, attempt)));
        expect(Number(next.nextRunAt) - nowMs).toBe(
          Math.min(3_600_000, 60_000 * 2 ** (attempt - 1)),
        );
      }
      expect(reddit.getAppUser).toHaveBeenCalledTimes(12);
      expect(reddit.modMail.createModNotification).toHaveBeenCalledTimes(
        failure === "unhealthy" ? 1 : 0,
      );
    },
  );

  it("indexes a legacy retry at its original time and runs it once across overlapping ticks", async () => {
    const dueAt = 5_000;
    const legacyRetry = {
      status: "exhausted",
      attempts: "5",
      nextRunAt: String(dueAt),
      subredditName: "ExampleSub",
      lastError: "missing_posts_permission",
    };
    await redis.hSet(appAccountHealthRetryStateKey, legacyRetry);
    await redis.zAdd(
      dueJobsKey,
      ...Array.from({ length: 25 }, (_, index) => ({
        member: `other_job_${index}`,
        score: dueAt - 1,
      })),
    );
    await expect(tick(dueAt - 1)).resolves.toMatchObject({ healthy: false });
    expect(await redis.zScore(dueJobsKey, "app_account_health")).toBe(dueAt);
    expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toEqual(
      legacyRetry,
    );

    const permissionLookup = new Gate();
    reddit.getAppUser.mockImplementationOnce(async () => {
      permissionLookup.arrive();
      await permissionLookup.released;
      return {
        username: "subscriber-goal",
        getModPermissionsForSubreddit: async () => ["posts"],
      };
    });
    const first = tick(dueAt);
    try {
      await Promise.race([
        permissionLookup.reached,
        first.then(() => {
          throw new Error("The due health retry did not start");
        }),
      ]);
      await expect(tick(dueAt)).resolves.toMatchObject({ healthy: false });
      expect(reddit.getAppUser).toHaveBeenCalledOnce();
    } finally {
      permissionLookup.release();
      await first;
    }
    await expect(first).resolves.toMatchObject({ healthy: true });
    await expect(tick(dueAt)).resolves.toBeUndefined();
    expect(reddit.getAppUser).toHaveBeenCalledOnce();
    expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toEqual({});
    expect(await redis.hGetAll("app_account_health_job_v1_state")).toEqual({});
    expect(
      await redis.zScore(dueJobsKey, "app_account_health"),
    ).toBeUndefined();
  });

  it("keeps the gate closed when its job is scheduled again during a healthy check (#506)", async () => {
    await redis.hSet(appAccountHealthRetryStateKey, {
      status: "pending",
      attempts: "1",
      nextRunAt: "1000",
      subredditName: "ExampleSub",
    });
    reddit.getAppUser.mockImplementationOnce(async () => {
      await redis.hSet("app_account_health_job_v1_state", {
        status: "pending",
      });
      return {
        username: "subscriber-goal",
        getModPermissionsForSubreddit: async () => ["posts"],
      };
    });
    await expect(tick(1_000)).resolves.toMatchObject({
      status: "unknown",
      healthy: false,
    });
  });

  it("keeps the gate closed when the scheduler budget defers a due retry", async () => {
    await redis.hSet(appAccountHealthRetryStateKey, {
      status: "pending",
      attempts: "1",
      nextRunAt: "1000",
      subredditName: "ExampleSub",
    });
    await expect(tick(1_000, 1_000)).resolves.toMatchObject({
      status: "unknown",
      healthy: false,
    });
    expect(reddit.getAppUser).not.toHaveBeenCalled();
    expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toMatchObject({
      nextRunAt: "1000",
      attempts: "1",
    });
    await expect(tick(1_001)).resolves.toMatchObject({ healthy: true });
  });

  it("backs off and retries after a Redis failure during a scheduled health check", async () => {
    const dueAt = 1_000;
    await redis.hSet(appAccountHealthRetryStateKey, {
      status: "pending",
      attempts: "1",
      nextRunAt: String(dueAt),
      subredditName: "ExampleSub",
    });
    const nextAttemptAt = dueAt + 60_000;
    vi.spyOn(redis, "del").mockRejectedValueOnce(
      new Error("Redis unavailable"),
    );

    await expect(tick(dueAt)).resolves.toMatchObject({ healthy: false });
    expect(await redis.zScore(dueJobsKey, "app_account_health")).toBe(
      nextAttemptAt,
    );
    await expect(tick(nextAttemptAt - 1)).resolves.toMatchObject({
      healthy: false,
    });
    expect(reddit.getAppUser).toHaveBeenCalledOnce();
    await expect(tick(nextAttemptAt)).resolves.toMatchObject({ healthy: true });
    expect(reddit.getAppUser).toHaveBeenCalledTimes(2);
    expect(
      await redis.zScore(dueJobsKey, "app_account_health"),
    ).toBeUndefined();
  });

  it("can fail closed without scheduling a permission retry", async () => {
    reddit.getAppUser.mockRejectedValue(new Error("permission denied"));

    await expect(
      checkAppAccountHealth({
        reddit: reddit as never,
        redis: redis as never,
        subredditName: "ExampleSub",
        subredditId: "t5_example",
        scheduleUnknownRetry: false,
        nowMs: 100,
      }),
    ).resolves.toMatchObject({ status: "unknown", healthy: false });
    await expect(redis.hGetAll(appAccountHealthRetryStateKey)).resolves.toEqual(
      {},
    );
  });
  it.each([undefined, [], ["access"], "error"])(
    "leaves terminal recovery unverified for %j",
    async (result) => {
      await redis.hSet(appAccountRecoveryStateKey, {
        status: "missing",
        incidentToken: "old",
      });
      if (result === "error")
        reddit.getAppUser.mockRejectedValueOnce(new Error("inaccessible"));
      else if (result === undefined)
        reddit.getAppUser.mockResolvedValueOnce(undefined);
      else permissions = result as string[];
      expect((await check()).healthy).toBe(false);
      expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
        status: "missing",
        incidentToken: "old",
      });
    },
  );

  it("rejects a new incident arriving between the comparison and transaction commit", async () => {
    await redis.hSet(appAccountRecoveryStateKey, {
      status: "missing",
      incidentToken: "old",
    });
    redis.beforeExec = async () => {
      await redis.hSet(appAccountRecoveryStateKey, {
        status: "pending",
        incidentToken: "new",
      });
    };
    await expect(check()).resolves.toMatchObject({
      status: "unknown",
      healthy: false,
    });
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "pending",
      incidentToken: "new",
    });
    expect(
      await redis.hGetAll("app_repair_community_highlights_v3_state"),
    ).toEqual({});
  });

  it("does not clear active recovery on a healthy permission event", async () => {
    await redis.hSet(appAccountRecoveryStateKey, {
      status: "pending",
      incidentToken: "active",
    });
    await check();
    expect(await redis.hGetAll(appAccountRecoveryStateKey)).toMatchObject({
      status: "pending",
      incidentToken: "active",
    });
  });

  describe("sweep 08A transition lines (R-W6-05)", () => {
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

    it("warns once when unknown-health retries become exhausted", async () => {
      reddit.getAppUser.mockRejectedValue(new Error("permission denied"));
      await check();
      await check();
      expect(
        diagnosticLines(warn, "app_account_health_retry_exhausted"),
      ).toEqual([]);
      await check();
      await check();
      expect(
        diagnosticLines(warn, "app_account_health_retry_exhausted"),
      ).toEqual([
        expect.objectContaining({
          attempts: 3,
          lastError: "permission denied",
          subredditName: "ExampleSub",
        }),
      ]);
      expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toMatchObject({
        status: "exhausted",
        attempts: "4",
      });
    });

    it("logs one restoration after an unhealthy check, and none while health stays stable", async () => {
      permissions = [];
      await check();
      permissions = ["posts"];
      await check();
      await check();
      expect(diagnosticLines(info, "app_account_health_restored")).toEqual([
        expect.objectContaining({
          previousStatus: "unhealthy",
          previousRetryStatus: "pending",
          previousRetryAttempts: 1,
          recoveryStatus: "none",
        }),
      ]);
      expect(await redis.hGetAll(appAccountHealthStateKey)).toMatchObject({
        status: "healthy",
      });
    });

    it("logs one exhaustion when two failing checks overlap at the last pending attempt", async () => {
      reddit.getAppUser.mockRejectedValue(new Error("permission denied"));
      await check();
      await check();
      await Promise.all([check(), check()]);
      expect(
        diagnosticLines(warn, "app_account_health_retry_exhausted"),
      ).toHaveLength(1);
      expect(await redis.hGetAll(appAccountHealthRetryStateKey)).toMatchObject({
        status: "exhausted",
        attempts: "4",
      });
    });

    it("logs one restoration and one repair request when two healthy checks overlap", async () => {
      permissions = [];
      await check();
      permissions = ["posts"];
      const repairs = vi.spyOn(highlightRepair, "scheduleHighlightRepair");
      await Promise.all([check(), check()]);
      expect(diagnosticLines(info, "app_account_health_restored")).toHaveLength(
        1,
      );
      expect(repairs).toHaveBeenCalledTimes(1);
      expect(await redis.hGetAll(appAccountHealthStateKey)).toMatchObject({
        status: "healthy",
      });
      repairs.mockRestore();
    });

    it("does not log a restoration on a first healthy check", async () => {
      await check();
      expect(diagnosticLines(info, "app_account_health_restored")).toEqual([]);
      expect(
        diagnosticLines(info, "app_account_health_check_superseded"),
      ).toEqual([]);
    });

    it("logs a superseded check when recovery changes during the permission lookup", async () => {
      await redis.hSet(appAccountRecoveryStateKey, {
        status: "missing",
        incidentToken: "old",
      });
      reddit.getAppUser.mockResolvedValue({
        username: "subscriber-goal",
        getModPermissionsForSubreddit: async () => {
          await redis.hSet(appAccountRecoveryStateKey, {
            status: "pending",
            incidentToken: "new",
          });
          return permissions;
        },
      });
      await expect(check()).resolves.toMatchObject({ status: "unknown" });
      expect(
        diagnosticLines(info, "app_account_health_check_superseded"),
      ).toEqual([
        expect.objectContaining({ reason: "recovery_state_changed" }),
      ]);
      expect(await redis.hGetAll(appAccountHealthStateKey)).toEqual({});
    });

    it("logs a superseded check when a new incident commits first", async () => {
      await redis.hSet(appAccountRecoveryStateKey, {
        status: "missing",
        incidentToken: "old",
      });
      redis.beforeExec = async () => {
        await redis.hSet(appAccountRecoveryStateKey, {
          status: "pending",
          incidentToken: "new",
        });
      };
      await expect(check()).resolves.toMatchObject({ status: "unknown" });
      expect(
        diagnosticLines(info, "app_account_health_check_superseded"),
      ).toEqual([
        expect.objectContaining({ reason: "recovery_update_conflict" }),
      ]);
      expect(diagnosticLines(info, "app_account_health_restored")).toEqual([]);
    });
  });
});
