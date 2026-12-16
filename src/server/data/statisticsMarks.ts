import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import {
  hourMs,
  markExpired,
  pendingMarksKey,
  retentionSeconds,
} from "./statisticsKeys";
import { bitmapBits, hash32 } from "./statisticsMath";

/** One bit to set. The offset is a hash, so no identity is stored. */
export type StatisticsMark = { key: string; offset: number };
type PendingMarks = { hour: number; marks: StatisticsMark[] };

/** Most leftover events one report finishes, to stay inside 30 seconds. */
const pendingLimit = 500;
const pendingPageSize = 100;
const pendingPageLimit = 50;
const applyBatchSize = 10;

export const statisticsMark = (
  key: string,
  identity: string,
): StatisticsMark => ({ key, offset: hash32(identity) % bitmapBits });

export const serializePendingMarks = (pending: PendingMarks): string =>
  JSON.stringify(pending);

function parsePendingMarks(value: string): PendingMarks | undefined {
  try {
    const { hour, marks } = JSON.parse(value) as PendingMarks;
    const valid =
      Number.isSafeInteger(hour) &&
      hour % hourMs === 0 &&
      marks.every(
        ({ key, offset }) =>
          typeof key === "string" &&
          key.startsWith("statistics:") &&
          Number.isInteger(offset) &&
          offset >= 0 &&
          offset < bitmapBits,
      );
    return valid ? { hour, marks } : undefined;
  } catch {
    // diagnostic-allow-silent: the caller drops the record and logs it.
    return undefined;
  }
}

/** Safe to repeat: setting a bit twice changes nothing. */
async function applyMarks(
  redis: RedisClient,
  marks: StatisticsMark[],
): Promise<void> {
  await Promise.all(
    marks.map(async ({ key, offset }) => {
      await redis.bitfield(key, "set", "u1", offset, 1);
      await redis.expire(key, retentionSeconds);
    }),
  );
}

/**
 * Sets the marks of an event whose counters and pending record just committed,
 * then removes the record. The event is already safe, so a failure is logged
 * and the next report finishes it in the event's own hour.
 */
export async function finishEventMarks(
  redis: RedisClient,
  field: string,
  marks: StatisticsMark[],
): Promise<void> {
  try {
    await applyMarks(redis, marks);
    await redis.hDel(pendingMarksKey, [field]);
  } catch (error) {
    logDiagnostic(
      "warn",
      "statistics_marks_deferred",
      { workflow: "statistics", phase: "event_marks" },
      error,
    );
  }
}

async function readPendingMarks(redis: RedisClient) {
  const found = new Map<string, string>();
  let cursor = 0;
  let pages = 0;
  do {
    const page = await redis.hScan(
      pendingMarksKey,
      cursor,
      undefined,
      pendingPageSize,
    );
    for (const { field, value } of page.fieldValues) found.set(field, value);
    cursor = page.cursor;
    pages += 1;
  } while (
    cursor !== 0 &&
    found.size <= pendingLimit &&
    pages < pendingPageLimit
  );
  return { entries: [...found], more: cursor !== 0 };
}

/**
 * Finishes events whose marks were interrupted, so a report never shows their
 * counters without their sessions. Throws when a mark can't be written or too
 * many are waiting. Finished records are removed, so a retry continues.
 */
export async function finishPendingMarks(
  redis: RedisClient,
  nowMs: number,
): Promise<void> {
  const { entries, more } = await readPendingMarks(redis);
  let dropped = 0;
  const batch = entries.slice(0, pendingLimit);
  for (let start = 0; start < batch.length; start += applyBatchSize) {
    const part = batch.slice(start, start + applyBatchSize);
    await Promise.all(
      part.map(async ([, value]) => {
        const pending = parsePendingMarks(value);
        if (!pending || markExpired(pending.hour, nowMs)) dropped += 1;
        else await applyMarks(redis, pending.marks);
      }),
    );
    await redis.hDel(
      pendingMarksKey,
      part.map(([field]) => field),
    );
  }
  if (batch.length > 0)
    logDiagnostic(dropped > 0 ? "warn" : "info", "statistics_marks_recovered", {
      workflow: "statistics",
      phase: "report",
      recovered: batch.length - dropped,
      dropped,
    });
  if (more || entries.length > batch.length)
    throw new Error("Too many statistics events are waiting to be finished.");
}
