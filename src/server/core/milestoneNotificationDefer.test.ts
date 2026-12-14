import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("@devvit/web/server", () => ({
  reddit: {},
  redis: {},
  scheduler: {},
  context: {},
}));

import type { MilestoneNotificationJob } from "../../shared/types/api";
import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import type { SchedulerClient } from "./milestoneNotificationCampaign";
import type { RedisClient } from "../types";
import {
  deferMilestoneNotificationPage,
  milestoneNotificationPageDeferKeyPrefix,
  milestoneNotificationPageDeferMaxAttempts,
} from "./milestoneNotificationDefer";
import {
  milestoneNotificationDeadline,
  milestoneNotificationPageKey,
  milestoneNotificationRecoveryKey,
  processMilestoneNotificationBatch,
  recoverMilestoneNotificationContinuations,
} from "./milestoneNotifications";

const now = Date.now();
const pageRetentionMs = 14 * 24 * 60 * 60 * 1000;
const job: MilestoneNotificationJob = {
  campaign: "milestone-completed",
  postId: "t3_goal",
  completedTime: now - 60_000,
  cursor: "page2",
  attemptedRecipients: 100,
};
const counterKey = `${milestoneNotificationPageDeferKeyPrefix}:${milestoneNotificationPageKey(job)}`;

