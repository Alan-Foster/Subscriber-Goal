import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { getJobRetry } from "./backoff";
import { dueJobsKey, updateJobRecord } from "./queue";
import { createJobCodec, jobRecordFields, textField } from "./record";
import {
  defineDueJob,
  dispatchDueJobs,
  jobRunnerBudgetEntry,
  jobRunnerBudgetMs,
} from "./runner";

const codec = createJobCodec({ ...jobRecordFields, targetPostId: textField });
const retryPolicy = { baseMs: 300_000, maxMs: 3_600_000 };
const pending = { version: "v1", status: "pending", attempts: 0 } as const;

function storage(id: string) {
  return { id, version: "v1", stateKey: `test_job:${id}`, codec };
}

function worker(
  id: string,
  handle = vi.fn(async () => ({ status: "complete" as const })),
) {
  return defineDueJob({
    storage: storage(id),
    lockKey: `test_job_lock:${id}`,
    lockTtlMs: 60_000,
    backoff: { ...retryPolicy, maxAttempts: 2 },
    handle,
  });
}

async function enqueue(redis: RedisClient, id: string, nextRunAt: number) {
  await updateJobRecord(redis, storage(id), () => ({ ...pending, nextRunAt }));
}

describe("job records and retries", () => {
  it("round-trips existing hash field names and values", () => {
    const raw = {
      version: "v1",
      status: "complete",
      attempts: "4",
      recurring: "false",
      nextRunAt: "",
      startedAt: "0",
      targetPostId: "t3_goal",
    };
    expect(codec.parse(raw)).toEqual({
      version: "v1",
      status: "complete",
      attempts: 4,
      recurring: false,
      nextRunAt: null,
      startedAt: 0,
      targetPostId: "t3_goal",
    });
    expect(codec.serialize(codec.parse(raw))).toEqual(raw);
    expect(codec.parse({ nextRunAt: "invalid", status: "unknown" })).toEqual(
      {},
    );
  });

  it("doubles retry delays with an optional bounded jitter and cap", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => getJobRetry(retryPolicy, n))).toEqual(
      [300_000, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000].map(
        (delayMs) => ({ exhausted: false, delayMs }),
      ),
    );
    const policy = { ...retryPolicy, jitterFraction: 0.2, maxAttempts: 6 };
    expect(getJobRetry(policy, 1, () => 0.5)).toEqual({
      exhausted: false,
      delayMs: 330_000,
    });
    expect(getJobRetry(policy, 5, () => 0.5)).toEqual({
      exhausted: false,
      delayMs: 3_600_000,
    });
    expect(getJobRetry(policy, 6)).toEqual({ exhausted: true });
  });
});

