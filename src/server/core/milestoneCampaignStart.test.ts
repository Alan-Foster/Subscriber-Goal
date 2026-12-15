import type { Request, Response, Router } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalRoutes } from "../../shared/routes";
import {
  activeFaultWorld,
  createFaultWorld,
  FakeRedisImpl,
  type FaultWorld,
} from "../testing/faultHarness";

const platform = vi.hoisted(() => ({
  runJob: vi.fn(),
  listOptedInUsers: vi.fn(),
  enqueue: vi.fn(),
  deliveryEnabled: true,
}));

vi.mock("@devvit/web/server", async () => {
  const { devvitServerMock } = await import("../testing/faultHarness");
  const sdk = devvitServerMock();
  return {
    get reddit() {
      return sdk.reddit;
    },
    get redis() {
      return Object.assign(sdk.redis, { global: globalBudget });
    },
    cache: sdk.cache,
    context: sdk.context,
    scheduler: { ...sdk.scheduler, runJob: platform.runJob },
  };
});
vi.mock("@devvit/notifications", () => ({
  notifications: {
    listOptedInUsers: platform.listOptedInUsers,
    enqueue: platform.enqueue,
  },
}));
// Production delivery is off; these tests run the code that turns on with it.
vi.mock("./milestoneNotificationCampaign", async (original) => ({
  ...(await original<typeof import("./milestoneNotificationCampaign")>()),
  get MILESTONE_NOTIFICATION_DELIVERY_ENABLED() {
    return platform.deliveryEnabled;
  },
}));

import {
  checkCompletionStatus,
  getSubGoalData,
  setSubGoalData,
} from "../data/subGoalData";
import { autoCreateNextGoalQueueKey } from "../data/autoCreateNextGoalSchedule";
import { subscriberGoalPostRegistryKey } from "../data/subscriberGoalPostRegistry";
import { queueUpdate } from "../data/updaterData";
import { registerInternalSystemRoutes } from "../routes/internalSystem";
import { onPostsUpdaterJob } from "../triggers/scheduler";

type Handler = (req: Request, res: Response) => unknown;
type Line = Record<string, unknown> & { level: string; event?: string };

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.UTC(2026, 10, 1, 12);
const dueKey = "milestone_notification_continuations_v2";
const startKey = (completedTime: number) =>
  `milestone_notification_deferred_page_v1:milestone_notification_page_v2:t3_goal:${completedTime}:`;
const pageOne = (completedTime: number) => ({
  campaign: "milestone-completed",
  postId: "t3_goal",
  completedTime,
  cursor: "",
  attemptedRecipients: 0,
});
const unavailable = new Error("rate limited");

let world: FaultWorld;
let globalBudget: FakeRedisImpl;
let lines: Line[];

const at = (ms: number) => vi.setSystemTime(ms);
const line = (event: string) => lines.filter((l) => l.event === event);
const campaignJobs = () =>
  platform.runJob.mock.calls
    .map(([request]) => request)
    .filter((request) => request.name === "milestone-notification-job");
const dueStarts = () => world.redisImpl.zRange(dueKey, 0, -1);
const complete = (postId = "t3_goal") =>
  checkCompletionStatus(world.reddit as never, world.redis as never, postId);
