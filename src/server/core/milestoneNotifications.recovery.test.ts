import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MilestoneNotificationJob } from "../../shared/types/api";
import type { SubGoalData } from "../data/subGoalData";
import type { RedditClient, RedisClient } from "../types";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  milestoneNotificationJobName,
  milestoneNotificationPageKey,
  milestoneNotificationRecoveryKey,
  type MilestoneNotificationCampaignData,
  type MilestoneNotificationPageState,
} from "./milestoneNotifications";
import { dispatchMilestoneNotificationRecovery } from "../jobs/milestoneNotificationRecovery";
import { deferMilestoneNotificationPage } from "./milestoneNotificationDefer";
import type { SchedulerClient } from "./milestoneNotificationCampaign";

const { getSubGoalData, observeCampaign } = vi.hoisted(() => ({
  getSubGoalData:
    vi.fn<
      () => Promise<
        Pick<
          SubGoalData,
          "completedTime" | "goal" | "subredditDisplayName" | "language"
        >
      >
    >(),
  observeCampaign:
    vi.fn<(campaign: MilestoneNotificationCampaignData | undefined) => void>(),
}));
vi.mock("../data/subGoalData", () => ({
  getSubGoalData,
  subscriberGoalsKey: "subscriber_goals",
  postGoalSuffix: "_goal",
  postCompletedTimeSuffix: "_completed_time",
}));
vi.mock("./milestoneNotifications", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./milestoneNotifications")>();
  return {
    ...actual,
    MILESTONE_NOTIFICATION_DELIVERY_ENABLED: true,
    // Exercise real recovery in this suite while production delivery is off.
    recoverMilestoneNotificationContinuations: (
      options: Parameters<
        typeof actual.recoverMilestoneNotificationContinuations
      >[0],
    ) =>
      actual.recoverMilestoneNotificationContinuations({
        ...options,
        deliveryEnabled: true,
        getCampaign: async (job) => {
          const campaign = await options.getCampaign(job);
          observeCampaign(campaign);
          return campaign;
        },
      }),
  };
});