describe("due job dispatcher", () => {
  it("keeps a job queued when its due-score read fails and runs other due jobs", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const now = Date.now();
    const first = vi.fn(async () => ({ status: "complete" as const }));
    const second = vi.fn(async () => ({ status: "complete" as const }));
    const jobs = [worker("a", first), worker("b", second)].map((job) => ({
      ...job,
      index: async () => {},
    }));
    await enqueue(redis, "a", now - 1);
    await enqueue(redis, "b", now);
    const zScore = impl.zScore.bind(impl);
    vi.spyOn(impl, "zScore").mockImplementationOnce(async (key, member) => {
      if (key === dueJobsKey && member === "a") throw new Error("read failed");
      return zScore(key, member);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    const outcomes = await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(outcomes.get("b")).toBe("complete");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(await impl.zScore(dueJobsKey, "a")).toBe(now - 1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"phase":"due_score","jobId":"a"'),
    );

    await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it("stops reading due scores when a read uses the remaining budget", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const due = Date.now();
    const deadlineMs = due + jobRunnerBudgetMs;
    let now = due;
    const jobs = [worker("a"), worker("b")].map((job) => ({
      ...job,
      index: async () => {},
    }));
    await enqueue(redis, "a", due);
    await enqueue(redis, "b", due);
    const zScore = impl.zScore.bind(impl);
    const read = vi
      .spyOn(impl, "zScore")
      .mockImplementationOnce(async (key, member) => {
        now = deadlineMs;
        return zScore(key, member);
      });

    expect(
      await dispatchDueJobs(redis, jobs, { now: () => now, deadlineMs }),
      // 06A: the deadline before due jobs were known is reported, so callers
      // can tell deferred work from an empty queue.
    ).toEqual(new Map([[jobRunnerBudgetEntry, "budget"]]));
    expect(read).toHaveBeenCalledExactlyOnceWith(dueJobsKey, "a");
    expect(await impl.zScore(dueJobsKey, "b")).toBe(due);
  });

  it("retries an interrupted enqueue without leaving half of a record behind", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const now = Date.now();
    const watch = impl.watch.bind(impl);
    vi.spyOn(impl, "watch").mockImplementationOnce(async (...keys) => ({
      ...(await watch(...keys)),
      exec: async () => {
        throw new Error("transaction interrupted before commit");
      },
    }));

    await expect(enqueue(redis, "job", now)).rejects.toThrow(
      "transaction interrupted",
    );
    expect(await impl.zScore(dueJobsKey, "job")).toBeUndefined();
    expect(await impl.hGetAll(storage("job").stateKey)).toEqual({});

    await enqueue(redis, "job", now);
    await enqueue(redis, "job", now);
    expect(await impl.zRange(dueJobsKey, 0, -1)).toEqual([
      { member: "job", score: now },
    ]);
  });

  it("restores the due job when the claim uses the remaining budget", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    let now = Date.now();
    const due = now;
    const handle = vi.fn(async () => ({ status: "complete" as const }));
    const jobs = [worker("job", handle)];
    await enqueue(redis, "job", due);
    const watch = impl.watch.bind(impl);
    vi.spyOn(impl, "watch").mockImplementationOnce(async (...keys) => {
      const tx = await watch(...keys);
      return {
        ...tx,
        exec: async () => {
          const result = await tx.exec();
          now += jobRunnerBudgetMs;
          return result;
        },
      };
    });

    await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(handle).not.toHaveBeenCalled();
    expect(await impl.zScore(dueJobsKey, "job")).toBe(due);
    expect(await impl.hGet(storage("job").stateKey, "status")).toBe("pending");
    await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(handle).toHaveBeenCalledOnce();
  });

  it("deduplicates enqueue and defers a later job without changing its deadline", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    let now = Date.now();
    const due = now;
    const first = vi.fn(async () => {
      now += jobRunnerBudgetMs;
      return { status: "complete" as const };
    });
    const second = vi.fn(async () => ({ status: "complete" as const }));
    const jobs = [worker("a", first), worker("b", second)];
    await enqueue(redis, "a", due - 1);
    await enqueue(redis, "a", due - 1);
    await enqueue(redis, "b", due);
    expect(await impl.zRange(dueJobsKey, 0, -1)).toHaveLength(2);

    await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(await impl.zScore(dueJobsKey, "b")).toBe(due);
    expect(await impl.hGet(storage("b").stateKey, "nextRunAt")).toBe(
      String(due),
    );

    await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(await impl.zRange(dueJobsKey, 0, -1)).toEqual([]);
  });

  it("runs a job only once across overlapping cron deliveries", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const gate = new Gate();
    const handle = vi.fn(async () => {
      gate.arrive();
      await gate.released;
      return { status: "complete" as const };
    });
    const jobs = [worker("job", handle)];
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    await enqueue(redis, "job", Date.now());
    const first = dispatchDueJobs(redis, jobs);
    try {
      await Promise.race([
        gate.reached,
        first.then(() => {
          throw new Error("Job was not claimed");
        }),
      ]);
      const competing = await dispatchDueJobs(redis, jobs);
      // A held lock is contention, not "not due" (#349).
      expect(competing.get("job")).toBe("busy");
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining('"event":"job_runner_job_skipped"'),
      );
    } finally {
      gate.release();
      await first;
    }
    expect(handle).toHaveBeenCalledOnce();
    expect(await impl.zScore(dueJobsKey, "job")).toBeUndefined();
    expect(await impl.get("test_job_lock:job")).toBeUndefined();
  });

  it("isolates a handler failure, retries when due, and records exhaustion", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    let now = Date.now();
    const failing = vi.fn(async () => {
      throw new Error("interrupted");
    });
    const healthy = vi.fn(async () => ({ status: "complete" as const }));
    const jobs = [worker("failed", failing), worker("healthy", healthy)];
    await enqueue(redis, "failed", now - 1);
    await enqueue(redis, "healthy", now);
    const first = await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(first.get("failed")).toBe("retry");
    expect(healthy).toHaveBeenCalledOnce();
    expect(await impl.zScore(dueJobsKey, "failed")).toBe(
      now + retryPolicy.baseMs,
    );
    now += retryPolicy.baseMs;
    const second = await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(second.get("failed")).toBe("exhausted");
    expect(failing).toHaveBeenCalledTimes(2);
    expect(await impl.hGetAll(storage("failed").stateKey)).toMatchObject({
      status: "exhausted",
      attempts: "2",
      lastError: "interrupted",
      nextRunAt: "",
    });
    expect(await impl.zScore(dueJobsKey, "failed")).toBeUndefined();
  });

  it("tells a run whose job was scheduled again from one whose claim was taken over (#506)", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const now = Date.now();
    const again = now + 60_000;
    // A handler that saves a new due time for its own job, as the highlight
    // repair does while a completed goal is on display.
    const rescheduling = vi.fn(async () => {
      await updateJobRecord(redis, storage("again"), () => ({
        status: "pending",
        nextRunAt: again,
      }));
      return { status: "complete" as const };
    });
    // Another run owns the record, so this run can't tell what was saved.
    const replaced = vi.fn(async () => {
      await updateJobRecord(redis, storage("replaced"), () => ({
        status: "pending",
        nextRunAt: again,
        activeRunId: "other-run",
      }));
      return { status: "complete" as const };
    });
    await enqueue(redis, "again", now - 1);
    await enqueue(redis, "replaced", now);
    const results = await dispatchDueJobs(
      redis,
      [worker("again", rescheduling), worker("replaced", replaced)],
      { now: () => now },
    );
    expect(results.get("again")).toBe("rescheduled");
    expect(results.get("replaced")).toBe("retry");
    expect(await impl.zScore(dueJobsKey, "again")).toBe(again);
    expect(await impl.hGetAll(storage("again").stateKey)).toMatchObject({
      status: "pending",
      attempts: "0",
      nextRunAt: String(again),
    });
  });

  it("counts a killed claim as an attempt, retries it, and exhausts it at the cap (#349)", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    let now = Date.now();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const handle = vi.fn(async () => ({ status: "complete" as const }));
    const jobs = [worker("job", handle)];
    // A run claimed the job and was killed before recording an outcome; its
    // lock has expired, so only the processing record is left.
    await updateJobRecord(redis, storage("job"), () => ({
      ...pending,
      status: "processing",
      startedAt: now - 60_000,
      activeRunId: "killed-run",
      nextRunAt: now - 60_000,
      attempts: 1,
    }));
    await impl.zAdd(dueJobsKey, { member: "other_dispatcher", score: now });

    const result = await dispatchDueJobs(redis, jobs, { now: () => now });

    expect(result.get("job")).toBe("exhausted");
    expect(handle).not.toHaveBeenCalled();
    expect(await impl.hGetAll(storage("job").stateKey)).toMatchObject({
      status: "exhausted",
      attempts: "2",
      lastError: "interrupted_claim",
      activeRunId: "",
    });
    expect(await impl.zScore(dueJobsKey, "job")).toBeUndefined();
    expect(await impl.zScore(dueJobsKey, "other_dispatcher")).toBe(now);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"event":"job_runner_attempts_exhausted"'),
    );

    // Replay: an exhausted job is not claimed again.
    now += retryPolicy.maxMs;
    expect((await dispatchDueJobs(redis, jobs, { now: () => now })).size).toBe(
      0,
    );
    expect(handle).not.toHaveBeenCalled();
  });

  it("runs a killed claim again under the cap and keeps the counted attempt (#349)", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    let now = Date.now();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const handle = vi.fn(async () => {
      throw new Error("still failing");
    });
    const jobs = [worker("job", handle)];
    await updateJobRecord(redis, storage("job"), () => ({
      ...pending,
      status: "processing",
      startedAt: now - 60_000,
      activeRunId: "killed-run",
      nextRunAt: now - 60_000,
    }));

    const result = await dispatchDueJobs(redis, jobs, { now: () => now });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"event":"job_runner_claim_interrupted"'),
    );
    expect(handle).toHaveBeenCalledOnce();
    // The killed claim was attempt 1 and this failure attempt 2 (the cap).
    expect(result.get("job")).toBe("exhausted");
    expect(await impl.hGet(storage("job").stateKey, "attempts")).toBe("2");
    now += retryPolicy.maxMs;
    await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(handle).toHaveBeenCalledOnce();
  });

  it("is not starved by due IDs it does not own and leaves them queued (#349)", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const now = Date.now();
    for (let index = 0; index < 30; index += 1) {
      await impl.zAdd(dueJobsKey, {
        member: `foreign_${index}`,
        score: now - 1_000 + index,
      });
    }
    const handle = vi.fn(async () => ({ status: "complete" as const }));
    await enqueue(redis, "job", now);

    const result = await dispatchDueJobs(
      redis,
      [worker("a"), worker("job", handle)],
      {
        now: () => now,
      },
    );

    expect(result.get("job")).toBe("complete");
    expect(handle).toHaveBeenCalledOnce();
    expect(await impl.zRange(dueJobsKey, 0, -1)).toHaveLength(30);
  });

  it("removes the job record and due index when a worker returns remove and skips on replay", async () => {
    const impl = new FakeRedisImpl();
    const redis = impl as unknown as RedisClient;
    const now = Date.now();
    const handle = vi.fn(async () => ({ status: "remove" as const }));
    const jobs = [
      defineDueJob({
        storage: storage("job"),
        lockKey: "test_job_lock:job",
        lockTtlMs: 60_000,
        backoff: { ...retryPolicy, maxAttempts: 2 },
        handle,
      }),
    ];
    await enqueue(redis, "job", now);

    const first = await dispatchDueJobs(redis, jobs, { now: () => now });
    expect(first.get("job")).toBe("complete");
    expect(handle).toHaveBeenCalledOnce();
    expect(await impl.hGetAll(storage("job").stateKey)).toEqual({});
    expect(await impl.zScore(dueJobsKey, "job")).toBeUndefined();

    // A subsequent dispatch must not re-run a removed job.
    const second = await dispatchDueJobs(redis, jobs, {
      now: () => now + 60_000,
    });
    expect(second.size).toBe(0);
    expect(handle).toHaveBeenCalledOnce();
  });
});
