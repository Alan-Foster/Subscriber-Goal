import { afterEach, describe, expect, it, vi } from "vitest";
import { updatesKey } from "../data/updaterData";
import type { RedisClient } from "../types";
import { getPostUpdateRecheckKey } from "../utils/postStatus";
import { retiredSubscriberGoalKeyPrefix } from "../core/postRetirement";
import {
  postUpdatePauseWindowMs,
  recordPostEditFailure,
  resumePausedGoalUpdate,
} from "./postUpdateFailures";

const postId = "t3_paused";
const failureKey = `post_update_failures_v1:${postId}`;
const recheckKey = getPostUpdateRecheckKey(postId);
const minute = 60_000;
const day = 24 * 60 * minute;

class MemoryRedis {
  values = new Map<string, string>();
  expirations = new Map<string, Date | undefined>();
  queue = new Map<string, number>();
  failSetOnce: string | undefined;
  versions = new Map<string, number>();
  /** Runs once, just before the next queue write (or its transaction). */
  beforeQueueWrite: (() => Promise<void>) | undefined;
  private inExec = false;
  private bump(key: string) {
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
  }
  private async runQueueHook() {
    const hook = this.beforeQueueWrite;
    this.beforeQueueWrite = undefined;
    await hook?.();
  }
  async watch(...keys: string[]) {
    const seen = keys.map((key) => this.versions.get(key) ?? 0);
    const ops: Array<() => Promise<unknown>> = [];
    let writesQueue = false;
    return {
      multi: async () => undefined,
      unwatch: async () => undefined,
      discard: async () => undefined,
      zAdd: async (
        key: string,
        ...members: { member: string; score: number }[]
      ) => {
        writesQueue = true;
        ops.push(() => this.zAdd(key, ...members));
      },
      del: async (key: string) => {
        ops.push(() => this.del(key));
      },
      exec: async () => {
        if (writesQueue) await this.runQueueHook();
        // Devvit 0.15.7 throws on a WATCH conflict instead of returning [].
        if (keys.some((key, i) => (this.versions.get(key) ?? 0) !== seen[i]))
          throw new Error("2 UNKNOWN: redis: transaction failed");
        this.inExec = true;
        try {
          const results: unknown[] = [];
          for (const op of ops) results.push(await op());
          return results;
        } finally {
          this.inExec = false;
        }
      },
    };
  }

  async get(key: string) {
    return this.values.get(key);
  }
  async set(key: string, value: string, options?: { expiration?: Date }) {
    if (this.failSetOnce === key) {
      this.failSetOnce = undefined;
      throw new Error("13 INTERNAL: upstream unavailable");
    }
    this.values.set(key, value);
    this.expirations.set(key, options?.expiration);
    this.bump(key);
  }
  async del(key: string) {
    this.values.delete(key);
    this.bump(key);
  }
  async zAdd(key: string, ...members: { member: string; score: number }[]) {
    if (!this.inExec) await this.runQueueHook();
    if (key !== updatesKey) throw new Error(`unexpected zAdd ${key}`);
    for (const { member, score } of members) this.queue.set(member, score);
  }
}

function setup() {
  let clock = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const logs: string[] = [];
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
  }
  const memory = new MemoryRedis();
  return {
    memory,
    redis: memory as unknown as RedisClient,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    logs: (event: string) => logs.filter((line) => line.includes(`"${event}"`)),
    streak: () =>
      JSON.parse(memory.values.get(failureKey) ?? "null") as {
        count: number;
        firstFailedMs: number;
        exhaustedMs?: number;
      } | null,
  };
}

