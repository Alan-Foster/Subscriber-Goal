import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDiagnosticOnceKeys } from "../shared/diagnostics";
import type { LinkId, RedisClient } from "./types";
import { filterStoredStringList } from "./utils/runtimeValidation";
import { findPendingLegacyOnboardingWork } from "./core/onboardingLegacyState";
import { readGoalHealthPosts } from "./core/goalHealthInventory";

// Detection-only logging for stored-data readers: each case checks the reader
// returns what it returned before and that a malformed value now logs once.

let warn: { mock: { calls: unknown[][] } };
beforeEach(() => {
  resetDiagnosticOnceKeys();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetDiagnosticOnceKeys();
});

const lines = () => warn.mock.calls.map((call) => String(call[0]));

describe("filterStoredStringList", () => {
  it("keeps string entries, and logs dropped entries once", () => {
    const context = { workflow: "w", phase: "p" };
    expect(filterStoredStringList(["a", 1, "b"], context)).toEqual(["a", "b"]);
    expect(filterStoredStringList(["a", null], context)).toEqual(["a"]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(
      /persisted_record_shape_invalid.*"reason":"non_string_entries","dropped":1/,
    );
  });

  it("returns [] for a non-list and logs it, and is quiet for a clean list", () => {
    expect(filterStoredStringList({}, { workflow: "w", phase: "x" })).toEqual(
      [],
    );
    expect(
      filterStoredStringList(["a"], { workflow: "w", phase: "y" }),
    ).toEqual(["a"]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('"reason":"not_a_list"');
  });
});

describe("legacy onboarding state", () => {
  function redisWith(
    hashes: Record<string, Record<string, string>>,
    v1?: string,
  ): RedisClient {
    return {
      hGetAll: vi.fn(async (key: string) => ({ ...(hashes[key] ?? {}) })),
      get: vi.fn(async (key: string) =>
        key === "onboarding_subscriber_goal_v1" ? v1 : undefined,
      ),
    } as unknown as RedisClient;
  }

  it("still skips pending state with an unreadable armedAt, and logs the key once", async () => {
    const redis = redisWith({
      onboarding_subscriber_goal_v3_state: {
        status: "pending",
        armedAt: "soon",
      },
    });
    await expect(findPendingLegacyOnboardingWork(redis)).resolves.toBe(
      undefined,
    );
    await expect(findPendingLegacyOnboardingWork(redis)).resolves.toBe(
      undefined,
    );
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(
      /onboarding_legacy_state_invalid.*"stateKey":"onboarding_subscriber_goal_v3_state"/,
    );
  });

  it("still ignores a v1 record with an unknown status, and logs it", async () => {
    const redis = redisWith({}, JSON.stringify({ status: "mystery" }));
    await expect(findPendingLegacyOnboardingWork(redis)).resolves.toBe(
      undefined,
    );
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(
      /"phase":"legacy_v1_shape","legacyStatus":"mystery","armedAtValid":false/,
    );
  });
});

describe("goal health retirement tombstone", () => {
  it("still reports the post as retired without a time, and logs once", async () => {
    const id = "t3_retired" as LinkId;
    const redis = {
      hMGet: vi.fn(async (_key: string, fields: string[]) =>
        fields.map(() => null),
      ),
      mGet: vi.fn(async () => [JSON.stringify({ reason: "deleted" })]),
    } as unknown as RedisClient;

    const [post] = await readGoalHealthPosts(redis, [id]);
    expect(post).toMatchObject({ status: "retired", retiredAt: undefined });
    await readGoalHealthPosts(redis, [id]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(
      /"phase":"retirement_tombstone_decode","postId":"t3_retired"/,
    );
  });
});
