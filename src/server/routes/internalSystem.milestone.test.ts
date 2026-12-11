import type { Request, Response, Router } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { internalRoutes } from "../../shared/routes";

const hoisted = vi.hoisted(() => ({
  getSubGoalData: vi.fn(),
  getCurrentSubreddit: vi.fn(),
  runJob: vi.fn(),
  processBatch: vi.fn(),
  hMGet: vi.fn(),
  get: vi.fn(),
  indexRecovery: vi.fn(),
  deferCount: { value: 1 },
}));

vi.mock("@devvit/web/server", () => ({
  reddit: { getCurrentSubreddit: hoisted.getCurrentSubreddit },
  redis: {
    hMGet: hoisted.hMGet,
    get: hoisted.get,
    watch: async () => ({
      multi: async () => undefined,
      incrBy: async () => undefined,
      expire: async () => undefined,
      set: async () => undefined,
      zAdd: hoisted.indexRecovery,
      exec: async () => [hoisted.deferCount.value, 1],
      discard: async () => undefined,
    }),
  },
  scheduler: { runJob: hoisted.runJob },
  context: {},
}));
vi.mock("@devvit/notifications", () => ({ notifications: {} }));
vi.mock("../data/subGoalData", () => ({
  getSubGoalData: hoisted.getSubGoalData,
  subscriberGoalsKey: "subscriber_goals",
  postGoalSuffix: "_goal",
  postCompletedTimeSuffix: "_completed_time",
}));
vi.mock("../core/milestoneNotifications", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  MILESTONE_NOTIFICATION_DELIVERY_ENABLED: true,
  processMilestoneNotificationBatch: hoisted.processBatch,
}));
vi.mock("../triggers/appChanged", () => ({ onAppChanged: vi.fn() }));
vi.mock("../triggers/modAction", () => ({ onModAction: vi.fn() }));
vi.mock("../triggers/scheduler", () => ({ onPostsUpdaterJob: vi.fn() }));
vi.mock("../data/ctaActivity", () => ({
  recordCommunityPostCreated: vi.fn(),
}));
vi.mock("../core/appAccountRecovery", () => ({
  processAppAccountRecovery: vi.fn(),
  handleAppAccountModeratorAction: vi.fn(),
}));

import { registerInternalSystemRoutes } from "./internalSystem";

type Handler = (req: Request, res: Response) => void | Promise<void>;

describe("milestone notification route with delivery enabled (R-W7-11)", () => {
  const completedTime = Date.now() - 60_000;
  const job = {
    campaign: "milestone-completed",
    postId: "t3_goal",
    completedTime,
    cursor: "page2",
    attemptedRecipients: 100,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.getCurrentSubreddit.mockResolvedValue({ name: "Example" });
    hoisted.getSubGoalData.mockResolvedValue({ goal: 1_000, completedTime });
    hoisted.hMGet.mockResolvedValue(["1000", String(completedTime)]);
    hoisted.deferCount.value = 1;
    hoisted.processBatch.mockResolvedValue({ status: "processed" });
  });

  async function invoke() {
    let handler: Handler | undefined;
    registerInternalSystemRoutes({
      post: (path: string, candidate: Handler) => {
        if (path === internalRoutes.scheduler.milestoneNotificationJob)
          handler = candidate;
      },
    } as unknown as Router);
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    await handler!(
      { body: { data: job } } as Request,
      {
        json,
        status,
      } as unknown as Response,
    );
    return { json, status };
  }

  it("delivers the page when the goal is confirmed (positive control)", async () => {
    const { status } = await invoke();
    expect(hoisted.getSubGoalData).toHaveBeenCalledOnce();
    expect(hoisted.processBatch).toHaveBeenCalledOnce();
    expect(status).not.toHaveBeenCalled();
  });

  it("defers the same page instead of ending the campaign when the goal read fails", async () => {
    hoisted.getSubGoalData.mockRejectedValue(
      new Error("14 UNAVAILABLE: upstream connect error"),
    );

    const { status } = await invoke();

    expect(hoisted.processBatch).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(503);
    expect(status).not.toHaveBeenCalledWith(409);
    expect(hoisted.runJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "milestone-notification-job",
        data: job,
      }),
    );
  });

  it("keeps the failed deferral response after saving a recovery entry", async () => {
    hoisted.getSubGoalData.mockRejectedValue(
      new Error("goal read unavailable"),
    );
    hoisted.runJob.mockRejectedValue(new Error("scheduler unavailable"));

    const { status, json } = await invoke();

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      status: "error",
      message:
        "Milestone notification page deferred: campaign_read_failed (failed).",
    });
    expect(hoisted.indexRecovery).toHaveBeenCalledBefore(hoisted.runJob);
    expect(hoisted.processBatch).not.toHaveBeenCalled();
  });

  it("defers instead of rejecting when the stored goal is present but unreadable", async () => {
    hoisted.getSubGoalData.mockResolvedValue({ goal: 0 });
    hoisted.hMGet.mockResolvedValue(["not-a-number", "garbled"]);

    const { status } = await invoke();

    expect(status).not.toHaveBeenCalledWith(409);
    expect(hoisted.runJob).toHaveBeenCalledOnce();
    expect(hoisted.processBatch).not.toHaveBeenCalled();
  });

  it("still rejects a confirmed mismatch without rescheduling", async () => {
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 1_000,
      completedTime: completedTime + 1,
    });

    const { status } = await invoke();

    expect(status).toHaveBeenCalledWith(409);
    expect(hoisted.runJob).not.toHaveBeenCalled();
  });

  it("logs exhaustion and stops rescheduling after the attempt cap", async () => {
    hoisted.getSubGoalData.mockRejectedValue(new Error("14 UNAVAILABLE"));
    hoisted.deferCount.value = 12;
    const error = vi.spyOn(console, "error");

    await invoke();

    expect(hoisted.runJob).not.toHaveBeenCalled();
    expect(
      error.mock.calls.some(([line]) =>
        String(line).includes("milestone_notification_page_defer_exhausted"),
      ),
    ).toBe(true);
  });

  it("delivers the page exactly once after the fault clears", async () => {
    hoisted.getSubGoalData.mockRejectedValueOnce(new Error("14 UNAVAILABLE"));

    await invoke();
    expect(hoisted.processBatch).not.toHaveBeenCalled();
    expect(hoisted.runJob).toHaveBeenCalledOnce();

    // The rescheduled delivery of the same page.
    await invoke();
    expect(hoisted.processBatch).toHaveBeenCalledOnce();
    expect(hoisted.runJob).toHaveBeenCalledOnce();
  });
});
