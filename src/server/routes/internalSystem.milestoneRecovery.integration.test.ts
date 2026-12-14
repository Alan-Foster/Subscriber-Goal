import type { Request, Response, Router } from "express";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
vi.mock("../core/milestoneNotificationCampaign", async (original) => ({
  ...(await original<typeof import("../core/milestoneNotificationCampaign")>()),
  MILESTONE_NOTIFICATION_DELIVERY_ENABLED: true,
}));

import { subscriberGoalsKey } from "../data/subGoalStorage";
import { subscriberGoalPostRegistryKey } from "../data/subscriberGoalPostRegistry";
import { onPostsUpdaterJob } from "../triggers/scheduler";
import { registerInternalSystemRoutes } from "./internalSystem";

type Handler = (req: Request, res: Response) => unknown;
const start = Date.UTC(2026, 10, 1, 12);
const completedTime = start - 60_000;
const job = {
  postId: "t3_goal",
  campaign: "milestone-completed",
  completedTime,
  cursor: "",
  attemptedRecipients: 0,
};

let world: FaultWorld;
let globalBudget: FakeRedisImpl;
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  world = createFaultWorld();
  globalBudget = new FakeRedisImpl();
  activeFaultWorld.current = world;
  platform.runJob.mockResolvedValue("job-id");
  platform.listOptedInUsers.mockResolvedValue({ userIds: ["t2_alice"] });
  platform.enqueue.mockResolvedValue({
    successCount: 1,
    failureCount: 0,
    errors: [],
  });
});
afterEach(() => {
  delete activeFaultWorld.current;
  vi.useRealTimers();
});

async function deliver(data: typeof job) {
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

it("recovers a failed milestone deferral through the updater and delivers once (#400)", async () => {
  await world.redisImpl.hSet(subscriberGoalsKey, {
    t3_goal_goal: "1000",
    t3_goal_completed_time: String(completedTime),
  });
  await world.redisImpl.zAdd(subscriberGoalPostRegistryKey, {
    member: job.postId,
    score: start,
  });
  world.plan.add({
    target: "redis",
    method: "hMGet",
    match: ([key]) => key === subscriberGoalsKey,
    error: new Error("goal read unavailable"),
  });
  platform.runJob.mockRejectedValueOnce(new Error("scheduler unavailable"));

  const failed = await deliver(job);
  expect(failed.status).toHaveBeenCalledWith(503);
  expect(platform.runJob).toHaveBeenCalledOnce();
  expect(platform.enqueue).not.toHaveBeenCalled();

  vi.setSystemTime(start + 60_000);
  await onPostsUpdaterJob();
  const recovered = platform.runJob.mock.calls
    .slice(1)
    .map(([request]) => request)
    .filter((request) => request.name === "milestone-notification-job");
  expect(recovered).toEqual([expect.objectContaining({ data: job })]);

  vi.setSystemTime(recovered[0].runAt.getTime());
  const processed = await deliver(recovered[0].data);
  expect(processed.json).toHaveBeenCalledWith(
    expect.objectContaining({ status: "processed" }),
  );
  const repeated = await deliver(recovered[0].data);
  expect(repeated.json).toHaveBeenCalledWith(
    expect.objectContaining({ status: "duplicate" }),
  );
  expect(platform.enqueue).toHaveBeenCalledOnce();
});
