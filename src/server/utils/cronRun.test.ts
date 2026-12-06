import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import {
  cronActionFailureTtlSeconds,
  cronActionFailuresKey,
  cronFailureStateCutoffMs,
  startCronRun,
} from "./cronRun";

function createRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const expirations = new Map<string, number>();
  // WATCH support: a write bumps the key's version, and exec returns [] when
  // the watched key changed since watch(). `forcedConflicts` makes the next
  // N exec calls conflict anyway.
  const versions = new Map<string, number>();
  const bump = (key: string) => versions.set(key, (versions.get(key) ?? 0) + 1);
  let forcedConflicts = 0;
  const redis = {
    hGetAll: vi.fn(async (key: string) =>
      Object.fromEntries(hashes.get(key) ?? new Map()),
    ),
    hSet: vi.fn(async (key: string, values: Record<string, string>) => {
      const hash = hashes.get(key) ?? new Map<string, string>();
      for (const [field, value] of Object.entries(values))
        hash.set(field, value);
      hashes.set(key, hash);
      bump(key);
      return Object.keys(values).length;
    }),
    hDel: vi.fn(async (key: string, fields: string[]) => {
      const hash = hashes.get(key);
      for (const field of fields) hash?.delete(field);
      bump(key);
      return fields.length;
    }),
    expire: vi.fn(async (key: string, seconds: number) => {
      expirations.set(key, seconds);
    }),
    watch: vi.fn(async (key: string) => {
      const watchedVersion = versions.get(key) ?? 0;
      const queued: (() => Promise<unknown>)[] = [];
      return {
        multi: vi.fn(async () => undefined),
        unwatch: vi.fn(async () => undefined),
        discard: vi.fn(async () => undefined),
        hSet: vi.fn(async (k: string, values: Record<string, string>) => {
          queued.push(() => redis.hSet(k, values));
        }),
        expire: vi.fn(async (k: string, seconds: number) => {
          queued.push(() => redis.expire(k, seconds));
        }),
        hDel: vi.fn(async (k: string, fields: string[]) => {
          queued.push(() => redis.hDel(k, fields));
        }),
        exec: vi.fn(async () => {
          if (forcedConflicts > 0) {
            forcedConflicts -= 1;
            return [];
          }
          if ((versions.get(key) ?? 0) !== watchedVersion) return [];
          const results: unknown[] = [];
          for (const op of queued) results.push(await op());
          return results;
        }),
      };
    }),
  };
  return {
    redis: redis as unknown as RedisClient,
    mock: redis,
    hashes,
    expirations,
    forceConflicts: (count: number) => {
      forcedConflicts = count;
    },
  };
}

type DiagnosticEvent = Record<string, unknown> & { event: string };

function diagnosticEvents(spy: {
  mock: { calls: unknown[][] };
}): DiagnosticEvent[] {
  return spy.mock.calls
    .filter((call) => String(call[0]).startsWith("[diagnostic] "))
    .map(
      (call) =>
        JSON.parse(
          String(call[0]).replace("[diagnostic] ", ""),
        ) as DiagnosticEvent,
    );
}

afterEach(() => vi.restoreAllMocks());

