import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";
import { subscriberDailyStatsKey } from "../data/subscriberDailyStats";
import { diagnosticLines } from "../testing/diagnosticLines";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { resolveSubscriberCount } from "./subscriberCount";

const resolve = (redis: FakeRedisImpl, count: unknown) =>
  resolveSubscriberCount(redis as unknown as RedisClient, count, "post_view");

beforeEach(resetDiagnosticOnceKeys);
afterEach(() => vi.restoreAllMocks());

it("uses a real count without reading or logging anything", async () => {
  const redis = new FakeRedisImpl();
  const read = vi.spyOn(redis, "hGetAll");
  const warn = vi.spyOn(console, "warn");

  await expect(resolve(redis, 1)).resolves.toEqual({
    subscribers: 1,
    source: "current",
  });
  expect(read).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

it("logs an unknown count once per workflow", async () => {
  const redis = new FakeRedisImpl();
  await redis.hSet(subscriberDailyStatsKey, { latestSubscribers: "74" });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  for (const count of [0, undefined])
    await expect(resolve(redis, count)).resolves.toEqual({
      subscribers: 74,
      source: "last_known",
    });
  expect(diagnosticLines(warn, "subscriber_count_unknown")).toHaveLength(1);
});

it("logs a failed last-known read and still answers", async () => {
  const redis = new FakeRedisImpl();
  vi.spyOn(redis, "hGetAll").mockRejectedValue(new Error("unavailable"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await expect(resolve(redis, 0)).resolves.toEqual({
    subscribers: 0,
    source: "none",
  });
  expect(
    diagnosticLines(warn, "last_known_subscriber_count_failed"),
  ).toHaveLength(1);
});
