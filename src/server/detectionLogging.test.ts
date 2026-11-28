import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  logDiagnosticOnce,
  resetDiagnosticOnceKeys,
} from "../shared/diagnostics";
import type { RedisClient } from "./types";
import {
  getSourcePostDeletionIntent,
  sourcePostDeletionIntentsKey,
} from "./data/sourcePostDeletion";
import {
  crosspostDeletionMarkersKey,
  getCrosspostDeletionMarker,
} from "./data/crosspostData";
import {
  getSubGoalData,
  postCompletedTimeSuffix,
  postGoalSuffix,
  subscriberGoalsKey,
} from "./data/subGoalData";
import { getPendingSubscriberTracking } from "./data/subscriberTracking";
import {
  subscriberTrackingPendingByOperationKey,
  subscriberTrackingPendingByUserKey,
} from "./data/subscriberTrackingKeys";
import { getOnboardingSubscriberGoalState } from "./core/onboardingSubscriberGoal";
import { onboardingSubscriberGoalStateKey } from "./core/onboardingState";

// Detection-only logging (silent-error audit): each case checks that the
// function returns exactly what it returned before, and that the new
// diagnostic is emitted once.

function createRedis(hashes: Record<string, Record<string, string>>) {
  return {
    hGet: vi.fn(async (key: string, field: string) => hashes[key]?.[field]),
    hGetAll: vi.fn(async (key: string) => ({ ...(hashes[key] ?? {}) })),
    hMGet: vi.fn(async (key: string, fields: string[]) =>
      fields.map((field) => hashes[key]?.[field] ?? null),
    ),
  } as unknown as RedisClient;
}

const events = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map(
    (call) =>
      JSON.parse(String(call[0]).replace("[diagnostic] ", "")) as Record<
        string,
        unknown
      >,
  );

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetDiagnosticOnceKeys();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("logDiagnosticOnce", () => {
  it("logs a key once per process and again after a reset", () => {
    expect(logDiagnosticOnce("k", "warn", "e", { workflow: "w" })).toBe(true);
    expect(logDiagnosticOnce("k", "warn", "e", { workflow: "w" })).toBe(false);
    expect(logDiagnosticOnce("other", "warn", "e", { workflow: "w" })).toBe(
      true,
    );
    resetDiagnosticOnceKeys();
    expect(logDiagnosticOnce("k", "warn", "e", { workflow: "w" })).toBe(true);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("at capacity forgets only the oldest key, so recent keys stay quiet", () => {
    resetDiagnosticOnceKeys();
    for (let i = 0; i < 500; i++) {
      logDiagnosticOnce(`k${i}`, "warn", "e", { workflow: "w" });
    }
    // The 501st key evicts k0 only.
    expect(logDiagnosticOnce("k500", "warn", "e", { workflow: "w" })).toBe(
      true,
    );
    expect(logDiagnosticOnce("k1", "warn", "e", { workflow: "w" })).toBe(false);
    expect(logDiagnosticOnce("k499", "warn", "e", { workflow: "w" })).toBe(
      false,
    );
    expect(logDiagnosticOnce("k0", "warn", "e", { workflow: "w" })).toBe(true);
    resetDiagnosticOnceKeys();
  });
});

describe("stored records with the wrong shape (R-S9-16)", () => {
  it("source-post deletion intent: still undefined, logged once", async () => {
    const redis = createRedis({
      [sourcePostDeletionIntentsKey]: {
        i1: JSON.stringify({ id: "i1", postId: "t3_a", status: "bogus" }),
      },
    });
    await expect(getSourcePostDeletionIntent(redis, "i1")).resolves.toBe(
      undefined,
    );
    await expect(getSourcePostDeletionIntent(redis, "i1")).resolves.toBe(
      undefined,
    );
    expect(events(warn)).toEqual([
      expect.objectContaining({
        event: "persisted_record_shape_invalid",
        phase: "intent_decode",
        postId: "t3_a",
        record: "R-S9-16",
      }),
    ]);
  });

  it("crosspost deletion marker: still undefined, logged once", async () => {
    const redis = createRedis({
      [crosspostDeletionMarkersKey]: {
        t3_a: JSON.stringify({ sourcePostId: "t3_a" }),
      },
    });
    await expect(getCrosspostDeletionMarker(redis, "t3_a")).resolves.toBe(
      undefined,
    );
    expect(events(warn)).toEqual([
      expect.objectContaining({
        phase: "deletion_marker_decode",
        record: "R-S9-16",
      }),
    ]);
  });

  it("pending subscriber tracking: still undefined, logged without user data", async () => {
    const redis = createRedis({
      [subscriberTrackingPendingByUserKey]: { t2_user: "op1" },
      [subscriberTrackingPendingByOperationKey]: {
        op1: JSON.stringify({ operationId: "op1", userId: "t2_user" }),
      },
    });
    await expect(
      getPendingSubscriberTracking(redis, "t2_user"),
    ).resolves.toBeUndefined();
    const [event] = events(warn);
    expect(event).toMatchObject({
      phase: "pending_decode",
      record: "R-S9-16",
    });
    expect(JSON.stringify(event)).not.toContain("t2_user");
  });

  it("valid records log nothing", async () => {
    const redis = createRedis({ [sourcePostDeletionIntentsKey]: {} });
    await expect(
      getSourcePostDeletionIntent(redis, "missing"),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("corrupt completedTime (R-S9-15)", () => {
  it("still returns the parsed value (NaN) and logs once per post", async () => {
    const redis = createRedis({
      [subscriberGoalsKey]: {
        [`t3_a${postGoalSuffix}`]: "100",
        [`t3_a${postCompletedTimeSuffix}`]: "not-a-number",
      },
    });
    const first = await getSubGoalData(redis, "t3_a");
    const second = await getSubGoalData(redis, "t3_a");
    expect(first.completedTime).toBeNaN();
    expect(second.completedTime).toBeNaN();
    expect(
      events(warn).filter((e) => e.phase === "completed_time_parse"),
    ).toEqual([
      expect.objectContaining({
        event: "stored_state_conflict",
        postId: "t3_a",
        record: "R-S9-15",
      }),
    ]);
  });

  it("a valid or missing completedTime logs nothing", async () => {
    const redis = createRedis({
      [subscriberGoalsKey]: {
        [`t3_b${postGoalSuffix}`]: "100",
        [`t3_b${postCompletedTimeSuffix}`]: "1700000000000",
      },
    });
    expect((await getSubGoalData(redis, "t3_b")).completedTime).toBe(
      1700000000000,
    );
    expect((await getSubGoalData(redis, "t3_c")).completedTime).toBe(0);
    expect(
      events(warn).filter((e) => e.phase === "completed_time_parse"),
    ).toEqual([]);
  });
});

describe("unparseable onboarding state (R-W5-02)", () => {
  it("still returns undefined and logs once when the hash has goal fields", async () => {
    const redis = createRedis({
      [onboardingSubscriberGoalStateKey]: { status: "weird", version: "old" },
    });
    await expect(getOnboardingSubscriberGoalState(redis)).resolves.toBe(
      undefined,
    );
    await expect(getOnboardingSubscriberGoalState(redis)).resolves.toBe(
      undefined,
    );
    expect(events(warn)).toEqual([
      expect.objectContaining({
        event: "stored_state_conflict",
        phase: "state_parse",
        stateStatus: "weird",
        record: "R-W5-02",
      }),
    ]);
  });

  it("an empty state hash (no onboarding yet) logs nothing", async () => {
    const redis = createRedis({});
    await expect(
      getOnboardingSubscriberGoalState(redis),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});