/** Fails once per due recheck until `untilMs`, as the posts-updater would. */
async function failUntil(
  fixture: ReturnType<typeof setup>,
  untilMs: number,
): Promise<void> {
  while (fixture.now() < untilMs) {
    await recordPostEditFailure(fixture.redis, postId);
    const next = Number(fixture.memory.values.get(recheckKey));
    fixture.advance(Math.max(next - fixture.now(), minute));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("post update pause cap (D13, #346)", () => {
  it("exhausts the pause 30 days after the first failure and logs it once", async () => {
    const fixture = setup();
    const firstFailedMs = fixture.now();
    await failUntil(fixture, firstFailedMs + postUpdatePauseWindowMs);
    expect(fixture.streak()?.exhaustedMs).toBeUndefined();

    await recordPostEditFailure(fixture.redis, postId);
    const exhausted = fixture.streak();
    expect(exhausted).toMatchObject({
      firstFailedMs,
      exhaustedMs: fixture.now(),
    });
    expect(fixture.logs("scheduler_post_update_pause_exhausted")).toHaveLength(
      1,
    );
    expect(fixture.logs("scheduler_post_update_pause_exhausted")[0]).toContain(
      `"firstFailedMs":${firstFailedMs}`,
    );
    // Rechecks stop for a whole window; the keys still expire.
    const nextRunAt = fixture.now() + postUpdatePauseWindowMs;
    expect(fixture.memory.values.get(recheckKey)).toBe(String(nextRunAt));
    expect(fixture.memory.expirations.get(recheckKey)).toEqual(
      new Date(nextRunAt),
    );
    expect(fixture.memory.expirations.get(failureKey)).toEqual(
      new Date(nextRunAt + 7 * day),
    );

    // The next window's recheck counts but does not log exhaustion again.
    fixture.advance(postUpdatePauseWindowMs);
    await recordPostEditFailure(fixture.redis, postId);
    expect(fixture.streak()).toMatchObject({
      count: (exhausted?.count ?? 0) + 1,
      exhaustedMs: exhausted?.exhaustedMs,
    });
    expect(fixture.logs("scheduler_post_update_pause_exhausted")).toHaveLength(
      1,
    );
  });

  it("counts a replayed failure once while the recheck is not due", async () => {
    const fixture = setup();
    await recordPostEditFailure(fixture.redis, postId);
    await recordPostEditFailure(fixture.redis, postId);
    expect(fixture.streak()?.count).toBe(1);
  });

  it("counts two concurrent failures once", async () => {
    const fixture = setup();
    await Promise.all([
      recordPostEditFailure(fixture.redis, postId),
      recordPostEditFailure(fixture.redis, postId),
    ]);
    // Both runs read no streak, so both write count 1: never double-counted.
    expect(fixture.streak()?.count).toBe(1);
  });

  it("logs a failed write partway and records the failure on the retry", async () => {
    const fixture = setup();
    fixture.memory.failSetOnce = recheckKey;
    await recordPostEditFailure(fixture.redis, postId);
    expect(fixture.logs("scheduler_post_update_backoff_failed")).toHaveLength(
      1,
    );
    expect(fixture.memory.values.has(recheckKey)).toBe(false);

    fixture.advance(minute);
    await recordPostEditFailure(fixture.redis, postId);
    expect(fixture.streak()?.count).toBe(2);
    expect(fixture.memory.values.has(recheckKey)).toBe(true);
  });

  it("reads a streak written before #346 as not exhausted", async () => {
    const fixture = setup();
    fixture.memory.values.set(
      failureKey,
      JSON.stringify({ count: 3, firstFailedMs: fixture.now() }),
    );
    await recordPostEditFailure(fixture.redis, postId);
    expect(fixture.streak()).toEqual({
      count: 4,
      firstFailedMs: fixture.now(),
    });
  });
});

describe("resuming a paused goal on approvelink (D13, #346)", () => {
  it("clears the pause and re-queues the update, even after exhaustion", async () => {
    const fixture = setup();
    fixture.memory.values.set(
      failureKey,
      JSON.stringify({ count: 40, firstFailedMs: 1, exhaustedMs: 2 }),
    );
    fixture.memory.values.set(recheckKey, String(fixture.now() + day));

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.values.has(failureKey)).toBe(false);
    expect(fixture.memory.values.has(recheckKey)).toBe(false);
    expect(fixture.memory.queue.has(postId)).toBe(true);
    expect(fixture.logs("subscriber_goal_update_resumed")).toHaveLength(1);
  });

  it("only clears the recheck when the goal was not paused", async () => {
    const fixture = setup();
    fixture.memory.values.set(recheckKey, String(fixture.now() + day));
    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");
    expect(fixture.memory.values.has(recheckKey)).toBe(false);
    expect(fixture.memory.queue.size).toBe(0);
  });

  it("does not re-queue a retired post", async () => {
    const fixture = setup();
    fixture.memory.values.set(
      failureKey,
      JSON.stringify({ count: 1, firstFailedMs: 1 }),
    );
    fixture.memory.values.set(
      `${retiredSubscriberGoalKeyPrefix}:${postId}`,
      "{}",
    );
    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");
    expect(fixture.memory.queue.size).toBe(0);
    expect(fixture.logs("subscriber_goal_update_resume_skipped")).toHaveLength(
      1,
    );
  });

  const pause = (fixture: ReturnType<typeof setup>) => {
    fixture.memory.values.set(
      failureKey,
      JSON.stringify({ count: 3, firstFailedMs: 1 }),
    );
    fixture.memory.values.set(recheckKey, String(fixture.now() + day));
  };

  it("keeps the pause when re-queuing fails, so the next approval resumes it (#395)", async () => {
    const fixture = setup();
    pause(fixture);
    vi.spyOn(fixture.memory, "zAdd").mockRejectedValueOnce(
      new Error("13 INTERNAL: upstream unavailable"),
    );

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.queue.has(postId)).toBe(false);
    expect(fixture.memory.values.has(failureKey)).toBe(true);
    // A paused post normally stays queued; with the gate gone it updates.
    expect(fixture.memory.values.has(recheckKey)).toBe(false);
    expect(
      fixture.logs("subscriber_goal_update_recheck_clear_failed")[0],
    ).toContain('"phase":"queue_update"');

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.queue.has(postId)).toBe(true);
    expect(fixture.memory.values.has(failureKey)).toBe(false);
    expect(fixture.memory.values.has(recheckKey)).toBe(false);
    expect(fixture.logs("subscriber_goal_update_resumed")).toHaveLength(1);
  });

  it("keeps the pause when clearing the recheck fails (#395)", async () => {
    const fixture = setup();
    pause(fixture);
    vi.spyOn(fixture.memory, "del").mockRejectedValueOnce(
      new Error("13 INTERNAL: upstream unavailable"),
    );

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.values.has(failureKey)).toBe(true);
    expect(
      fixture.logs("subscriber_goal_update_recheck_clear_failed")[0],
    ).toContain('"phase":"clear_recheck"');

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.queue.has(postId)).toBe(true);
    expect(fixture.memory.values.has(failureKey)).toBe(false);
    expect(fixture.memory.values.has(recheckKey)).toBe(false);
  });

  it("resumes once when the approval is replayed (#395)", async () => {
    const fixture = setup();
    pause(fixture);

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");
    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.queue.has(postId)).toBe(true);
    expect(fixture.memory.values.has(failureKey)).toBe(false);
    expect(fixture.logs("subscriber_goal_update_resumed")).toHaveLength(1);
    expect(fixture.logs("subscriber_goal_update_recheck_clear_failed")).toEqual(
      [],
    );
  });

  it("resumes the post when two approvals run at once (#395)", async () => {
    const fixture = setup();
    pause(fixture);

    await Promise.all([
      resumePausedGoalUpdate(fixture.redis, postId, "approvelink"),
      resumePausedGoalUpdate(fixture.redis, postId, "approvelink"),
    ]);

    expect(fixture.memory.queue.has(postId)).toBe(true);
    expect(fixture.memory.values.has(failureKey)).toBe(false);
    expect(fixture.memory.values.has(recheckKey)).toBe(false);
    expect(fixture.logs("subscriber_goal_update_recheck_clear_failed")).toEqual(
      [],
    );
  });

  it("clears a retired post's pause without queuing it (#395)", async () => {
    const fixture = setup();
    pause(fixture);
    fixture.memory.values.set(
      `${retiredSubscriberGoalKeyPrefix}:${postId}`,
      "{}",
    );

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.queue.size).toBe(0);
    expect(fixture.memory.values.has(failureKey)).toBe(false);
    expect(fixture.memory.values.has(recheckKey)).toBe(false);
  });

  it("keeps an edit failure recorded while the approval re-queues the post (#395)", async () => {
    const fixture = setup();
    pause(fixture);
    fixture.memory.beforeQueueWrite = async () => {
      fixture.memory.values.delete(recheckKey);
      await recordPostEditFailure(fixture.redis, postId);
    };

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.queue.has(postId)).toBe(true);
    expect(fixture.streak()?.count).toBe(4);
    expect(fixture.memory.values.has(recheckKey)).toBe(true);
    expect(
      fixture.logs("subscriber_goal_update_resume_streak_kept"),
    ).toHaveLength(1);
  });

  it("does not re-queue a post retired while the approval queues it (#395)", async () => {
    const fixture = setup();
    pause(fixture);
    fixture.memory.queue.set(postId, 1);
    // Retirement writes its marker, then removes the queue entry.
    fixture.memory.beforeQueueWrite = async () => {
      await fixture.memory.set(
        `${retiredSubscriberGoalKeyPrefix}:${postId}`,
        "{}",
      );
      fixture.memory.queue.delete(postId);
    };

    await resumePausedGoalUpdate(fixture.redis, postId, "approvelink");

    expect(fixture.memory.queue.has(postId)).toBe(false);
    expect(fixture.memory.values.has(failureKey)).toBe(false);
    expect(fixture.logs("subscriber_goal_update_resume_skipped")).toHaveLength(
      1,
    );
  });

  it("logs a failed resume and leaves it for the next approval", async () => {
    const fixture = setup();
    vi.spyOn(fixture.memory, "get").mockRejectedValueOnce(
      new Error("transaction not found"),
    );
    await expect(
      resumePausedGoalUpdate(fixture.redis, postId, "approvelink"),
    ).resolves.toBeUndefined();
    expect(
      fixture.logs("subscriber_goal_update_recheck_clear_failed"),
    ).toHaveLength(1);
  });
});
