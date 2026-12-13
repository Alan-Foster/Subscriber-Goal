import { createDevvitTest } from "@devvit/test/server/vitest";
import { redis } from "@devvit/web/server";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";
import type { RedditClient, RedisClient } from "../types";
import {
  automaticGoalPrerequisiteRetriesKey,
  automaticGoalRetryGenerationsKey,
} from "../core/automaticGoalRetry";
import {
  autoCreateNextGoalDelayMs,
  autoCreateNextGoalExhaustedKey,
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalReconciliationExhaustedKey,
  autoCreateNextGoalRetryAttemptsKey,
  autoCreateNextGoalRetryDelayMs,
  cancelAutoCreateNextGoal,
  markAutoCreateNextGoalExhausted,
  markAutoCreateNextGoalReconciliationExhausted,
  recordAutoCreateNextGoalFailure,
  repairAutoCreateNextGoal,
  scheduleAutoCreateNextGoal,
} from "./autoCreateNextGoalSchedule";
import { checkCompletionStatus } from "./goalCompletionStatus";
import {
  getSubGoalData,
  postCompletedTimeSuffix,
  postGoalSuffix,
  subscriberGoalsKey,
} from "./subGoalStorage";

const test = createDevvitTest();
const client: RedisClient = redis;
const postId = "t3_source";
const nowMs = Date.UTC(2026, 11, 13, 12, 0, 0);

beforeEach(() => resetDiagnosticOnceKeys());
afterEach(() => vi.restoreAllMocks());

type WriteMethod = "hSet" | "hDel" | "zAdd" | "zRem";

