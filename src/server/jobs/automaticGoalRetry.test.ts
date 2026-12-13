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
import { dueJobsKey } from "./queue";

const workerId = "automatic_goal_retry";
const workerStateKey = "automatic_goal_retry_job_v1_state";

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
  it.each(["exhausted", "complete"] as const)(
    "re-arms a worker in %s state when its source is still queued",
    async (status) => {
      const sourceDeadline = Date.now() - 1_000;
      await redis.zAdd(autoCreateNextGoalQueueKey, {
        member: "t3_source",
        score: sourceDeadline,
      });
      await redis.hSet(workerStateKey, {
        version: "1",
        status,
        recurring: "false",
        nextRunAt: "",
        sourceDueAt: String(sourceDeadline),
        attempts: "5",
      });
      processDueAutoCreateNextGoals.mockImplementation(async () => {
        expect(await redis.hGet(workerStateKey, "attempts")).toBe("0");
        await redis.zRem(autoCreateNextGoalQueueKey, ["t3_source"]);
        return summary({ created: 1 });
      });

      await expect(dispatch()).resolves.toEqual({
        status: "acted",
        detail: "due=1,created=1",
      });
      await expect(dispatch()).resolves.toEqual({ status: "idle" });
      expect(processDueAutoCreateNextGoals).toHaveBeenCalledOnce();
      expect(await redis.hGetAll(workerStateKey)).toEqual({});
      expect(await redis.zScore(dueJobsKey, workerId)).toBeUndefined();
    },
  );

  it("leaves a present index alone when its score differs from the saved deadline", async () => {
    const sourceDeadline = Date.now() - 1_000;
    const savedDeadline = sourceDeadline + 60_000;
    const indexedDeadline = savedDeadline + 1_000;
    await redis.zAdd(autoCreateNextGoalQueueKey, {
      member: "t3_source",
      score: sourceDeadline,
    });
    const state = {
      version: "1",
      status: "pending",
      nextRunAt: String(savedDeadline),
      sourceDueAt: String(sourceDeadline),
      attempts: "1",
    };
    await redis.hSet(workerStateKey, state);
    await redis.zAdd(dueJobsKey, { member: workerId, score: indexedDeadline });

    await expect(dispatch()).resolves.toEqual({ status: "idle" });
    expect(await redis.zScore(dueJobsKey, workerId)).toBe(indexedDeadline);
    expect(await redis.hGetAll(workerStateKey)).toEqual(state);
    expect(processDueAutoCreateNextGoals).not.toHaveBeenCalled();
    expect(vi.mocked(console.info)).not.toHaveBeenCalledWith(
      expect.stringContaining('"event":"auto_goal_worker_index_restored"'),
    );
  });

  it("reindexes an interrupted worker even when the source deadline moved", async () => {
    const firstDeadline = Date.now() - 60_000;
    const state = {
      version: "1",
      status: "processing",
      startedAt: String(firstDeadline),
      activeRunId: "original-owner",
      nextRunAt: String(firstDeadline),
      sourceDueAt: String(firstDeadline),
      attempts: "1",
    };
    await redis.hSet(workerStateKey, state);
    const lockKey = "automatic_goal_retry_job_v1_lock";
    await redis.set(lockKey, state.activeRunId);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    processDueAutoCreateNextGoals.mockImplementation(async () => {
      await redis.zRem(autoCreateNextGoalQueueKey, ["t3_source"]);
      return summary({ created: 1 });
    });

    await expect(dispatch()).resolves.toEqual({
      status: "skipped",
      reason: "lock_busy",
    });
    expect(await redis.zScore(dueJobsKey, workerId)).toBe(firstDeadline);
    expect(await redis.hGetAll(workerStateKey)).toEqual(state);
    expect(await redis.get(lockKey)).toBe(state.activeRunId);
    expect(processDueAutoCreateNextGoals).not.toHaveBeenCalled();

    await redis.del(lockKey);
    await expect(dispatch()).resolves.toMatchObject({ status: "acted" });
    await expect(dispatch()).resolves.toEqual({ status: "idle" });
    expect(processDueAutoCreateNextGoals).toHaveBeenCalledOnce();
    expect(await redis.hGetAll(workerStateKey)).toEqual({});
    expect(await redis.zScore(dueJobsKey, workerId)).toBeUndefined();
  });

  it("reports repeated index failures without changing the worker retry", async () => {
    const sourceDeadline = Date.now() - 1;
    const retryDeadline = sourceDeadline + 60_000;
    await redis.zAdd(autoCreateNextGoalQueueKey, {
      member: "t3_source",
      score: sourceDeadline,
    });
    const state = {
      version: "1",
      status: "pending",
      nextRunAt: String(retryDeadline),
      sourceDueAt: String(sourceDeadline),
      attempts: "1",
    };
    await redis.hSet(workerStateKey, state);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fault = new Error("13 INTERNAL: upstream unavailable");
    vi.spyOn(redis, "watch")
      .mockRejectedValueOnce(fault)
      .mockRejectedValueOnce(fault);

    const fail = vi.fn();
    for (const expectedFailures of [1, 2]) {
      await expect(dispatch(fail)).resolves.toEqual({
        status: "skipped",
        reason: "index_failed",
      });
      expect(fail).toHaveBeenCalledTimes(expectedFailures);
      expect(fail).toHaveBeenLastCalledWith("automatic_goal_retry:index");
      expect(await redis.hGetAll(workerStateKey)).toEqual(state);
      expect(await redis.zScore(dueJobsKey, workerId)).toBeUndefined();
    }
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"phase":"index"'),
    );

    await expect(dispatch(fail)).resolves.toEqual({ status: "idle" });
    expect(await redis.zScore(dueJobsKey, workerId)).toBe(retryDeadline);
    expect(await redis.hGetAll(workerStateKey)).toEqual(state);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(processDueAutoCreateNextGoals).not.toHaveBeenCalled();
    const restored = () =>
      vi
        .mocked(console.info)
        .mock.calls.map(([line]) => String(line))
        .filter((line) => line.startsWith("[diagnostic] "))
        .map((line) => JSON.parse(line.slice("[diagnostic] ".length)))
        .filter(({ event }) => event === "auto_goal_worker_index_restored");
    expect(restored()).toEqual([
      expect.objectContaining({ attempts: 1, nextRunAt: retryDeadline }),
    ]);
    await expect(dispatch(fail)).resolves.toEqual({ status: "idle" });
    expect(restored()).toHaveLength(1);
  });
});
