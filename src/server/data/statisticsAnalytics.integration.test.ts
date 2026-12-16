import { createDevvitTest } from "@devvit/test/server/vitest";
import { redis } from "@devvit/web/server";
import { expect } from "vitest";
import {
  getStatisticsReport,
  recordStatisticsLoad,
} from "./statisticsAnalytics";
import { hourStart, pendingMarksKey, sessionKey } from "./statisticsKeys";
import { serializePendingMarks, statisticsMark } from "./statisticsMarks";

const test = createDevvitTest();

test("finishes an interrupted event through the installed Redis client", async () => {
  const nowMs = Date.now();
  const hour = hourStart(nowMs);
  await recordStatisticsLoad(redis, {
    eventId: "counted",
    postId: "t3_one",
    visitorIdentity: "first",
    appTrackedSubscribed: false,
    exposure: "join",
    nowMs,
  });
  expect(await redis.hLen(pendingMarksKey)).toBe(0);

  const mark = statisticsMark(sessionKey("join_click", hour), "interrupted");
  await redis.hSet(pendingMarksKey, {
    interrupted: serializePendingMarks({ hour, marks: [mark] }),
  });
  await getStatisticsReport(redis, "Example", 24, nowMs);
  expect(await redis.bitfield(mark.key, "get", "u1", mark.offset)).toEqual([1]);
  expect(await redis.hLen(pendingMarksKey)).toBe(0);
});
