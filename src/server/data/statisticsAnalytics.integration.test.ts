import { createDevvitTest } from "@devvit/test/server/vitest";
import { redis } from "@devvit/web/server";
import { expect } from "vitest";
import { recordStatisticsLoad } from "./statisticsAnalytics";
import {
  bitmapBits,
  bitCount,
  hash32,
  readStatisticsBitmap,
} from "./statisticsMath";
import {
  hourStart,
  markSlotsKey,
  sessionKey,
  sessionMember,
} from "./statisticsKeys";

const test = createDevvitTest();

test("commits new sessions alongside packed legacy marks without recounting them", async () => {
  const nowMs = Date.now();
  const key = sessionKey("all", hourStart(nowMs));
  const postId = "t3_one";
  const slot = (visitor: string) =>
    hash32(sessionMember(visitor, postId)) % bitmapBits;
  await redis.bitfield(key, "set", "u1", slot("returning"), 1);
  await redis.bitfield(key, "set", "u1", slot("legacy"), 1);
  for (const visitorIdentity of ["returning", "new"]) {
    await recordStatisticsLoad(redis, {
      eventId: visitorIdentity,
      postId,
      visitorIdentity,
      appTrackedSubscribed: false,
      exposure: "join",
      nowMs,
    });
  }
  const raw = await redis.getBuffer(key);
  const [slots] = await redis.mGet([markSlotsKey(key)]);
  expect(bitCount(readStatisticsBitmap(raw, slots!))).toBe(3);
  expect(bitCount(readStatisticsBitmap(undefined, slots!))).toBe(2);
  expect(await redis.bitfield(key, "get", "u1", slot("legacy"))).toEqual([1]);
});
