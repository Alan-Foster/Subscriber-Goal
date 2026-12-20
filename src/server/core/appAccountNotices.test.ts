import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticLines } from "../testing/diagnosticLines";
import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import { highlightPermissionIncidentKey } from "../utils/highlightFailureNotifications";
import { ModeratorInviteRejectedError } from "../utils/moderatorInviteApi";
import {
  appAccountHealthMaxNoticeAttempts,
  appAccountHealthStateKey,
  checkAppAccountHealth,
  rememberAppInstaller,
} from "./appAccountHealth";
import {
  processAppAccountRecovery,
  scheduleAppAccountRecovery,
  type AppAccountRecoveryReason,
} from "./appAccountRecovery";
import { appAccountRecoveryStateKey } from "./appAccountRecoveryState";

// #204: the real health check and recovery together, unlike
// appAccountRecovery.test.ts, which replaces the health check.
describe("app account notices", () => {
  const start = Date.now();
  let redis: FakeRedisImpl;
  let permissions: string[];
  let isModerator: boolean;
  const modmail = vi.fn<() => Promise<string>>();
  const sendPrivateMessage = vi.fn<(message: unknown) => Promise<void>>();
  const scheduler = { runJob: vi.fn(async () => "job") };
  const reddit = {
    getAppUser: async () => ({
      username: "subscriber-goal",
      getModPermissionsForSubreddit: async () => permissions,
    }),
    getModerators: () => ({
      get: async () => (isModerator ? [{ username: "subscriber-goal" }] : []),
    }),
    modMail: { createModNotification: modmail },
    sendPrivateMessage,
  };

  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    redis = new FakeRedisImpl();
    permissions = [];
    isModerator = false;
    modmail.mockReset().mockResolvedValue("conv_1");
    sendPrivateMessage.mockReset().mockResolvedValue(undefined);
  });

  const check = async (atMs = start, notify = true) =>
    (
      await checkAppAccountHealth({
        reddit: reddit as never,
        redis: redis as never,
        subredditName: "ExampleSub",
        subredditId: "t5_example",
        nowMs: atMs,
        notify,
      })
    ).notification;
  const stored = async () =>
    (await redis.hGetAll(appAccountHealthStateKey)).notification;
  const schedule = (
    reason: AppAccountRecoveryReason,
    atMs: number,
    removedBy?: string,
  ) =>
    scheduleAppAccountRecovery({
      redis: redis as never,
      scheduler,
      reason,
      subredditName: "ExampleSub",
      subredditId: "t5_example",
      ...(removedBy ? { removedBy } : {}),
      nowMs: atMs,
      dueAtMs: atMs,
    });
  const recover = (incidentToken: string, atMs: number) =>
    processAppAccountRecovery({
      reddit: reddit as never,
      redis: redis as never,
      scheduler,
      incidentToken,
      nowMs: atMs,
      acceptInvite: async () => {
        throw new ModeratorInviteRejectedError(["NO_INVITE"]);
      },
    });
  const runIncident = async (
    reason: AppAccountRecoveryReason,
    atMs: number,
    removedBy?: string,
  ) => recover(await schedule(reason, atMs, removedBy), atMs);

  describe("a notice that failed (F-12-1)", () => {
    it("is sent by the next check, then never repeated", async () => {
      modmail.mockRejectedValueOnce(new Error("down"));
      expect(await check()).toBe("failed");
      expect(await stored()).toBe("failed");

      expect(await check(start + 1)).toBe("modmail");
      expect(await stored()).toBe("modmail");
      expect(await check(start + 2)).toBe("deduplicated");
      expect(modmail).toHaveBeenCalledTimes(2);
    });

    it("is not sent by a check that may not notify", async () => {
      modmail.mockRejectedValueOnce(new Error("down"));
      await check();
      expect(await check(start + 1, false)).toBe("not_needed");
      expect(await stored()).toBe("failed");
      expect(modmail).toHaveBeenCalledOnce();
    });

    it("stops at the cap with one log line", async () => {
      const warn = vi.spyOn(console, "warn");
      modmail.mockRejectedValue(new Error("down"));
      for (let i = 1; i < appAccountHealthMaxNoticeAttempts; i += 1)
        expect(await check(start + i)).toBe("failed");
      expect(await check(start + 100)).toBe("exhausted");
      expect(await check(start + 101)).toBe("exhausted");
      expect(await stored()).toBe("exhausted");
      expect(modmail).toHaveBeenCalledTimes(appAccountHealthMaxNoticeAttempts);
      expect(
        diagnosticLines(warn, "app_account_health_notification_exhausted"),
      ).toMatchObject([{ attempts: appAccountHealthMaxNoticeAttempts }]);
    });

    it("gets a full set of tries again after the account was healthy", async () => {
      modmail.mockRejectedValue(new Error("down"));
      for (let i = 1; i <= appAccountHealthMaxNoticeAttempts; i += 1)
        await check(start + i);
      permissions = ["posts"];
      await check(start + 200);
      permissions = [];
      expect(await check(start + 201)).toBe("failed");
      modmail.mockResolvedValue("conv_2");
      expect(await check(start + 202)).toBe("modmail");
    });

    it("counts tries that were cut off, so they also stop at the cap", async () => {
      await redis.hSet(appAccountHealthStateKey, {
        status: "unhealthy",
        notification: "notifying",
        notificationAttempts: String(appAccountHealthMaxNoticeAttempts),
      });
      const warn = vi.spyOn(console, "warn");
      expect(await check()).toBe("exhausted");
      expect(modmail).not.toHaveBeenCalled();
      expect(
        diagnosticLines(warn, "app_account_health_notification_exhausted"),
      ).toHaveLength(1);
    });

    it("saves the try before sending", async () => {
      let during: Record<string, string> = {};
      modmail.mockImplementation(async () => {
        during = await redis.hGetAll(appAccountHealthStateKey);
        return "conv_1";
      });
      await check();
      expect(during).toMatchObject({
        notification: "notifying",
        notificationAttempts: "1",
      });
    });

    it("doesn't count a check that only met a busy lock", async () => {
      const lockKey = `${highlightPermissionIncidentKey}:lock`;
      await redis.set(lockKey, "other-run");
      for (let i = 0; i <= appAccountHealthMaxNoticeAttempts; i += 1)
        expect(await check(start + i)).toBe("busy");
      await redis.del(lockKey);
      expect(await check(start + 100)).toBe("modmail");
    });

    it("is retried when an older version stored the failure", async () => {
      await redis.hSet(appAccountHealthStateKey, {
        status: "unhealthy",
        notification: "failed",
      });
      expect(await check()).toBe("modmail");
    });

    it("is sent once by two overlapping retries", async () => {
      modmail.mockRejectedValueOnce(new Error("down"));
      await check();
      const sending = new Gate();
      modmail.mockImplementation(async () => {
        sending.arrive();
        await sending.released;
        return "conv_1";
      });
      const first = check(start + 1);
      await sending.reached;
      expect(await check(start + 2)).toBe("busy");
      sending.release();
      expect(await first).toBe("modmail");
      expect(modmail).toHaveBeenCalledTimes(2);
    });
  });

  it.each(["modmail", "installer_dm", "deduplicated"])(
    "doesn't repeat a notice stored as %s",
    async (notification) => {
      await redis.hSet(appAccountHealthStateKey, {
        status: "unhealthy",
        notification,
      });
      expect(await check()).toBe("deduplicated");
      expect(await stored()).toBe(notification);
      expect(modmail).not.toHaveBeenCalled();
    },
  );

  describe("a delivered removal PM (F-12-2)", () => {
    beforeEach(async () => {
      await rememberAppInstaller(redis as never, "InstallingMod");
    });
    const expectOnlyRemovalPm = () => {
      expect(modmail).not.toHaveBeenCalled();
      expect(sendPrivateMessage).toHaveBeenCalledOnce();
      expect(sendPrivateMessage).toHaveBeenCalledWith(
        expect.objectContaining({ to: "RemovingMod" }),
      );
    };

    it.each(["upgrade", "reinvite"] as const)(
      "is the only notice, also after a later %s",
      async (reason) => {
        await runIncident("removal", start, "RemovingMod");
        expect(await stored()).toBe("removal_pm");
        for (const day of [1, 2])
          expect(
            await runIncident(reason, start + day * 86_400_000),
          ).toMatchObject({ status: "missing" });
        expect(await check(start + 3 * 86_400_000)).toBe("deduplicated");
        expectOnlyRemovalPm();
      },
    );

    it("is the only notice when an older version didn't record it", async () => {
      await runIncident("removal", start, "RemovingMod");
      await redis.hSet(appAccountHealthStateKey, {
        notification: "not_needed",
      });
      await runIncident("upgrade", start + 1);
      await runIncident("upgrade", start + 2);
      expectOnlyRemovalPm();
    });

    it("covers a check that runs before the recovery has ended", async () => {
      await schedule("removal", start, "RemovingMod");
      await redis.hSet(appAccountRecoveryStateKey, { notification: "sent" });
      expect(await check()).toBe("removal_pm");
      expect(modmail).not.toHaveBeenCalled();
      expect(sendPrivateMessage).not.toHaveBeenCalled();
    });

    it("isn't overwritten by a general notice that was failing meanwhile", async () => {
      await schedule("removal", start, "RemovingMod");
      const sending = new Gate();
      modmail.mockImplementation(async () => {
        sending.arrive();
        await sending.released;
        throw new Error("down");
      });
      sendPrivateMessage.mockRejectedValue(new Error("down"));
      const general = check();
      await sending.reached;
      await redis.hSet(appAccountRecoveryStateKey, { notification: "sent" });
      await check(start + 1, false);
      sending.release();
      await general;
      expect(await stored()).toBe("removal_pm");
    });

    describe("when the account is a moderator again without Manage Posts", () => {
      const returnWith = (granted: string[]) => {
        isModerator = true;
        permissions = granted;
      };

      it.each([[["wiki"]], [[]]])(
        "sends one general notice after a reinvite with %j",
        async (granted) => {
          await runIncident("removal", start, "RemovingMod");
          returnWith(granted);
          expect(await runIncident("reinvite", start + 1)).toMatchObject({
            status: "insufficient_permissions",
          });
          await runIncident("upgrade", start + 2);
          expect(await check(start + 3)).toBe("deduplicated");
          expect(modmail).toHaveBeenCalledOnce();
          expect(await stored()).toBe("modmail");
        },
      );

      it.each([[["wiki"]], [[]]])(
        "sends it when the removal recovery finds %j",
        async (granted) => {
          const token = await schedule("removal", start, "RemovingMod");
          returnWith(granted);
          await recover(token, start);
          expect(modmail).toHaveBeenCalledOnce();
          expect(await check(start + 1)).toBe("deduplicated");
        },
      );

      it("sends it from any other check", async () => {
        await runIncident("removal", start, "RemovingMod");
        returnWith(["wiki"]);
        expect(await check(start + 1)).toBe("modmail");
        expect(await check(start + 2)).toBe("deduplicated");
      });

      it("retries it when it fails", async () => {
        await runIncident("removal", start, "RemovingMod");
        returnWith([]);
        modmail.mockRejectedValueOnce(new Error("down"));
        sendPrivateMessage.mockRejectedValueOnce(new Error("down"));
        await runIncident("reinvite", start + 1);
        expect(await stored()).toBe("failed");
        expect(await check(start + 2)).toBe("modmail");
      });

      it("gives it a full set of tries", async () => {
        await schedule("removal", start, "RemovingMod");
        await redis.hSet(appAccountHealthStateKey, {
          status: "unhealthy",
          notification: "exhausted",
          notificationAttempts: String(appAccountHealthMaxNoticeAttempts),
        });
        await redis.hSet(appAccountRecoveryStateKey, { notification: "sent" });
        expect(await check()).toBe("removal_pm");
        returnWith(["wiki"]);
        expect(await check(start + 1)).toBe("modmail");
      });
    });

    it("doesn't cover a reinstall that leaves the account missing", async () => {
      await runIncident("removal", start, "RemovingMod");
      await runIncident("install", start + 1);
      await runIncident("upgrade", start + 2);
      expect(modmail).toHaveBeenCalledOnce();
      expect(await stored()).toBe("modmail");
    });

    it("isn't credited to a newer removal", async () => {
      const token = await schedule("removal", start, "RemovingMod");
      let newer = "";
      sendPrivateMessage.mockImplementationOnce(async () => {
        newer = await schedule("removal", start + 1);
      });
      await recover(token, start);
      await recover(newer, start + 1);
      expect(sendPrivateMessage).toHaveBeenCalledOnce();
      expect(modmail).toHaveBeenCalledOnce();
    });

    it("stops counting once the account was healthy again", async () => {
      await runIncident("removal", start, "RemovingMod");
      permissions = ["posts"];
      await check(start + 1);
      permissions = [];
      expect(await check(start + 2)).toBe("modmail");
    });

    it("stops counting when the account came back before the recovery ended", async () => {
      await schedule("removal", start, "RemovingMod");
      await redis.hSet(appAccountRecoveryStateKey, {
        notification: "sent",
        recoveredAt: String(start + 1),
      });
      expect(await check(start + 2)).toBe("modmail");
    });

    it("doesn't cover a later removal whose own PM fails", async () => {
      await runIncident("removal", start, "RemovingMod");
      sendPrivateMessage.mockRejectedValueOnce(new Error("down"));
      await runIncident("removal", start + 1, "OtherMod");
      expect(modmail).toHaveBeenCalledOnce();
      expect(await stored()).toBe("modmail");
    });
  });

  it("falls back to the general notice when the removal PM fails", async () => {
    sendPrivateMessage.mockRejectedValueOnce(new Error("down"));
    await runIncident("removal", start, "RemovingMod");
    expect(modmail).toHaveBeenCalledOnce();
    await runIncident("upgrade", start + 1);
    expect(modmail).toHaveBeenCalledOnce();
  });

  it("sends the general notice when the removing moderator is hidden", async () => {
    await runIncident("removal", start);
    expect(sendPrivateMessage).not.toHaveBeenCalled();
    expect(modmail).toHaveBeenCalledOnce();
  });

  it("remembers the PM when the recovery gives up after interrupted runs", async () => {
    const token = await schedule("removal", start, "RemovingMod");
    await redis.set(`app_account_recovery_v1_notification:${token}`, "claimed");
    await redis.hSet(appAccountRecoveryStateKey, {
      status: "processing",
      attempts: "50",
    });
    expect(await recover(token, start)).toMatchObject({ status: "exhausted" });
    expect(await stored()).toBe("removal_pm");
    expect(await check(start + 1)).toBe("deduplicated");
    expect(modmail).not.toHaveBeenCalled();
  });

  it("treats a PM whose run was cut off as delivered", async () => {
    const token = await schedule("removal", start, "RemovingMod");
    await redis.set(`app_account_recovery_v1_notification:${token}`, "claimed");
    await recover(token, start);
    expect(await stored()).toBe("removal_pm");
    expect(await check(start + 1)).toBe("deduplicated");
    await runIncident("upgrade", start + 2);
    expect(modmail).not.toHaveBeenCalled();
    expect(sendPrivateMessage).not.toHaveBeenCalled();
  });
});