describe("startCronRun", () => {
  it("keeps running later actions after one throws, and logs the failure", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { redis } = createRedis();
    const run = await startCronRun(redis, "job");
    const later = vi.fn(async () => "done");

    await expect(
      run.action("first", async () => {
        throw new Error("boom");
      }),
    ).resolves.toBeUndefined();
    await expect(run.action("second", later)).resolves.toBe("done");
    await run.finish();

    expect(later).toHaveBeenCalledOnce();
    const [failed] = diagnosticEvents(error);
    expect(failed).toMatchObject({
      event: "cron_action_failed",
      workflow: "job",
      phase: "first",
      repeatCount: 1,
      recurring: false,
      errorMessage: "boom",
    });
    const [summary] = diagnosticEvents(warn);
    expect(summary).toMatchObject({
      event: "cron_run_summary",
      failed: 1,
      recurringFailures: 0,
    });
    expect(summary?.a_first).toMatch(/^failed\(x1\) \d+ms$/);
    expect(summary?.a_second).toMatch(/^ran \d+ms$/);
  });

  it("counts a failure that repeats across runs, keeping the first-seen time", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { redis, expirations } = createRedis();
    let now = Date.parse("2026-11-28T00:00:00Z");
    const clock = () => now;
    for (let i = 0; i < 3; i += 1) {
      const run = await startCronRun(redis, "job", clock);
      await run.action("flaky", async () => {
        throw new Error("still broken");
      });
      await run.finish();
      now += 60_000;
    }
    const events = diagnosticEvents(error);
    expect(events.map((e) => e.repeatCount)).toEqual([1, 2, 3]);
    expect(events[2]).toMatchObject({
      recurring: true,
      firstSeenAt: "2026-11-28T00:00:00.000Z",
    });
    expect(expirations.get(cronActionFailuresKey("job"))).toBe(
      cronActionFailureTtlSeconds,
    );
  });

  it("logs recovery and clears the failure record once the action succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis, hashes } = createRedis();
    const failing = await startCronRun(redis, "job");
    await failing.action("flaky", async () => {
      throw new Error("x");
    });
    await failing.finish();

    const healthy = await startCronRun(redis, "job");
    await healthy.action("flaky", async () => undefined);
    await healthy.finish();

    const events = diagnosticEvents(info);
    expect(events[0]).toMatchObject({
      event: "cron_action_recovered",
      phase: "flaky",
      previousFailures: 1,
    });
    expect(events[1]).toMatchObject({ event: "cron_run_summary", failed: 0 });
    expect(hashes.get(cronActionFailuresKey("job"))?.has("flaky")).toBe(false);
  });

  it("prints skips with their reason and custom outcomes in the summary", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis } = createRedis();
    const run = await startCronRun(redis, "job");
    run.skip("gated", "permission_work_paused");
    await run.action(
      "gate",
      async () => false,
      (open) =>
        open
          ? { status: "acted", detail: "open" }
          : { status: "skipped", reason: "gate_closed" },
    );
    await run.finish();
    const [summary] = diagnosticEvents(info);
    expect(summary?.a_gated).toBe("skipped(permission_work_paused) 0ms");
    expect(summary?.a_gate).toMatch(/^skipped\(gate_closed\) \d+ms$/);
  });

  it("prints one step line per action as it finishes, including skips and failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis } = createRedis();
    let now = 1_000;
    const run = await startCronRun(redis, "posts_updater", () => now);
    await run.action("first", async () => {
      now += 40;
    });
    run.skip("second", "permission_work_paused");
    await run.action("third", async () => {
      now += 5;
      throw new Error("boom");
    });
    const steps = info.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("[posts-updater] step="));
    expect(steps).toEqual([
      "[posts-updater] step=first ran 40ms",
      "[posts-updater] step=second skipped(permission_work_paused) 0ms",
      "[posts-updater] step=third failed(x1) 5ms",
    ]);
  });

  it("still finishes the run when the failure state can't be read or written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { redis, mock } = createRedis();
    mock.hGetAll.mockRejectedValueOnce(new Error("redis down"));
    mock.hSet.mockRejectedValueOnce(new Error("redis down"));
    const run = await startCronRun(redis, "job");
    await run.action("a", async () => {
      throw new Error("x");
    });
    await run.finish();
    const events = diagnosticEvents(warn).map(
      (e) => `${e.event}:${String(e.phase)}`,
    );
    expect(events).toEqual([
      "cron_failure_state_unavailable:load",
      "cron_failure_state_unavailable:persist",
      "cron_run_summary:run_summary",
    ]);
  });

  it("treats an unreadable failure record as a fresh failure", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { redis } = createRedis();
    await redis.hSet(cronActionFailuresKey("job"), { a: "not json" });
    const run = await startCronRun(redis, "job");
    await run.action("a", async () => {
      throw new Error("x");
    });
    await run.finish();
    expect(diagnosticEvents(error)[0]).toMatchObject({ repeatCount: 1 });
  });
  it("counts a failure the action caught and reported, at warn with its reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { redis } = createRedis();
    for (let i = 0; i < 2; i += 1) {
      const run = await startCronRun(redis, "job");
      const result = await run.action("caught", async (fail) => {
        fail("post:t3_abc");
        fail("post:t3_abc");
        return "partial";
      });
      expect(result).toBe("partial");
      await run.finish();
    }
    expect(error).not.toHaveBeenCalled();
    const failed = diagnosticEvents(warn).filter(
      (e) => e.event === "cron_action_failed",
    );
    expect(failed.map((e) => e.repeatCount)).toEqual([1, 2]);
    expect(failed[1]).toMatchObject({ reason: "post:t3_abc", recurring: true });
    const summaries = diagnosticEvents(warn).filter(
      (e) => e.event === "cron_run_summary",
    );
    expect(summaries[1]?.a_caught).toMatch(/^failed\(x2\) \d+ms$/);
  });
  it("doesn't touch Redis before the first failure, and reads once at the end", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis, mock } = createRedis();
    const run = await startCronRun(redis, "job");
    await run.action("a", async () => "ok");
    expect(mock.hGetAll).not.toHaveBeenCalled();
    await run.finish();
    expect(mock.hGetAll).toHaveBeenCalledOnce();
    expect(mock.watch).not.toHaveBeenCalled();
  });

  it("keeps both increments when two overlapping runs fail the same action", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { redis, hashes } = createRedis();
    const first = await startCronRun(redis, "job");
    const second = await startCronRun(redis, "job");
    const boom = async () => {
      throw new Error("boom");
    };
    await first.action("flaky", boom);
    await second.action("flaky", boom);
    await first.finish();
    await second.finish();
    const stored = JSON.parse(
      hashes.get(cronActionFailuresKey("job"))?.get("flaky") ?? "{}",
    ) as { count?: number };
    expect(stored.count).toBe(2);
  });

  it("doesn't clear a failure that an overlapping run recorded after this run's success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { redis, hashes } = createRedis();
    let now = 1_000;
    const clock = () => now;
    const earlier = await startCronRun(redis, "job", clock);
    await earlier.action("flaky", async () => {
      throw new Error("x");
    });
    await earlier.finish();

    now = 2_000;
    const healthy = await startCronRun(redis, "job", clock);
    await healthy.action("flaky", async () => undefined);
    now = 3_000;
    const failing = await startCronRun(redis, "job", clock);
    await failing.action("flaky", async () => {
      throw new Error("y");
    });
    await failing.finish();
    await healthy.finish();

    const stored = JSON.parse(
      hashes.get(cronActionFailuresKey("job"))?.get("flaky") ?? "{}",
    ) as { count?: number; lastError?: string };
    expect(stored).toMatchObject({ count: 2, lastError: "y" });
    expect(
      diagnosticEvents(info).some((e) => e.event === "cron_action_recovered"),
    ).toBe(false);
  });

  it("retries a WATCH conflict once, then logs that retries ran out", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { redis, hashes, forceConflicts } = createRedis();
    const fail = async () => {
      throw new Error("x");
    };

    forceConflicts(1);
    const retried = await startCronRun(redis, "job");
    await retried.action("a", fail);
    await retried.finish();
    expect(hashes.get(cronActionFailuresKey("job"))?.has("a")).toBe(true);

    forceConflicts(2);
    const exhausted = await startCronRun(redis, "job");
    await exhausted.action("a", fail);
    await exhausted.finish();
    expect(
      diagnosticEvents(warn).find(
        (e) => e.event === "cron_failure_state_conflict",
      ),
    ).toMatchObject({
      reason: "watch_conflict_retries_exhausted",
      attempts: 2,
    });
    const stored = JSON.parse(
      hashes.get(cronActionFailuresKey("job"))?.get("a") ?? "{}",
    ) as { count?: number };
    expect(stored.count).toBe(1);
  });

  it("counts correctly on the run after a save failed partway", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { redis, mock, hashes } = createRedis();
    mock.hSet.mockRejectedValueOnce(new Error("redis down"));
    for (let i = 0; i < 2; i += 1) {
      const run = await startCronRun(redis, "job");
      await run.action("a", async () => {
        throw new Error("x");
      });
      await run.finish();
    }
    const stored = JSON.parse(
      hashes.get(cronActionFailuresKey("job"))?.get("a") ?? "{}",
    ) as { count?: number };
    expect(stored.count).toBe(1);
  });

  it("skips saving failure history once the run is past the deadline cutoff", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { redis, mock } = createRedis();
    let now = 0;
    const run = await startCronRun(redis, "job", () => now);
    await run.action("a", async () => {
      now = cronFailureStateCutoffMs;
      throw new Error("x");
    });
    await run.finish();
    expect(mock.watch).not.toHaveBeenCalled();
    expect(
      diagnosticEvents(warn).find(
        (e) => e.event === "cron_failure_state_skipped",
      ),
    ).toMatchObject({ reason: "run_deadline", failed: 1 });
  });
});
