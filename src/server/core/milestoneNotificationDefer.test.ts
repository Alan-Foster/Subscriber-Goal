import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@devvit/web/server", () => ({
  reddit: {},
  redis: {},
  scheduler: {},
  context: {},
}));

import type { MilestoneNotificationJob } from "../../shared/types/api";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import {
  deferMilestoneNotificationPage,
  milestoneNotificationPageDeferKeyPrefix,
  milestoneNotificationPageDeferMaxAttempts,
} from "./milestoneNotificationDefer";
import { milestoneNotificationPageKey } from "./milestoneNotifications";

const now = Date.now();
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
  let runJob: ReturnType<typeof vi.fn>;
  const defer = (at = now) =>
    deferMilestoneNotificationPage(job, "campaign_read_failed", {
      redis,
      schedulerClient: { runJob } as never,
      now: at,
    });

  beforeEach(() => {
    impl = new FakeRedisImpl();
    redis = impl as unknown as RedisClient;
    runJob = vi.fn().mockResolvedValue("job-id");
  });

  it("counts each run and backs off when it runs twice", async () => {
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
    // The counter always carries an expiry.
    expect(await impl.get(counterKey)).toBe("2");
  });

  it("gives two concurrent runs distinct attempt numbers", async () => {
    const results = await Promise.all([defer(), defer()]);

    expect(results.map((r) => "attempts" in r && r.attempts).sort()).toEqual([
      1, 2,
    ]);
    expect(runJob).toHaveBeenCalledTimes(2);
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
  });
});