describe("milestone page deferral (R-W7-11, #344)", () => {
  let impl: FakeRedisImpl;
  let redis: RedisClient;
  let runJob: ReturnType<typeof vi.fn<SchedulerClient["runJob"]>>;
  const campaign = {
    postId: job.postId,
    completedTime: job.completedTime,
    subredditName: "Example",
    goal: 1000,
  };
  const recover = (at = now + 60_000) =>
    recoverMilestoneNotificationContinuations({
      redisClient: redis,
      schedulerClient: { runJob },
      deliveryEnabled: true,
      now: () => at,
      getCampaign: async () => campaign,
    });
  const defer = (at = now) =>
    deferMilestoneNotificationPage(job, "campaign_read_failed", {
      redis,
      schedulerClient: { runJob },
      now: at,
    });

  beforeEach(() => {
    impl = new FakeRedisImpl();
    redis = impl as unknown as RedisClient;
    runJob = vi.fn<SchedulerClient["runJob"]>().mockResolvedValue("job-id");
  });

  it("counts each run and backs off when it runs twice", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
    const first = await defer();
    const second = await defer();

    expect(first).toMatchObject({ status: "deferred", attempts: 1 });
    expect(second).toMatchObject({ status: "deferred", attempts: 2 });
    expect(
      second.status === "deferred" && first.status === "deferred"
        ? second.nextRunAt > first.nextRunAt
        : false,
    ).toBe(true);
    expect(runJob).toHaveBeenCalledTimes(2);
    expect(runJob).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "milestone-notification-job",
        data: job,
      }),
    );
    expect(await impl.get(counterKey)).toBe("2");
    const expiresAt = job.completedTime + pageRetentionMs;
    clock.mockReturnValue(expiresAt - 1);
    expect(await impl.get(counterKey)).toBe("2");
    clock.mockReturnValue(expiresAt);
    expect(await impl.get(counterKey)).toBeUndefined();
  });

  it("leaves no increment when queuing the counter expiry rejects (#344)", async () => {
    const watch = impl.watch.bind(impl);
    const counter = await watch();
    vi.spyOn(counter, "expire").mockRejectedValueOnce(
      new Error("expire unavailable"),
    );
    vi.spyOn(impl, "watch")
      .mockImplementationOnce(watch)
      .mockResolvedValueOnce(counter);

    await expect(defer()).resolves.toEqual({ status: "failed" });
    expect(runJob).not.toHaveBeenCalled();
    expect(await impl.get(counterKey)).toBeUndefined();
    await expect(recover()).resolves.toMatchObject({ due: 1, scheduled: 1 });
    expect(await impl.get(counterKey)).toBe("1");
  });

  it("gives two concurrent runs distinct attempt numbers", async () => {
    const results = await Promise.all([defer(), defer()]);

    expect(results.map((r) => "attempts" in r && r.attempts).sort()).toEqual([
      1, 2,
    ]);
    expect(runJob).toHaveBeenCalledTimes(2);
    await expect(recover()).resolves.toMatchObject({ due: 0 });
  });

  it("reports a failure partway and continues the count on the retry", async () => {
    runJob.mockRejectedValueOnce(new Error("scheduler unavailable"));
    const error = vi.spyOn(console, "error");

    await expect(defer()).resolves.toEqual({ status: "failed" });
    expect(
      error.mock.calls.some(([line]) =>
        String(line).includes(
          '"event":"milestone_notification_page_defer_failed"',
        ),
      ),
    ).toBe(true);

    await expect(defer()).resolves.toMatchObject({
      status: "deferred",
      attempts: 2,
    });
    expect(runJob).toHaveBeenCalledTimes(2);
  });

  it("recovers the same page after the scheduler rejects deferral", async () => {
    runJob.mockRejectedValueOnce(new Error("scheduler unavailable"));

    await expect(defer()).resolves.toEqual({ status: "failed" });
    const summary = await recover();

    expect(summary).toMatchObject({ due: 1, scheduled: 1 });
    await expect(impl.get(counterKey)).resolves.toBe("1");
    expect(runJob).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "milestone-notification-job",
        data: job,
      }),
    );
  });

  it("still schedules directly when saving the recovery record fails", async () => {
    const intent = await impl.watch();
    vi.spyOn(intent, "exec").mockRejectedValue(
      new Error("recovery write unavailable"),
    );
    vi.spyOn(impl, "watch").mockResolvedValueOnce(intent);

    await expect(defer()).resolves.toMatchObject({
      status: "deferred",
      attempts: 1,
    });
    expect(runJob).toHaveBeenCalledOnce();
  });

  it("backs off and exhausts recovery when the attempt counter stays unavailable", async () => {
    const watch = impl.watch.bind(impl);
    vi.spyOn(impl, "watch").mockImplementation(async (...keys) => {
      const transaction = await watch(...keys);
      vi.spyOn(transaction, "incrBy").mockRejectedValue(
        new Error("counter unavailable"),
      );
      return transaction;
    });
    await expect(defer()).resolves.toEqual({ status: "failed" });

    for (
      let attempt = 1;
      attempt <= milestoneNotificationPageDeferMaxAttempts;
      attempt++
    ) {
      await expect(recover(now + attempt * 1_100_000)).resolves.toMatchObject({
        due: 1,
        scheduled: 0,
        failed: 1,
      });
    }
    expect(runJob).not.toHaveBeenCalled();
    await expect(recover(now + 14_000_000)).resolves.toMatchObject({ due: 0 });
  });

  it("preserves the page if the counter transaction fails", async () => {
    const watch = impl.watch.bind(impl);
    const counter = await watch();
    vi.spyOn(counter, "exec").mockRejectedValue(
      new Error("counter unavailable"),
    );
    vi.spyOn(impl, "watch")
      .mockImplementationOnce(watch)
      .mockResolvedValueOnce(counter);

    await expect(defer()).resolves.toEqual({ status: "failed" });
    expect(runJob).not.toHaveBeenCalled();
    await expect(impl.get(counterKey)).resolves.toBeUndefined();

    await expect(recover()).resolves.toMatchObject({ due: 1, scheduled: 1 });
    await expect(impl.get(counterKey)).resolves.toBe("1");
    await expect(recover()).resolves.toMatchObject({ due: 0 });
  });

  it("keeps the newer intent when an earlier enqueue succeeds", async () => {
    const enqueue = new Gate();
    runJob
      .mockImplementationOnce(async () => {
        enqueue.arrive();
        await enqueue.released;
        return "first-job";
      })
      .mockRejectedValueOnce(new Error("scheduler unavailable"));

    const first = defer();
    await enqueue.reached;
    try {
      await expect(defer()).resolves.toEqual({ status: "failed" });
    } finally {
      enqueue.release();
    }
    await expect(first).resolves.toMatchObject({
      status: "deferred",
      attempts: 1,
    });

    await expect(recover(now + 2_000)).resolves.toMatchObject({ due: 0 });
    await expect(recover()).resolves.toMatchObject({ due: 1, scheduled: 1 });
  });

  it("sends once when an accepted enqueue loses its response and recovery enqueues it again", async () => {
    const deliveries: MilestoneNotificationJob[] = [];
    runJob.mockImplementation(async ({ data }) => {
      deliveries.push(data as MilestoneNotificationJob);
      if (deliveries.length === 1) throw new Error("enqueue response lost");
      return "job-id";
    });
    await expect(defer()).resolves.toEqual({ status: "failed" });
    await expect(recover()).resolves.toMatchObject({ due: 1, scheduled: 1 });
    expect(deliveries).toEqual([job, job]);

    const enqueue = vi
      .fn()
      .mockResolvedValue({ successCount: 1, failureCount: 0 });
    const options = {
      deliveryEnabled: true,
      stateClient: redis,
      dailyBudgetClient: redis,
      notificationClient: {
        listOptedInUsers: vi.fn().mockResolvedValue({ userIds: ["t2_one"] }),
        enqueue,
      },
      now: () => now + 60_000,
    };
    const results = await Promise.all(
      deliveries.map((delivery) =>
        processMilestoneNotificationBatch(delivery, campaign, options),
      ),
    );

    expect(results.map(({ status }) => status).sort()).toEqual([
      "duplicate",
      "processed",
    ]);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("backs off recovery failures and stops at the recovery attempt cap", async () => {
    runJob.mockRejectedValue(new Error("scheduler unavailable"));
    await expect(defer()).resolves.toEqual({ status: "failed" });

    for (
      let attempt = 1;
      attempt <= milestoneNotificationPageDeferMaxAttempts;
      attempt++
    ) {
      await expect(recover(now + attempt * 1_100_000)).resolves.toMatchObject({
        due: 1,
        failed: 1,
      });
    }
    await expect(recover(now + 14_000_000)).resolves.toMatchObject({ due: 0 });
    expect(runJob).toHaveBeenCalledTimes(
      1 + milestoneNotificationPageDeferMaxAttempts,
    );
  });

  it("clears the pending recovery entry when a page reaches the attempt cap", async () => {
    await impl.set(
      counterKey,
      String(milestoneNotificationPageDeferMaxAttempts - 2),
    );
    runJob.mockRejectedValueOnce(new Error("scheduler unavailable"));
    await expect(defer()).resolves.toEqual({ status: "failed" });
    await expect(defer()).resolves.toMatchObject({ status: "exhausted" });
    await expect(recover()).resolves.toMatchObject({ due: 0 });
    expect(runJob).toHaveBeenCalledOnce();
  });

  it("does not requeue at the campaign deadline", async () => {
    const deadline = milestoneNotificationDeadline(job.completedTime);
    await expect(defer(deadline - 1)).resolves.toMatchObject({
      status: "exhausted",
    });
    await expect(
      impl.zRange(milestoneNotificationRecoveryKey, 0, -1),
    ).resolves.toEqual([]);
    expect(runJob).not.toHaveBeenCalled();
  });

  it("stops at the attempt cap and logs exhaustion", async () => {
    await impl.set(
      counterKey,
      String(milestoneNotificationPageDeferMaxAttempts - 1),
    );

    await expect(defer()).resolves.toEqual({
      status: "exhausted",
      attempts: milestoneNotificationPageDeferMaxAttempts,
    });
    expect(runJob).not.toHaveBeenCalled();
    await expect(recover()).resolves.toMatchObject({ due: 0 });
  });
});
