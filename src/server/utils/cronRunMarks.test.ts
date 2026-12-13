import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import {
  cronRunMarksKey,
  cronRunMarksTtlSeconds,
  observeCronRunStart,
  recordCronRunFinish,
} from "./cronRunMarks";

// Sweep 06A (R-S8-04, R-W8-01): the missing-tick observer, with fake clocks
// for a completed, killed, undelivered and overlapping previous run.
const minute = 60_000;
const key = cronRunMarksKey("job");

function setup() {
  const fake = new FakeRedisImpl();
  return { fake, redis: fake as unknown as RedisClient };
}

async function completedRun(redis: RedisClient, startedMs: number) {
  const cadence = await observeCronRunStart(redis, "job", startedMs);
  await recordCronRunFinish(redis, "job", startedMs);
  return cadence;
}

afterEach(() => vi.restoreAllMocks());

describe("cron run marks", () => {
  it("reports no previous run on the first run, then a finished one", async () => {
    const { redis } = setup();
    await expect(completedRun(redis, 1_000_000)).resolves.toEqual({
      previousRun: "none",
    });
    await expect(completedRun(redis, 1_000_000 + minute)).resolves.toEqual({
      previousRun: "finished",
    });
  });

  it("reports a run that started but never finished (killed)", async () => {
    const { redis } = setup();
    await completedRun(redis, 1_000_000);
    await observeCronRunStart(redis, "job", 1_000_000 + minute);
    await expect(
      observeCronRunStart(redis, "job", 1_000_000 + 2 * minute),
    ).resolves.toEqual({ previousRun: "unfinished" });
  });

  it("reports missed minutes when a run was never delivered", async () => {
    const { redis } = setup();
    await completedRun(redis, 1_000_000);
    await expect(completedRun(redis, 1_000_000 + 3 * minute)).resolves.toEqual({
      previousRun: "finished",
      previousRunGapMs: 3 * minute,
      missedRuns: 2,
    });
  });

  it("does not call an overlapping run unfinished while it may still be running", async () => {
    const { redis } = setup();
    await completedRun(redis, 1_000_000);
    await observeCronRunStart(redis, "job", 1_000_000 + minute);
    await expect(
      observeCronRunStart(redis, "job", 1_000_000 + minute + 10_000),
    ).resolves.toEqual({ previousRun: "overlapping" });
    // The first run finishing later doesn't mark the second as finished.
    await recordCronRunFinish(redis, "job", 1_000_000 + minute);
    await expect(
      observeCronRunStart(redis, "job", 1_000_000 + 2 * minute),
    ).resolves.toEqual({ previousRun: "unfinished" });
  });

  it("keeps the marks for seven days", async () => {
    const { fake, redis } = setup();
    const expire = vi.spyOn(fake, "expire");
    await completedRun(redis, 1_000_000);
    expect(expire).toHaveBeenCalledWith(key, cronRunMarksTtlSeconds);
    expect(expire).toHaveBeenCalledTimes(2);
  });

  it("reports unknown and logs a warning when the marks can't be read", async () => {
    const { fake, redis } = setup();
    vi.spyOn(fake, "hGet").mockRejectedValueOnce(new Error("redis down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(observeCronRunStart(redis, "job", 1_000_000)).resolves.toEqual(
      { previousRun: "unknown" },
    );
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      '"event":"cron_run_marks_unavailable"',
    );
  });

  it("logs a failed finish mark without throwing, and the next run says unfinished", async () => {
    const { fake, redis } = setup();
    await completedRun(redis, 1_000_000);
    await observeCronRunStart(redis, "job", 1_000_000 + minute);
    vi.spyOn(fake, "hSet").mockRejectedValueOnce(new Error("redis down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      recordCronRunFinish(redis, "job", 1_000_000 + minute),
    ).resolves.toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toContain('"phase":"run_finish"');
    await expect(
      observeCronRunStart(redis, "job", 1_000_000 + 2 * minute),
    ).resolves.toEqual({ previousRun: "unfinished" });
  });

  it("stops waiting for a hung read and reports unknown", async () => {
    vi.useFakeTimers();
    try {
      const { fake, redis } = setup();
      vi.spyOn(fake, "hGet").mockReturnValueOnce(new Promise(() => {}));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const observed = observeCronRunStart(redis, "job", 1_000_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(observed).resolves.toEqual({ previousRun: "unknown" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a newer run's finish when an older overlapping run finishes last", async () => {
    const { redis } = setup();
    await completedRun(redis, 1_000_000);
    const a = 1_000_000 + minute;
    const b = a + 20_000;
    await observeCronRunStart(redis, "job", a);
    await observeCronRunStart(redis, "job", b);
    await recordCronRunFinish(redis, "job", b);
    await recordCronRunFinish(redis, "job", a);
    await expect(
      observeCronRunStart(redis, "job", b + minute),
    ).resolves.toEqual({ previousRun: "finished" });
  });

  it("never replaces a newer start with an older one", async () => {
    const { redis } = setup();
    await observeCronRunStart(redis, "job", 1_000_000 + minute);
    await expect(
      observeCronRunStart(redis, "job", 1_000_000),
    ).resolves.toMatchObject({ previousRun: "overlapping" });
    await recordCronRunFinish(redis, "job", 1_000_000 + minute);
    await expect(
      observeCronRunStart(redis, "job", 1_000_000 + 2 * minute),
    ).resolves.toEqual({ previousRun: "finished" });
  });

  it("writes nothing when a timed-out start read resumes later", async () => {
    vi.useFakeTimers();
    try {
      const { fake, redis } = setup();
      let resume: (value: string | undefined) => void = () => {};
      vi.spyOn(fake, "hGet").mockReturnValueOnce(
        new Promise((resolve) => {
          resume = resolve;
        }),
      );
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const stale = observeCronRunStart(redis, "job", 1_000_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(stale).resolves.toEqual({ previousRun: "unknown" });
      const hSet = vi.spyOn(fake, "hSet");
      resume(undefined);
      await vi.advanceTimersByTimeAsync(10);
      expect(hSet).not.toHaveBeenCalled();
      expect(await fake.hGet(key, "startedMs")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sets the expiry in the same transaction as the first write", async () => {
    const { fake, redis } = setup();
    const watch = vi.spyOn(fake, "watch");
    const hSet = vi.spyOn(fake, "hSet");
    const expire = vi.spyOn(fake, "expire");
    await observeCronRunStart(redis, "job", 1_000_000);
    expect(watch).toHaveBeenCalledWith(key);
    // The fake applies queued commands only at EXEC, in order.
    expect(hSet.mock.invocationCallOrder[0]).toBeLessThan(
      expire.mock.invocationCallOrder[0] ?? 0,
    );
    expect(expire).toHaveBeenCalledWith(key, cronRunMarksTtlSeconds);
  });
});
