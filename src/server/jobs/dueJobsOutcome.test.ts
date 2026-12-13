import { describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { dueJobsOutcome } from "./dueJobsOutcome";
import { updateJobRecord } from "./queue";
import { createJobCodec, jobRecordFields } from "./record";
import { defineDueJob, dispatchDueJobs } from "./runner";

// Sweep 06A (R-S9-08): real due workers' results reach the cron outcome.
const codec = createJobCodec(jobRecordFields);
const storage = (id: string) => ({
  id,
  version: "v1",
  stateKey: `test_job:${id}`,
  codec,
});

function worker(id: string, handle: () => Promise<{ status: "complete" }>) {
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

async function due(redis: RedisClient, id: string) {
  await updateJobRecord(redis, storage(id), () => ({
    version: "v1",
    status: "pending",
    attempts: 0,
    nextRunAt: Date.now() - 1,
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
});
