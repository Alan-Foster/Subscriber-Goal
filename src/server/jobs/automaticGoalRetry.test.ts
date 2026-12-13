import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import type { ServerAppSettings } from "../settings";
import { autoCreateNextGoalQueueKey } from "../data/autoCreateNextGoalSchedule";

const processDueAutoCreateNextGoals = vi.hoisted(() => vi.fn());
vi.mock("../core/autoCreateNextGoal", () => ({
  processDueAutoCreateNextGoals,
}));

import { dispatchAutomaticGoalRetryJob } from "./automaticGoalRetry";

// Sweep 06A (R-S8-02): the AutoGoal successor queue, run through the real
// job runner, reports its counts to the cron run summary.
const summary = (counts: Partial<Record<string, number>>) => ({
  due: 1,
  created: 0,
  skipped: 0,
  failed: 0,
  rescheduled: 0,
  exhausted: 0,
  ...counts,
});

describe("dispatchAutomaticGoalRetryJob", () => {
  let redis: RedisClient;
  beforeEach(async () => {
    vi.restoreAllMocks();
    processDueAutoCreateNextGoals.mockReset();
    redis = new FakeRedisImpl() as unknown as RedisClient;
    await redis.zAdd(autoCreateNextGoalQueueKey, {
      member: "t3_source",
      score: Date.now() - 1,
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
  });

  const dispatch = (fail = vi.fn()) =>
    dispatchAutomaticGoalRetryJob(
      {} as never,
      redis,
      {} as ServerAppSettings,
      Date.now() + 20_000,
      fail,
    );

  it("returns the successor counts and reports a failed attempt", async () => {
    processDueAutoCreateNextGoals.mockResolvedValue(
      summary({ failed: 1, rescheduled: 1 }),
    );
    const fail = vi.fn();
    await expect(dispatch(fail)).resolves.toEqual({
      status: "acted",
      detail: "due=1,failed=1,rescheduled=1",
    });
    expect(fail).toHaveBeenCalledExactlyOnceWith(
      "auto_create_next_goal:failed",
    );
    // The source item stays queued for its own retry.
    expect(await redis.zScore(autoCreateNextGoalQueueKey, "t3_source")).toEqual(
      expect.any(Number),
    );
  });

  it("reports a created successor without a failure", async () => {
    processDueAutoCreateNextGoals.mockResolvedValue(summary({ created: 1 }));
    const fail = vi.fn();
    await expect(dispatch(fail)).resolves.toEqual({
      status: "acted",
      detail: "due=1,created=1",
    });
    expect(fail).not.toHaveBeenCalled();
  });

  it("is idle when nothing is queued", async () => {
    await redis.zRem(autoCreateNextGoalQueueKey, ["t3_source"]);
    await expect(dispatch()).resolves.toEqual({ status: "idle" });
    expect(processDueAutoCreateNextGoals).not.toHaveBeenCalled();
  });

  it("reports a thrown successor run once and keeps its queue", async () => {
    processDueAutoCreateNextGoals.mockRejectedValue(new Error("reddit down"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fail = vi.fn();
    await expect(dispatch(fail)).resolves.toMatchObject({
      status: "acted",
      detail: "automatic_goal_retry:retry",
    });
    expect(fail).toHaveBeenCalledExactlyOnceWith("automatic_goal_retry:retry");
    expect(await redis.zScore(autoCreateNextGoalQueueKey, "t3_source")).toEqual(
      expect.any(Number),
    );
  });
});
