import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import {
  cronActionFailureKey,
  cronActionFailureTtlSeconds,
  cronHistoryDeadlineMs,
  cronSlowStepMs,
  startCronRun,
} from "./cronRun";

// In-memory Redis with WATCH/MULTI: queued commands apply only at exec, and
// exec returns [] when a watched key changed since watch().
function createRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const expirations = new Map<string, number>();
  const versions = new Map<string, number>();
  const bump = (key: string) => versions.set(key, (versions.get(key) ?? 0) + 1);
  const control = {
    forcedConflicts: 0,
    hangWatch: false,
    /** Resolve watch() only after this many real milliseconds. */
    delayWatchMs: 0,
    failQueuing: undefined as string | undefined,
  };
  const hash = (key: string) => {
    const existing = hashes.get(key) ?? new Map<string, string>();
    hashes.set(key, existing);
    return existing;
  };
  const apply = {
    hIncrBy: (key: string, field: string, by: number) => {
      const next = Number(hash(key).get(field) ?? 0) + by;
      hash(key).set(field, String(next));
      bump(key);
      return next;
    },
    hSetNX: (key: string, field: string, value: string) => {
      if (hash(key).has(field)) return 0;
      hash(key).set(field, value);
      bump(key);
      return 1;
    },
    hGet: (key: string, field: string) => hashes.get(key)?.get(field),
    expire: (key: string, seconds: number) => {
      expirations.set(key, seconds);
      return 1;
    },
  };
  const watch = vi.fn(async (...keys: string[]) => {
    if (control.hangWatch) return new Promise<never>(() => {});
    if (control.delayWatchMs > 0)
      await new Promise((resolve) => setTimeout(resolve, control.delayWatchMs));
    const watched = keys.map((key) => [key, versions.get(key) ?? 0] as const);
    const queued: (() => unknown)[] = [];
    const queue =
      (name: keyof typeof apply) =>
      async (...args: unknown[]) => {
        if (control.failQueuing === name) throw new Error(`${name} failed`);
        queued.push(() =>
          (apply[name] as (...a: unknown[]) => unknown)(...args),
        );
      };
    const tx = {
      multi: vi.fn(async () => undefined),
      unwatch: vi.fn(async () => undefined),
      discard: vi.fn(async () => undefined),
      hIncrBy: queue("hIncrBy"),
      hSetNX: queue("hSetNX"),
      hGet: queue("hGet"),
      expire: queue("expire"),
      exec: vi.fn(async () => {
        // Devvit 0.15.7 throws on a WATCH conflict instead of returning [].
        if (control.forcedConflicts > 0) {
          control.forcedConflicts -= 1;
          throw new Error("2 UNKNOWN: redis: transaction failed");
        }
        if (watched.some(([key, v]) => (versions.get(key) ?? 0) !== v))
          throw new Error("2 UNKNOWN: redis: transaction failed");
        return queued.map((op) => op());
      }),
    };
    lastTx = tx;
    return tx;
  });
  let lastTx: { discard: ReturnType<typeof vi.fn> } | undefined;
  return {
    redis: { watch } as unknown as RedisClient,
    watch,
    hashes,
    expirations,
    control,
    lastTx: () => lastTx,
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

const summaryOf = (spy: { mock: { calls: unknown[][] } }) =>
  diagnosticEvents(spy).find((e) => e.event === "cron_run_summary");

const iso = (ms: number) => new Date(ms).toISOString();

const silence = () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  return { error, warn, info };
};

const boom = async () => {
  throw new Error("boom");
};

afterEach(() => vi.restoreAllMocks());