// Fails the next call to `method`, whether it is made on the client directly
// or queued in a transaction, so the same test runs against both designs.
function failNextWrite(method: WriteMethod): void {
  vi.spyOn(redis, method).mockRejectedValueOnce(
    new Error("redis write failed"),
  );
  const watch = redis.watch.bind(redis);
  let failed = false;
  vi.spyOn(redis, "watch").mockImplementation(async (...keys: string[]) => {
    const tx = await watch(...keys);
    return new Proxy(tx, {
      get(target, property, receiver) {
        if (property === method && !failed) {
          failed = true;
          return () => Promise.reject(new Error("redis write failed"));
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  });
}

// Makes the next queued `method` vanish: EXEC succeeds without it, as when a
// command fails inside EXEC and Redis still runs the others.
function dropNextQueuedWrite(method: WriteMethod): void {
  const watch = redis.watch.bind(redis);
  let dropped = false;
  vi.spyOn(redis, "watch").mockImplementation(async (...keys: string[]) => {
    const tx = await watch(...keys);
    return new Proxy(tx, {
      get(target, property, receiver) {
        if (property === method && !dropped) {
          dropped = true;
          return () => Promise.resolve(target);
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  });
}

const generation = (field: string) =>
  redis.hGet(automaticGoalRetryGenerationsKey, field);

async function state() {
  return {
    queuedAt: await redis.zScore(autoCreateNextGoalQueueKey, postId),
    attempts: await redis.hGet(autoCreateNextGoalRetryAttemptsKey, postId),
    exhausted: await redis.hGet(autoCreateNextGoalExhaustedKey, postId),
    reconciliationExhausted: await redis.hGet(
      autoCreateNextGoalReconciliationExhaustedKey,
      postId,
    ),
    prerequisite: await redis.hGet(
      automaticGoalPrerequisiteRetriesKey,
      `auto-next:${postId}`,
    ),
  };
}

async function seedRetrying(): Promise<void> {
  await redis.zAdd(autoCreateNextGoalQueueKey, {
    member: postId,
    score: nowMs,
  });
  await redis.hSet(autoCreateNextGoalRetryAttemptsKey, { [postId]: "2" });
  await redis.hSet(automaticGoalPrerequisiteRetriesKey, {
    [`auto-next:${postId}`]: "1",
  });
}

const warnLines = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((call) => String(call[0]));

test("writes every AutoGoal state change for a source (positive control)", async () => {
  await seedRetrying();
  await markAutoCreateNextGoalExhausted(client, postId, 6);
  expect(await state()).toMatchObject({
    queuedAt: undefined,
    exhausted: "6",
  });
  await scheduleAutoCreateNextGoal(client, postId, nowMs);
  expect(await state()).toEqual({
    queuedAt: nowMs + autoCreateNextGoalDelayMs,
    attempts: undefined,
    exhausted: undefined,
    reconciliationExhausted: undefined,
    prerequisite: undefined,
  });
});

test.each([
  [
    "marking a source exhausted",
    "hSet" as const,
    () => markAutoCreateNextGoalExhausted(client, postId, 6),
  ],
  [
    "marking reconciliation exhausted",
    "hSet" as const,
    () => markAutoCreateNextGoalReconciliationExhausted(client, postId, "op-1"),
  ],
  [
    "cancelling a source",
    "hDel" as const,
    () => cancelAutoCreateNextGoal(client, postId),
  ],
  [
    "scheduling a source",
    "zAdd" as const,
    () => scheduleAutoCreateNextGoal(client, postId, nowMs),
  ],
])(
  "leaves no partial state when one write fails while %s (R-S7-04)",
  async (_case, method, change) => {
    await seedRetrying();
    const before = await state();
    failNextWrite(method);

    await expect(change()).rejects.toThrow("redis write failed");

    vi.restoreAllMocks();
    expect(await state()).toEqual(before);
  },
);

async function seedReconciliationExhausted(): Promise<void> {
  await redis.hSet("subscriber_goal_creation_v1:op-1", {
    status: "submitting",
    submissionMarker: "marker",
    subredditId: "t5_test",
    subredditName: "test",
    reconciliationStatus: "exhausted",
  });
  await redis.hSet(autoCreateNextGoalReconciliationExhaustedKey, {
    [postId]: "op-1",
  });
}

test("re-arms reconciliation by re-queuing and clearing its marker together (positive control)", async () => {
  await seedReconciliationExhausted();
  await expect(
    repairAutoCreateNextGoal(client, postId, nowMs, nowMs, true),
  ).resolves.toMatchObject({ status: "scheduled" });
  expect(await state()).toMatchObject({
    queuedAt: nowMs + autoCreateNextGoalDelayMs,
    reconciliationExhausted: undefined,
  });
});

test("leaves no partial state when re-queuing a re-armed reconciliation fails (R-S7-04)", async () => {
  await seedReconciliationExhausted();
  failNextWrite("zAdd");

  await expect(
    repairAutoCreateNextGoal(client, postId, nowMs, nowMs, true),
  ).rejects.toThrow("redis write failed");

  vi.restoreAllMocks();
  expect(await state()).toMatchObject({
    queuedAt: undefined,
    reconciliationExhausted: "op-1",
  });
});

test("replaying a schedule or cancel leaves the same state", async () => {
  await seedRetrying();
  await scheduleAutoCreateNextGoal(client, postId, nowMs);
  const once = await state();
  await scheduleAutoCreateNextGoal(client, postId, nowMs);
  expect(await state()).toEqual(once);
  await cancelAutoCreateNextGoal(client, postId);
  await cancelAutoCreateNextGoal(client, postId);
  expect(await state()).toEqual({
    queuedAt: undefined,
    attempts: undefined,
    exhausted: undefined,
    reconciliationExhausted: undefined,
    prerequisite: undefined,
  });
});

const lastRetry = autoCreateNextGoalRetryDelayMs.length;

test.each(["abc", "-3", "2.5", "", "007"])(
  "counts a corrupt failure counter (%s) as the last retry instead of restarting or throwing (R-S9-15)",
  async (corrupt) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await redis.hSet(autoCreateNextGoalRetryAttemptsKey, { [postId]: corrupt });

    await expect(
      recordAutoCreateNextGoalFailure(client, postId, nowMs),
    ).resolves.toEqual({
      failureCount: lastRetry,
      retryAt: nowMs + autoCreateNextGoalRetryDelayMs[lastRetry - 1]!,
    });
    await expect(
      recordAutoCreateNextGoalFailure(client, postId, nowMs),
    ).resolves.toEqual({ failureCount: lastRetry + 1, retryAt: null });

    expect(
      warnLines(warn).filter((line) =>
        line.includes('"phase":"auto_goal_failure_count"'),
      ),
    ).toHaveLength(1);
  },
);

test("repair keeps a corrupt counter's retry window instead of starting over (R-S9-15)", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await redis.hSet(autoCreateNextGoalRetryAttemptsKey, { [postId]: "abc" });

  await expect(
    repairAutoCreateNextGoal(client, postId, nowMs - 1000, nowMs),
  ).resolves.toEqual({
    status: "retrying",
    runAt: nowMs + autoCreateNextGoalRetryDelayMs[lastRetry - 1]!,
    failureCount: lastRetry,
  });
  expect(
    warnLines(warn).some((line) =>
      line.includes('"phase":"auto_goal_failure_count"'),
    ),
  ).toBe(true);
});

const reddit = {
  getCurrentSubreddit: async () => ({ numberOfSubscribers: 10 }),
} as unknown as RedditClient;

test("completes a usable goal (positive control)", async () => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  await redis.hSet(subscriberGoalsKey, { [`${postId}${postGoalSuffix}`]: "5" });
  const completedTime = await checkCompletionStatus(reddit, client, postId, {
    scheduleMilestoneNotification: vi.fn().mockResolvedValue("suppressed"),
    scheduleAutomaticSuccessor: false,
    automaticSuccessorSuppression: "auto_goal_reconciliation",
  });
  expect(completedTime).toBeGreaterThan(0);
});

test("never completes a goal that is unusable when re-read under the lease (R-S9-12)", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await redis.hSet(subscriberGoalsKey, {
    [`${postId}${postGoalSuffix}`]: "abc",
  });

  await expect(
    checkCompletionStatus(reddit, client, postId, {
      scheduleMilestoneNotification: vi.fn().mockResolvedValue("suppressed"),
    }),
  ).resolves.toBe(0);

  expect(
    await redis.hGet(subscriberGoalsKey, `${postId}${postCompletedTimeSuffix}`),
  ).toBeUndefined();
  expect(
    warnLines(warn).some(
      (line) =>
        line.includes('"event":"goal_completion_skipped"') &&
        line.includes('"reason":"goal_unusable"'),
    ),
  ).toBe(true);
});

test.each([
  ["abc", 1],
  ["-5", 1],
  ["0", 0],
  ["", 0],
])(
  "detects a stored goal of %j that can't be parsed, once per post (R-W5-17)",
  async (stored, expectedLines) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await redis.hSet(subscriberGoalsKey, {
      [`${postId}${postGoalSuffix}`]: stored,
    });

    await getSubGoalData(client, postId);
    await getSubGoalData(client, postId);

    expect(
      warnLines(warn).filter((line) => line.includes('"phase":"goal_parse"')),
    ).toHaveLength(expectedLines);
  },
);

test.each([
  ["exhaustion", () => markAutoCreateNextGoalExhausted(client, postId, 6)],
  [
    "reconciliation exhaustion",
    () => markAutoCreateNextGoalReconciliationExhausted(client, postId, "op-1"),
  ],
])(
  "keeps the due entry when the %s record doesn't persist inside EXEC",
  async (_case, mark) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await seedRetrying();
    dropNextQueuedWrite("hSet");

    await expect(mark()).rejects.toThrow("not confirmed");

    vi.restoreAllMocks();
    expect(await state()).toMatchObject({
      queuedAt: nowMs,
      exhausted: undefined,
      reconciliationExhausted: undefined,
    });
    expect(
      warnLines(warn).some((line) =>
        line.includes('"event":"auto_goal_state_unconfirmed"'),
      ),
    ).toBe(true);
  },
);

test("a failed ordinary re-arm changes nothing and replays once", async () => {
  await redis.hSet(autoCreateNextGoalExhaustedKey, { [postId]: "6" });
  await redis.hSet(autoCreateNextGoalRetryAttemptsKey, { [postId]: "6" });
  await redis.hSet(automaticGoalRetryGenerationsKey, {
    [`auto-next:${postId}`]: "2",
  });
  failNextWrite("zAdd");

  await expect(
    repairAutoCreateNextGoal(client, postId, nowMs, nowMs, true),
  ).rejects.toThrow("redis write failed");

  vi.restoreAllMocks();
  expect(await state()).toMatchObject({
    queuedAt: undefined,
    attempts: "6",
    exhausted: "6",
  });
  expect(await generation(`auto-next:${postId}`)).toBe("2");

  await expect(
    repairAutoCreateNextGoal(client, postId, nowMs, nowMs, true),
  ).resolves.toMatchObject({ status: "scheduled" });
  expect(await state()).toMatchObject({
    queuedAt: nowMs + autoCreateNextGoalDelayMs,
    attempts: undefined,
    exhausted: undefined,
  });
  expect(await generation(`auto-next:${postId}`)).toBe("3");
});

test("a failed reconciliation re-arm leaves the operation exhausted and replays once", async () => {
  await seedReconciliationExhausted();
  failNextWrite("zAdd");

  await expect(
    repairAutoCreateNextGoal(client, postId, nowMs, nowMs, true),
  ).rejects.toThrow("redis write failed");

  vi.restoreAllMocks();
  expect(
    await redis.hGet(
      "subscriber_goal_creation_v1:op-1",
      "reconciliationStatus",
    ),
  ).toBe("exhausted");
  expect(await generation("op-1")).toBeUndefined();

  await repairAutoCreateNextGoal(client, postId, nowMs, nowMs, true);
  expect(
    await redis.hGet(
      "subscriber_goal_creation_v1:op-1",
      "reconciliationStatus",
    ),
  ).toBe("pending");
  expect(await generation("op-1")).toBe("1");
});

test("saves a failure count only with its next due score, and replays after a failed write", async () => {
  await redis.hSet(autoCreateNextGoalRetryAttemptsKey, { [postId]: "3" });
  await redis.zAdd(autoCreateNextGoalQueueKey, {
    member: postId,
    score: nowMs,
  });
  failNextWrite("zAdd");

  await expect(
    recordAutoCreateNextGoalFailure(client, postId, nowMs),
  ).rejects.toThrow("redis write failed");

  vi.restoreAllMocks();
  expect(await state()).toMatchObject({ queuedAt: nowMs, attempts: "3" });

  await expect(
    recordAutoCreateNextGoalFailure(client, postId, nowMs),
  ).resolves.toEqual({
    failureCount: 4,
    retryAt: nowMs + autoCreateNextGoalRetryDelayMs[3],
  });
  expect(await state()).toMatchObject({
    queuedAt: nowMs + autoCreateNextGoalRetryDelayMs[3],
    attempts: "4",
  });
});
