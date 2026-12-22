import { describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { dueJobsOutcome } from "./dueJobsOutcome";
import { updateJobRecord } from "./queue";
import { createJobCodec, jobRecordFields } from "./record";
import { defineDueJob, dispatchDueJobs, jobRunnerBudgetEntry } from "./runner";

// Sweep 06A (R-S9-08): real due workers' results reach the cron outcome.
const codec = createJobCodec(jobRecordFields);
const storage = (id: string) => ({
  id,
  version: "v1",
  stateKey: `test_job:${id}`,
  codec,
});

type Outcome = { status: "complete" } | { status: "defer"; nextRunAt: number };

function worker(id: string, handle: () => Promise<Outcome>) {
  return {
    ...defineDueJob({
      storage: storage(id),
      lockKey: `test_job_lock:${id}`,
      lockTtlMs: 60_000,
      backoff: { baseMs: 60_000, maxMs: 60_000, maxAttempts: 3 },
      handle,
    }),
    index: async () => {},
  };
}

async function due(redis: RedisClient, id: string, nextRunAt = Date.now() - 1) {
  await updateJobRecord(redis, storage(id), () => ({
    version: "v1",
    status: "pending",
    attempts: 0,
    nextRunAt,
  }));
}

describe("dueJobsOutcome", () => {
  it("lists each worker that ran and reports a failed one", async () => {
    const redis = new FakeRedisImpl() as unknown as RedisClient;
    await due(redis, "ok_job");
    await due(redis, "broken_job");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const results = await dispatchDueJobs(
      redis,
      [
        worker("ok_job", async () => ({ status: "complete" })),
        worker("broken_job", async () => {
          throw new Error("worker failed");
        }),
        worker("later_job", async () => ({ status: "complete" })),
      ],
      { now: Date.now },
    );
    const fail = vi.fn();
    expect(dueJobsOutcome(results, fail)).toEqual({
      status: "acted",
      detail: "ok_job:complete,broken_job:retry",
    });
    expect(fail).toHaveBeenCalledExactlyOnceWith("broken_job:retry");
  });

  it("is idle when nothing was due", () => {
    const fail = vi.fn();
    expect(dueJobsOutcome(new Map([["job", "not_due"]]), fail)).toEqual({
      status: "idle",
    });
    expect(dueJobsOutcome(new Map(), fail)).toEqual({ status: "idle" });
    expect(fail).not.toHaveBeenCalled();
  });

  it("is skipped when every due worker's lock was busy", async () => {
    const redis = new FakeRedisImpl() as unknown as RedisClient;
    await due(redis, "held_job");
    await redis.set("test_job_lock:held_job", "other-run");
    vi.spyOn(console, "info").mockImplementation(() => {});
    const results = await dispatchDueJobs(
      redis,
      [worker("held_job", async () => ({ status: "complete" }))],
      { now: Date.now },
    );
    const fail = vi.fn();
    expect(dueJobsOutcome(results, fail)).toEqual({
      status: "skipped",
      reason: "lock_busy",
    });
    expect(fail).not.toHaveBeenCalled();
  });

  it("reports an exhausted worker as a failure", () => {
    const fail = vi.fn();
    expect(dueJobsOutcome(new Map([["job", "exhausted"]]), fail)).toMatchObject(
      { status: "acted", detail: "job:exhausted" },
    );
    expect(fail).toHaveBeenCalledWith("job:exhausted");
  });

  it("lists a saved deferral without counting it as a failure", async () => {
    const redis = new FakeRedisImpl() as unknown as RedisClient;
    await due(redis, "batch_job");
    vi.spyOn(console, "info").mockImplementation(() => {});
    const results = await dispatchDueJobs(
      redis,
      [
        worker("batch_job", async () => ({
          status: "defer",
          nextRunAt: Date.now() + 60_000,
        })),
      ],
      { now: Date.now },
    );
    expect(results.get("batch_job")).toBe("deferred");
    const fail = vi.fn();
    expect(dueJobsOutcome(results, fail)).toEqual({
      status: "acted",
      detail: "batch_job:deferred",
    });
    expect(fail).not.toHaveBeenCalled();
  });

  it("lists a job scheduled again while it ran without counting it as a failure (#506)", () => {
    const fail = vi.fn();
    expect(
      dueJobsOutcome(new Map([["app_repair", "rescheduled"]]), fail),
    ).toEqual({ status: "acted", detail: "app_repair:rescheduled" });
    expect(fail).not.toHaveBeenCalled();
  });

  it("reports a run that hit its deadline as deferred work, not an empty queue", async () => {
    const redis = new FakeRedisImpl() as unknown as RedisClient;
    await due(redis, "late_job");
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fail = vi.fn();
    const expired = await dispatchDueJobs(
      redis,
      [worker("late_job", async () => ({ status: "complete" }))],
      { now: Date.now, deadlineMs: Date.now() - 1 },
    );
    expect(expired.get(jobRunnerBudgetEntry)).toBe("budget");
    expect(dueJobsOutcome(expired, fail)).toEqual({
      status: "skipped",
      reason: "budget_exhausted",
    });

    // Earlier workers finished: the budget entry stays beside them. The
    // first job is due earlier, so it runs first.
    let now = Date.now();
    await due(redis, "first_job", now - 2_000);
    await due(redis, "late_job", now - 1_000);
    const results = await dispatchDueJobs(
      redis,
      [
        worker("first_job", async () => {
          now += 60_000;
          return { status: "complete" };
        }),
        worker("late_job", async () => ({ status: "complete" })),
      ],
      { now: () => now, deadlineMs: now + 30_000 },
    );
    expect(dueJobsOutcome(results, fail)).toEqual({
      status: "acted",
      detail: "first_job:complete,late_job:budget",
    });
    expect(fail).not.toHaveBeenCalled();
  });
});