describe("milestone notification campaign recovery", () => {
  beforeEach(() => vi.resetAllMocks());

  it.each([
    {
      label: "matching goal",
      goal: 200,
      completedTimeOffset: 0,
      displayName: "ExampleSub",
      scheduled: true,
    },
    {
      label: "missing display name",
      goal: 200,
      completedTimeOffset: 0,
      displayName: null,
      scheduled: true,
    },
    {
      label: "stale completion",
      goal: 200,
      completedTimeOffset: 1,
      displayName: "ExampleSub",
      scheduled: false,
    },
    {
      label: "zero goal",
      goal: 0,
      completedTimeOffset: 0,
      displayName: "ExampleSub",
      scheduled: false,
    },
  ])(
    "checks the $label before scheduling the saved child",
    async ({ goal, completedTimeOffset, displayName, scheduled }) => {
      const now = Date.now();
      const impl = new FakeRedisImpl();
      const redis = impl as unknown as RedisClient;
      const job: MilestoneNotificationJob = {
        campaign: "milestone-completed",
        postId: "t3_goal",
        completedTime: now - 10_000,
        cursor: "",
        attemptedRecipients: 0,
      };
      const child = { ...job, cursor: "saved-cursor", attemptedRecipients: 1 };
      const key = milestoneNotificationPageKey(job);
      const state: MilestoneNotificationPageState = {
        version: 2,
        job,
        phase: "confirmed",
        child,
        continuation: "pending",
        recoveryAttempts: 0,
        nextRecoveryAt: now,
        updatedAt: now,
      };
      await impl.set(key, JSON.stringify(state));
      await impl.zAdd(milestoneNotificationRecoveryKey, {
        member: key,
        score: now,
      });
      getSubGoalData.mockResolvedValue({
        goal,
        completedTime: job.completedTime + completedTimeOffset,
        subredditDisplayName: displayName,
        language: "en",
      });
      const getCurrentSubreddit = vi.fn(async () => ({ name: "CanonicalSub" }));
      const reddit = { getCurrentSubreddit } as unknown as RedditClient;
      const runJob = vi
        .fn<() => Promise<string>>()
        .mockResolvedValue("scheduled-job");

      await dispatchMilestoneNotificationRecovery(
        reddit,
        redis,
        { runJob },
        now + 20_000,
      );

      expect(getSubGoalData).toHaveBeenCalledExactlyOnceWith(redis, job.postId);
      expect(getCurrentSubreddit).toHaveBeenCalledTimes(scheduled ? 1 : 0);
      if (scheduled) {
        expect(observeCampaign).toHaveBeenCalledExactlyOnceWith({
          postId: job.postId,
          completedTime: job.completedTime,
          goal,
          language: "en",
          subredditName: displayName ?? "CanonicalSub",
        });
        expect(runJob).toHaveBeenCalledExactlyOnceWith({
          name: milestoneNotificationJobName,
          data: child,
          runAt: expect.any(Date),
        });
        expect(await impl.get(key)).toContain('"continuation":"scheduled"');
      } else {
        expect(observeCampaign).toHaveBeenCalledExactlyOnceWith(undefined);
        expect(runJob).not.toHaveBeenCalled();
        expect(await impl.get(key)).toContain('"continuation":"terminal"');
      }
      expect(
        await impl.zScore(milestoneNotificationRecoveryKey, key),
      ).toBeUndefined();
    },
  );

  it("dispatches a deferred page via the posts updater after direct scheduling fails", async () => {
    const now = Date.now();
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const job: MilestoneNotificationJob = {
      campaign: "milestone-completed",
      postId: "t3_goal",
      completedTime: now - 10_000,
      cursor: "next",
      attemptedRecipients: 100,
    };
    const runJob = vi
      .fn<SchedulerClient["runJob"]>()
      .mockRejectedValueOnce(new Error("scheduler unavailable"))
      .mockResolvedValue("scheduled-job");
    await expect(
      deferMilestoneNotificationPage(job, "campaign_read_failed", {
        redis,
        schedulerClient: { runJob },
        now: now - 5000,
      }),
    ).resolves.toEqual({ status: "failed" });
    getSubGoalData.mockResolvedValue({
      goal: 200,
      completedTime: job.completedTime,
      subredditDisplayName: "ExampleSub",
      language: "en",
    });
    const reddit = {
      getCurrentSubreddit: vi.fn(async () => ({ name: "ExampleSub" })),
    } as unknown as RedditClient;

    await dispatchMilestoneNotificationRecovery(
      reddit,
      redis,
      { runJob },
      now + 20_000,
    );
    await dispatchMilestoneNotificationRecovery(
      reddit,
      redis,
      { runJob },
      now + 20_000,
    );

    expect(runJob).toHaveBeenCalledTimes(2);
    expect(runJob).toHaveBeenLastCalledWith({
      name: milestoneNotificationJobName,
      data: job,
      runAt: expect.any(Date),
    });
  });

  it("keeps the campaign pending when the stored goal is present but unreadable", async () => {
    const now = Date.now();
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const job: MilestoneNotificationJob = {
      campaign: "milestone-completed",
      postId: "t3_goal",
      completedTime: now - 10_000,
      cursor: "",
      attemptedRecipients: 0,
    };
    const child = { ...job, cursor: "saved-cursor", attemptedRecipients: 1 };
    const key = milestoneNotificationPageKey(job);
    await impl.set(
      key,
      JSON.stringify({
        version: 2,
        job,
        phase: "confirmed",
        child,
        continuation: "pending",
        recoveryAttempts: 0,
        nextRecoveryAt: now,
        updatedAt: now,
      } satisfies MilestoneNotificationPageState),
    );
    await impl.zAdd(milestoneNotificationRecoveryKey, {
      member: key,
      score: now,
    });
    await impl.hSet("subscriber_goals", { t3_goal_goal: "garbled" });
    getSubGoalData.mockResolvedValue({
      goal: 0,
      completedTime: 0,
      subredditDisplayName: null,
      language: "en",
    });
    const runJob = vi.fn<() => Promise<string>>();
    const warn = vi.spyOn(console, "warn");
    const fail = vi.fn();

    await dispatchMilestoneNotificationRecovery(
      { getCurrentSubreddit: vi.fn() } as unknown as RedditClient,
      redis,
      { runJob },
      now + 20_000,
      fail,
    );

    expect(runJob).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledExactlyOnceWith(
      "milestone_notification_recovery",
    );
    const saved = JSON.parse(
      (await impl.get(key))!,
    ) as MilestoneNotificationPageState;
    expect(saved.continuation).toBe("pending");
    expect(saved.recoveryAttempts).toBe(1);
    expect(
      await impl.zScore(milestoneNotificationRecoveryKey, key),
    ).toBeGreaterThan(now);
    expect(
      warn.mock.calls.some(
        ([line]) =>
          String(line).includes(
            '"event":"milestone_notification_recovery_deferred"',
          ) && String(line).includes('"attempts":1'),
      ),
    ).toBe(true);
  });

  it("logs instead of staying silent when another run changed the page first (#344)", async () => {
    const now = Date.now();
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const job: MilestoneNotificationJob = {
      campaign: "milestone-completed",
      postId: "t3_goal",
      completedTime: now - 10_000,
      cursor: "",
      attemptedRecipients: 0,
    };
    const key = milestoneNotificationPageKey(job);
    const state: MilestoneNotificationPageState = {
      version: 2,
      job,
      phase: "confirmed",
      child: { ...job, cursor: "next", attemptedRecipients: 1 },
      continuation: "pending",
      recoveryAttempts: 0,
      nextRecoveryAt: now,
      updatedAt: now,
    };
    await impl.set(key, JSON.stringify(state));
    await impl.zAdd(milestoneNotificationRecoveryKey, {
      member: key,
      score: now,
    });
    getSubGoalData.mockImplementation(async () => {
      // Another run writes the page while this one reads the goal.
      await impl.set(key, JSON.stringify({ ...state, updatedAt: now + 1 }));
      return {
        goal: 200,
        completedTime: job.completedTime + 1,
        subredditDisplayName: null,
        language: "en",
      };
    });
    const info = vi.spyOn(console, "info");

    await dispatchMilestoneNotificationRecovery(
      { getCurrentSubreddit: vi.fn() } as unknown as RedditClient,
      redis,
      { runJob: vi.fn() },
      now + 20_000,
    );

    expect(await impl.get(key)).toContain('"continuation":"pending"');
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"milestone_notification_recovery_skipped"',
      ),
    );
  });
});