describe("startCronRun", () => {
  it("keeps running later actions after one throws, and logs the failure", async () => {
    const { error, warn } = silence();
    const { redis } = createRedis();
    const run = await startCronRun(redis, "job", () => 1_000);
    const later = vi.fn(async () => "done");

    await expect(run.action("first", boom)).resolves.toBeUndefined();
    await expect(run.action("second", later)).resolves.toBe("done");
    await run.finish();

    expect(later).toHaveBeenCalledOnce();
    expect(diagnosticEvents(error)[0]).toMatchObject({
      event: "cron_action_failed",
      workflow: "job",
      phase: "first",
      errorMessage: "boom",
    });
    const summary = summaryOf(warn);
    expect(summary).toMatchObject({ failed: 1, recurringFailures: 0 });
    expect(summary?.a_first).toBe(
      `failed(x1 first recorded ${iso(1_000)}) 0ms`,
    );
    expect(summary?.a_second).toBe("ran 0ms");
  });

  it("makes no Redis call while actions run, and none at all without a failure", async () => {
    const { warn, info } = silence();
    const { redis: base, watch } = createRedis();
    // Any Redis method called while actions run is recorded here.
    const duringRun: string[] = [];
    let finishing = false;
    const redis = new Proxy(base, {
      get(target, property, receiver) {
        if (!finishing) duringRun.push(String(property));
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const run = await startCronRun(redis, "job");
    await run.action("fails", boom);
    const later = vi.fn(async () => {
      expect(duringRun).toEqual([]);
    });
    await run.action("later", later);
    expect(later).toHaveBeenCalledOnce();
    expect(duringRun).toEqual([]);
    finishing = true;
    await run.finish();
    expect(watch).toHaveBeenCalledOnce();
    expect(summaryOf(warn)?.failed).toBe(1);

    const clean = await startCronRun(redis, "job");
    await clean.action("fine", async () => undefined);
    await clean.finish();
    expect(watch).toHaveBeenCalledOnce();
    expect(summaryOf(info)?.failed).toBe(0);
  });

  it("counts a failure that repeats across runs, with its first recorded time and a one-day expiry", async () => {
    const { warn } = silence();
    const { redis, expirations } = createRedis();
    let now = Date.parse("2026-11-28T00:00:00Z");
    for (let i = 0; i < 3; i += 1) {
      const run = await startCronRun(redis, "job", () => now);
      await run.action("flaky", boom);
      await run.finish();
      now += 60_000;
    }
    const summaries = diagnosticEvents(warn).filter(
      (e) => e.event === "cron_run_summary",
    );
    expect(summaries.map((s) => s.a_flaky)).toEqual([
      "failed(x1 first recorded 2026-11-28T00:00:00.000Z) 0ms",
      "failed(x2 first recorded 2026-11-28T00:00:00.000Z) 0ms",
      "failed(x3 first recorded 2026-11-28T00:00:00.000Z) 0ms",
    ]);
    expect(summaries[2]?.recurringFailures).toBe(1);
    expect(expirations.get(cronActionFailureKey("job", "flaky"))).toBe(
      cronActionFailureTtlSeconds,
    );
  });

  it("leaves the count intact when the action succeeds in between", async () => {
    const { warn } = silence();
    const { redis } = createRedis();
    for (const action of [boom, async () => undefined, boom]) {
      const run = await startCronRun(redis, "job", () => 5_000);
      await run.action("flaky", action);
      await run.finish();
    }
    const last = diagnosticEvents(warn)
      .filter((e) => e.event === "cron_run_summary")
      .at(-1);
    expect(last?.a_flaky).toBe(`failed(x2 first recorded ${iso(5_000)}) 0ms`);
  });

  it("keeps both increments and the first recorded time when overlapping runs save out of order", async () => {
    const { warn } = silence();
    const { redis, hashes } = createRedis();
    let now = 100;
    const older = await startCronRun(redis, "job", () => now);
    await older.action("flaky", boom);
    now = 200;
    const newer = await startCronRun(redis, "job", () => now);
    await newer.action("flaky", boom);
    const healthy = await startCronRun(redis, "job", () => now);
    await healthy.action("flaky", async () => undefined);

    await newer.finish();
    await healthy.finish();
    await older.finish();

    const stored = hashes.get(cronActionFailureKey("job", "flaky"));
    expect(stored?.get("count")).toBe("2");
    expect(stored?.get("firstRecordedMs")).toBe("200");
    const last = diagnosticEvents(warn)
      .filter((e) => e.event === "cron_run_summary")
      .at(-1);
    expect(last?.a_flaky).toBe(`failed(x2 first recorded ${iso(200)}) 0ms`);
  });

  it("applies the increment, timestamp and expiry together or not at all", async () => {
    const { warn } = silence();
    const { redis, hashes, expirations, control, lastTx } = createRedis();
    control.failQueuing = "expire";
    const run = await startCronRun(redis, "job");
    await run.action("flaky", boom);
    await run.finish();

    expect(hashes.get(cronActionFailureKey("job", "flaky"))?.size ?? 0).toBe(0);
    expect(expirations.size).toBe(0);
    expect(lastTx()?.discard).toHaveBeenCalledOnce();
    expect(
      diagnosticEvents(warn).map((e) => `${e.event}:${String(e.phase)}`),
    ).toEqual([
      "cron_failure_state_unavailable:save_history",
      "cron_run_summary:run_summary",
    ]);
    expect(summaryOf(warn)?.a_flaky).toMatch(
      /^failed\(history unavailable\) \d+ms$/,
    );
  });

  it("still prints the summary after later actions ran when Redis hangs at finish", async () => {
    const { warn } = silence();
    const { redis, control } = createRedis();
    let now = 0;
    const run = await startCronRun(redis, "job", () => now);
    await run.action("fails", boom);
    const later = vi.fn(async () => "done");
    await run.action("later", later);
    control.hangWatch = true;
    now = cronHistoryDeadlineMs - 20;

    await run.finish();

    expect(later).toHaveBeenCalledOnce();
    const summary = summaryOf(warn);
    expect(summary?.a_fails).toMatch(/^failed\(history unavailable\) \d+ms$/);
    expect(summary?.a_later).toMatch(/^ran \d+ms$/);
    expect(
      diagnosticEvents(warn).find(
        (e) => e.event === "cron_failure_state_unavailable",
      ),
    ).toMatchObject({ errorMessage: "cron failure history timed out" });
  });

  it("never sends EXEC when WATCH resolves after the summary said history unavailable", async () => {
    const { warn } = silence();
    const { redis, hashes, control, lastTx } = createRedis();
    let now = 0;
    const run = await startCronRun(redis, "job", () => now);
    await run.action("fails", boom);
    // 20 ms of the history budget is left; WATCH answers after 60 ms.
    now = cronHistoryDeadlineMs - 20;
    control.delayWatchMs = 60;

    await run.finish();
    expect(summaryOf(warn)?.a_fails).toMatch(
      /^failed\(history unavailable\) \d+ms$/,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const tx = lastTx() as
      | { discard: ReturnType<typeof vi.fn>; exec: ReturnType<typeof vi.fn> }
      | undefined;
    expect(tx?.exec).not.toHaveBeenCalled();
    expect(tx?.discard).toHaveBeenCalledOnce();
    expect(hashes.get(cronActionFailureKey("job", "fails"))?.size ?? 0).toBe(0);
  });

  it("skips saving once the run is past the history deadline", async () => {
    const { warn } = silence();
    const { redis, watch } = createRedis();
    let now = 0;
    const run = await startCronRun(redis, "job", () => now);
    await run.action("a", async () => {
      now = cronHistoryDeadlineMs;
      throw new Error("x");
    });
    await run.finish();
    expect(watch).not.toHaveBeenCalled();
    expect(
      diagnosticEvents(warn).find(
        (e) => e.event === "cron_failure_state_skipped",
      ),
    ).toMatchObject({ reason: "run_deadline", failed: 1 });
    expect(summaryOf(warn)?.a_a).toMatch(/^failed\(history unavailable\)/);
  });

  it("retries a WATCH conflict once, then reports history unavailable", async () => {
    const { warn } = silence();
    const { redis, hashes, control } = createRedis();

    control.forcedConflicts = 1;
    const retried = await startCronRun(redis, "job", () => 1);
    await retried.action("a", boom);
    await retried.finish();
    expect(hashes.get(cronActionFailureKey("job", "a"))?.get("count")).toBe(
      "1",
    );

    control.forcedConflicts = 2;
    const exhausted = await startCronRun(redis, "job", () => 1);
    await exhausted.action("a", boom);
    await exhausted.finish();
    expect(
      diagnosticEvents(warn).find(
        (e) => e.event === "cron_failure_state_conflict",
      ),
    ).toMatchObject({
      reason: "watch_conflict_retries_exhausted",
      attempts: 2,
    });
    expect(summaryOf({ mock: { calls: warn.mock.calls.slice(-1) } })).toEqual(
      expect.objectContaining({ a_a: "failed(history unavailable) 0ms" }),
    );
    expect(hashes.get(cronActionFailureKey("job", "a"))?.get("count")).toBe(
      "1",
    );
  });

  it("prints skips with their reason and custom outcomes in the summary", async () => {
    const { info } = silence();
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
    const summary = summaryOf(info);
    expect(summary?.a_gated).toBe("skipped(permission_work_paused) 0ms");
    expect(summary?.a_gate).toMatch(/^skipped\(gate_closed\) \d+ms$/);
  });

  it("lists fast idle actions by name and keeps a slow idle action's time", async () => {
    const { info } = silence();
    const { redis } = createRedis();
    let now = 1_000;
    const run = await startCronRun(redis, "posts_updater", () => now);
    const idle = () => ({ status: "idle" }) as const;
    await run.action("quiet", async () => undefined, idle);
    await run.action(
      "slow_idle",
      async () => {
        now += cronSlowStepMs;
      },
      idle,
    );
    await run.action("also_quiet", async () => undefined, idle);
    await run.action(
      "busy",
      async () => undefined,
      () => ({
        status: "acted",
        detail: "one",
      }),
    );
    await run.finish();
    const summary = summaryOf(info);
    expect(summary?.idle).toBe("quiet,also_quiet");
    expect(summary?.a_quiet).toBeUndefined();
    expect(summary?.a_slow_idle).toBe(`idle ${cronSlowStepMs}ms`);
    expect(summary?.a_busy).toBe("acted(one) 0ms");
  });

  it("prints a field too long for one diagnostic whole on detail lines", async () => {
    const { info } = silence();
    const { redis } = createRedis();
    const run = await startCronRun(redis, "posts_updater", () => 1);
    const steps = Array.from({ length: 30 }, (_, i) => `step_${i}:not_due`);
    await run.action(
      "long",
      async () => undefined,
      () => ({
        status: "acted",
        detail: steps.join(","),
      }),
    );
    await run.action(
      "short",
      async () => undefined,
      () => ({
        status: "acted",
        detail: "x",
      }),
    );
    await run.finish();
    const events = diagnosticEvents(info);
    const parts = events.filter((e) => e.event === "cron_run_summary_detail");
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.detail).join("")).toBe(
      `acted(${steps.join(",")}) 0ms`,
    );
    for (const part of parts) {
      expect(String(part.detail).length).toBeLessThanOrEqual(300);
      expect(part).toMatchObject({ phase: "long", parts: parts.length });
    }
    const summary = summaryOf(info);
    expect(String(summary?.a_long)).toMatch(
      new RegExp(
        `^acted\\(step_0:not_due,.* …\\(${parts.length} cron_run_summary_detail lines\\) 0ms$`,
      ),
    );
    expect(String(summary?.a_long).length).toBeLessThanOrEqual(300);
    expect(summary?.a_short).toBe("acted(x) 0ms");
  });

  it("prints no idle field when no action was idle", async () => {
    const { info } = silence();
    const { redis } = createRedis();
    const run = await startCronRun(redis, "posts_updater", () => 1);
    await run.action("ran", async () => undefined);
    await run.finish();
    expect(summaryOf(info)).not.toHaveProperty("idle");
  });

  it("prints a step line only for failed or slow steps", async () => {
    const { info } = silence();
    const { redis } = createRedis();
    let now = 1_000;
    const run = await startCronRun(redis, "posts_updater", () => now);
    await run.action("fast", async () => {
      now += 40;
    });
    run.skip("skipped", "permission_work_paused");
    await run.action("slow", async () => {
      now += cronSlowStepMs;
    });
    await run.action("broken", async () => {
      now += 5;
      throw new Error("boom");
    });
    const steps = info.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("[posts-updater] step="));
    expect(steps).toEqual([
      `[posts-updater] step=slow ran ${cronSlowStepMs}ms`,
      "[posts-updater] step=broken failed 5ms",
    ]);
  });

  it("counts a failure the action caught and reported, at warn with its reason", async () => {
    const { error, warn } = silence();
    const { redis } = createRedis();
    for (let i = 0; i < 2; i += 1) {
      const run = await startCronRun(redis, "job", () => 7);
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
    expect(failed).toHaveLength(2);
    expect(failed[1]).toMatchObject({ reason: "post:t3_abc" });
    const summaries = diagnosticEvents(warn).filter(
      (e) => e.event === "cron_run_summary",
    );
    expect(summaries[1]?.a_caught).toBe(
      `failed(x2 first recorded ${iso(7)}) 0ms`,
    );
  });
});