// The posts updater completes a goal only through a queued, existing post.
const queueGoalPost = async () => {
  world.redditImpl.addPost({ id: "t3_goal" });
  await queueUpdate(world.redisImpl as never, "t3_goal", new Date(Date.now()));
};
const failCampaignJobs = (times = Number.POSITIVE_INFINITY) => {
  let left = times;
  platform.runJob.mockImplementation(async ({ name }: { name: string }) => {
    if (name === "milestone-notification-job" && left-- > 0) throw unavailable;
    return "job-id";
  });
};
const addGoal = (postId: string) =>
  setSubGoalData(world.redisImpl as never, postId, {
    goal: 10,
    recentSubscriber: "",
    completedTime: 0,
    subredditDisplayName: "ExampleSub",
    colorTheme: "red",
    postHeight: "regular",
    autoCreateNextGoal: true,
    language: "en",
  });

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  at(start);
  platform.deliveryEnabled = true;
  world = createFaultWorld({ numberOfSubscribers: 10 });
  globalBudget = new FakeRedisImpl();
  activeFaultWorld.current = world;
  platform.runJob.mockResolvedValue("job-id");
  platform.listOptedInUsers.mockResolvedValue({ userIds: ["t2_alice"] });
  platform.enqueue.mockResolvedValue({
    successCount: 1,
    failureCount: 0,
    errors: [],
  });
  lines = [];
  for (const level of ["info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(" ");
      const json = text.indexOf("{");
      if (json < 0) return;
      try {
        lines.push({ ...JSON.parse(text.slice(json)), level } as Line);
      } catch {
        // Not a structured line.
      }
    });
  await addGoal("t3_goal");
  await world.redisImpl.zAdd(subscriberGoalPostRegistryKey, {
    member: "t3_goal",
    score: start,
  });
});
afterEach(() => {
  delete activeFaultWorld.current;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function deliver(data: unknown) {
  let handler: Handler | undefined;
  registerInternalSystemRoutes({
    post: (path: string, callback: Handler) => {
      if (path === internalRoutes.scheduler.milestoneNotificationJob)
        handler = callback;
    },
  } as unknown as Router);
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  if (!handler) throw new Error("Milestone route missing");
  await handler(
    { body: { data } } as Request,
    { json, status } as unknown as Response,
  );
  return { json, status };
}

describe("milestone campaign start (R-W7-08, R-W7-10, #452)", () => {
  it("schedules page one exactly once and says so", async () => {
    expect(await complete()).toBe(start);
    expect(campaignJobs()).toEqual([
      {
        name: "milestone-notification-job",
        data: pageOne(start),
        runAt: new Date(start),
      },
    ]);
    expect(line("milestone_notification_scheduled")).toEqual([
      expect.objectContaining({
        level: "info",
        postId: "t3_goal",
        completedTime: start,
      }),
    ]);
    expect(await dueStarts()).toEqual([]);
    for (const minutes of [1, 2, 60]) {
      at(start + minutes * minute);
      await onPostsUpdaterJob();
    }
    expect(campaignJobs()).toHaveLength(1);
  });

  it("starts the campaign of a goal the posts updater completes", async () => {
    await queueGoalPost();
    await onPostsUpdaterJob();
    const { completedTime } = await getSubGoalData(
      world.redisImpl as never,
      "t3_goal",
    );
    expect(completedTime).toBe(start);
    expect(campaignJobs().map(({ data }) => data)).toEqual([pageOne(start)]);
  });

  it("lets the updater schedule a start whose first call was refused, and sends once", async () => {
    failCampaignJobs(1);
    expect(await complete()).toBe(start);
    expect(line("milestone_notification_schedule_failed")).toHaveLength(1);
    expect(line("milestone_notification_scheduled")).toEqual([]);
    expect(await dueStarts()).toEqual([
      { member: startKey(start), score: start + minute },
    ]);

    // Not before a request that is still saving the completion has ended.
    at(start + minute - 1);
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(1);

    at(start + minute);
    await onPostsUpdaterJob();
    expect(campaignJobs().map(({ data }) => data)).toEqual([
      pageOne(start),
      pageOne(start),
    ]);
    expect(await dueStarts()).toEqual([]);
    const sent = await deliver(campaignJobs()[1].data);
    expect(sent.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "processed" }),
    );
    at(start + 60 * minute);
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(2);
    expect(platform.enqueue).toHaveBeenCalledOnce();
  });

  it("sends once when the first call was accepted but its answer was lost", async () => {
    failCampaignJobs(1);
    await complete();
    await deliver(campaignJobs()[0].data);
    at(start + minute);
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(2);
    const repeated = await deliver(campaignJobs()[1].data);
    expect(repeated.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "duplicate" }),
    );
    expect(platform.enqueue).toHaveBeenCalledOnce();
  });

  it("ends a start whose completion was never saved, and the next completion starts its own", async () => {
    world.plan.add({
      target: "redis",
      method: "hSet",
      match: ([key]) => key === "subscriber_goals",
      error: unavailable,
    });
    await expect(complete()).rejects.toThrow("rate limited");
    expect(campaignJobs()).toEqual([]);
    expect(await dueStarts()).toHaveLength(1);

    const later = start + minute;
    at(later);
    await queueGoalPost();
    await onPostsUpdaterJob();
    at(later + minute);
    await onPostsUpdaterJob();
    expect(campaignJobs().map(({ data }) => data)).toEqual([pageOne(later)]);
    expect(await dueStarts()).toEqual([]);
  });

  it("completes and still calls the scheduler when the start can't be stored", async () => {
    world.plan.add({
      target: "redis",
      method: "watch",
      match: (keys) => keys.length === 0,
      error: unavailable,
    });
    expect(await complete()).toBe(start);
    expect(line("milestone_notification_start_not_saved")).toEqual([
      expect.objectContaining({ level: "warn", postId: "t3_goal" }),
    ]);
    expect(await dueStarts()).toEqual([]);
    expect(campaignJobs()).toHaveLength(1);
    expect(line("milestone_notification_scheduled")).toHaveLength(1);
  });

  it("clears a start that was stored although its answer was lost", async () => {
    const watch = world.redisImpl.watch.bind(world.redisImpl);
    vi.spyOn(world.redisImpl, "watch").mockImplementationOnce(
      async (...keys) => {
        const tx = await watch(...keys);
        const exec = tx.exec.bind(tx);
        tx.exec = async () => {
          await exec();
          throw unavailable;
        };
        return tx;
      },
    );
    expect(await complete()).toBe(start);
    expect(line("milestone_notification_start_not_saved")).toHaveLength(1);
    expect(await world.redisImpl.get(startKey(start))).toBeDefined();
    expect(await dueStarts()).toEqual([]);
    at(start + minute);
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(1);
  });

  it("says when a start couldn't be cleared, and still sends once", async () => {
    world.plan.add({
      target: "redis",
      method: "watch",
      match: ([key]) => key === startKey(start),
      error: unavailable,
    });
    expect(await complete()).toBe(start);
    expect(line("milestone_notification_start_not_cleared")).toHaveLength(1);
    expect(line("milestone_notification_schedule_failed")).toEqual([]);
    at(start + minute);
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(2);
    for (const { data } of campaignJobs()) await deliver(data);
    expect(platform.enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the start when the goal can't be read, and schedules it later", async () => {
    failCampaignJobs(1);
    await complete();
    at(start + minute);
    world.plan.add({
      target: "redis",
      method: "hMGet",
      match: ([key]) => key === "subscriber_goals",
      times: 99,
      error: unavailable,
    });
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(1);
    expect(await dueStarts()).toHaveLength(1);
    world.plan.clear();
    at(start + 5 * minute);
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(2);
  });

  it("backs off, then stops with one error while the scheduler keeps refusing", async () => {
    failCampaignJobs();
    await complete();
    const attemptsAt: number[] = [];
    for (let minutes = 1; minutes <= 240; minutes += 1) {
      const before = campaignJobs().length;
      at(start + minutes * minute);
      await onPostsUpdaterJob();
      if (campaignJobs().length > before) attemptsAt.push(minutes);
    }
    expect(attemptsAt.length).toBeGreaterThan(5);
    expect(attemptsAt.length).toBeLessThanOrEqual(12);
    expect(attemptsAt.at(-1)! - attemptsAt.at(-2)!).toBeGreaterThan(5);
    expect(
      line("milestone_notification_page_defer_exhausted").map((l) => [
        l.level,
        l.postId,
      ]),
    ).toEqual([["error", "t3_goal"]]);
    expect(await dueStarts()).toEqual([]);
  });

  it("leaves the first page its full deferral allowance after a hard start", async () => {
    // The direct call and ten recovery calls fail; the eleventh is accepted.
    failCampaignJobs(11);
    await complete();
    let now = start;
    while (campaignJobs().length < 12) {
      now += 20 * minute;
      at(now);
      await onPostsUpdaterJob();
    }
    expect(await dueStarts()).toEqual([]);

    const failGoalReads = (times: number) =>
      world.plan.add({
        target: "redis",
        method: "hMGet",
        match: ([key]) => key === "subscriber_goals",
        times,
        error: unavailable,
      });
    const runLatest = async () => {
      const job = campaignJobs().at(-1);
      at(job.runAt.getTime());
      return deliver(job.data);
    };
    failGoalReads(1);
    await runLatest();
    expect(line("milestone_notification_page_deferred")).toEqual([
      expect.objectContaining({ attempts: 1 }),
    ]);
    expect(platform.enqueue).not.toHaveBeenCalled();

    const sent = await runLatest();
    expect(sent.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "processed" }),
    );
    expect(platform.enqueue).toHaveBeenCalledOnce();
  });

  it("still stops a page whose goal stays unreadable, without sending", async () => {
    failCampaignJobs(1);
    await complete();
    at(start + minute);
    await onPostsUpdaterJob();
    world.plan.add({
      target: "redis",
      method: "hMGet",
      match: ([key]) => key === "subscriber_goals",
      times: 99,
      error: unavailable,
    });
    const scheduled = campaignJobs().length;
    for (let run = 0; run < 12; run += 1) {
      const job = campaignJobs().at(-1);
      at(job.runAt.getTime());
      await deliver(job.data);
    }
    expect(campaignJobs()).toHaveLength(scheduled + 11);
    expect(line("milestone_notification_page_defer_exhausted")).toEqual([
      expect.objectContaining({ level: "error", attempts: 12 }),
    ]);
    expect(await dueStarts()).toEqual([]);
    expect(platform.enqueue).not.toHaveBeenCalled();
  });

  it("sends from a start recovered at the last usable moment", async () => {
    failCampaignJobs(1);
    await complete();
    at(start + 7 * day - 1_501);
    await onPostsUpdaterJob();
    const job = campaignJobs()[1];
    expect(job.runAt.getTime()).toBe(start + 7 * day - 1);
    at(job.runAt.getTime());
    await deliver(job.data);
    expect(platform.enqueue).toHaveBeenCalledOnce();
  });

  it.each([-1_500, -1, 0])(
    "ends a start whose job would run at or after the deadline (%i ms)",
    async (offset) => {
      failCampaignJobs(1);
      await complete();
      at(start + 7 * day + offset);
      await onPostsUpdaterJob();
      expect(campaignJobs()).toHaveLength(1);
      expect(await dueStarts()).toEqual([]);
      expect(line("milestone_notification_page_defer_exhausted")).toEqual([
        expect.objectContaining({
          level: "error",
          reason: "campaign_deadline",
        }),
      ]);
    },
  );

  // Every write to the start loses its WATCH race; `last` runs in the fifth.
  const conflictOnStart = (last: () => Promise<unknown> = async () => {}) => {
    const watch = world.redisImpl.watch.bind(world.redisImpl);
    let conflicts = 0;
    vi.spyOn(world.redisImpl, "watch").mockImplementation(async (...keys) => {
      const tx = await watch(...keys);
      if (keys[0] === startKey(start) && conflicts < 5)
        tx.exec = async () => {
          conflicts += 1;
          if (conflicts === 5) await last();
          return [];
        };
      return tx;
    });
  };

  it("says when a start couldn't be cleared after five conflicts", async () => {
    conflictOnStart();
    expect(await complete()).toBe(start);
    expect(line("milestone_notification_start_not_cleared")).toHaveLength(1);
    expect(await dueStarts()).toEqual([
      { member: startKey(start), score: start + minute },
    ]);
  });

  it.each([
    ["settled", { continuation: "scheduled" }],
    ["replaced", { owner: "another-run" }],
  ])(
    "stays quiet when another run %s the start during the last conflict",
    async (_label, change) => {
      conflictOnStart(async () => {
        const stored = JSON.parse(
          (await world.redisImpl.get(startKey(start)))!,
        ) as object;
        await world.redisImpl.set(
          startKey(start),
          JSON.stringify({ ...stored, ...change }),
        );
      });
      expect(await complete()).toBe(start);
      expect(line("milestone_notification_start_not_cleared")).toEqual([]);
    },
  );

  it("starts one campaign when two requests complete the goal at once", async () => {
    const [first, second] = await Promise.all([complete(), complete()]);
    expect([first, second]).toEqual([start, start]);
    expect(campaignJobs()).toHaveLength(1);
  });

  it("keeps two goals' campaigns apart", async () => {
    await addGoal("t3_other");
    failCampaignJobs(1);
    await complete();
    await complete("t3_other");
    expect((await dueStarts()).map(({ member }) => member)).toEqual([
      startKey(start),
    ]);
    at(start + minute);
    await onPostsUpdaterJob();
    expect(campaignJobs().map(({ data }) => data.postId)).toEqual([
      "t3_goal",
      "t3_other",
      "t3_goal",
    ]);
  });

  it("queues the next goal even when the whole campaign handoff fails", async () => {
    failCampaignJobs();
    world.plan.add({
      target: "redis",
      method: "watch",
      match: (keys) => keys.length === 0,
      error: unavailable,
    });
    expect(await complete()).toBe(start);
    expect(
      await world.redisImpl.zScore(autoCreateNextGoalQueueKey, "t3_goal"),
    ).toBe(start + day);
  });

  it("keeps the stored start for 14 days", async () => {
    failCampaignJobs(1);
    await complete();
    at(start + 14 * day - 1);
    expect(await world.redisImpl.get(startKey(start))).toBeDefined();
    at(start + 14 * day);
    expect(await world.redisImpl.get(startKey(start))).toBeUndefined();
  });

  it("stores and schedules nothing while delivery is off", async () => {
    platform.deliveryEnabled = false;
    expect(await complete()).toBe(start);
    expect(campaignJobs()).toEqual([]);
    expect(
      [
        ...world.redisImpl.strings.keys(),
        ...world.redisImpl.zsets.keys(),
      ].filter((key) => key.includes("milestone")),
    ).toEqual([]);
    expect(
      line("milestone_notification_suppressed").map((l) => l.reason),
    ).toEqual(["delivery_disabled"]);
  });

  it("completes a goal without a post ID and says why it has no campaign", async () => {
    await addGoal("goal");
    expect(await complete("goal")).toBe(start);
    expect(campaignJobs()).toEqual([]);
    expect(await dueStarts()).toEqual([]);
    expect(line("milestone_notification_suppressed")).toEqual([
      expect.objectContaining({
        level: "info",
        postId: "goal",
        reason: "invalid_post_id",
      }),
    ]);
  });
});
