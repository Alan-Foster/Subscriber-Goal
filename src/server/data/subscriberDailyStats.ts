import type { RedisClient } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";

export const subscriberDailyStatsKey = "subscriber_daily_stats_v1";
export const subscriberDailyStatsVersion = "subscriber_daily_stats_v2";

const baselineField = (utcDayStartMs: number): string =>
  `baseline:${utcDayStartMs}`;
const recoveredBaselineField = (utcDayStartMs: number): string =>
  `recoveredBaseline:${utcDayStartMs}`;
// Used when both fields above are unusable: an older version could store a 0 in
// the recovery field (#541).
const repairedBaselineField = (utcDayStartMs: number): string =>
  `repairedBaseline:${utcDayStartMs}`;
/** The day's baseline fields. The first one holding a usable count wins. */
const baselineFields = (utcDayStartMs: number): string[] => [
  baselineField(utcDayStartMs),
  recoveredBaselineField(utcDayStartMs),
  repairedBaselineField(utcDayStartMs),
];
const latestField = (utcDayStartMs: number): string =>
  `latest:${utcDayStartMs}`;

const utcDayMs = 24 * 60 * 60 * 1000;
const rollingWindowDays = 7;
const retainedDayBuckets = 8;

// A stored 0 came from a missing count (#541), so it reads as no count.
const parseSubscriberCount = (value: string | undefined): number | null => {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

/**
 * Returns the newest trustworthy subscriber count retained by the daily stats
 * store. This is intentionally read-only and is used only when Reddit's live
 * count cannot support emergency rendering.
 */
export async function getLastKnownSubscriberCount(
  redis: RedisClient,
): Promise<number | null> {
  const fields = await redis.hGetAll(subscriberDailyStatsKey);
  const summarizedLatest = parseSubscriberCount(fields.latestSubscribers);
  if (summarizedLatest !== null) return summarizedLatest;

  const newestTimestampedCount = Object.entries(fields)
    .flatMap(([field, value]) => {
      const match =
        /^(latest|repairedBaseline|recoveredBaseline|baseline):(\d+)$/.exec(
          field,
        );
      const count = parseSubscriberCount(value);
      return match && count !== null
        ? [
            {
              timestamp: Number(match[2]),
              priority:
                match[1] === "latest" ? 2 : match[1] === "baseline" ? 0 : 1,
              count,
            },
          ]
        : [];
    })
    .sort(
      (left, right) =>
        right.timestamp - left.timestamp || right.priority - left.priority,
    )[0]?.count;
  if (newestTimestampedCount !== undefined) return newestTimestampedCount;

  return parseSubscriberCount(fields.baselineSubscribers);
}

const normalizeSubscriberCount = (value: number): number => {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid subscriber count: ${String(value)}`);
  }
  return Math.trunc(value);
};

export const getUtcDayStartMs = (nowMs: number): number => {
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
};

/** A later first observation hides the growth since midnight, so it is logged. */
const lateBaselineMs = 60 * 60 * 1000;

const utcDayLabel = (utcDayStartMs: number): string =>
  new Date(utcDayStartMs).toISOString().slice(0, 10);

export type DailySubscriberObservation = {
  utcDayStartMs: number;
  baselineSubscribers: number;
  latestSubscribers: number;
  observedAtMs: number;
  newSubscribersToday: number;
  newSubscribersThisWeek: number;
  growth: {
    count: number;
    period: "today" | "week";
  };
};

const getStoredBaseline = (
  fields: Record<string, string>,
  utcDayStartMs: number,
): number | null => {
  for (const field of baselineFields(utcDayStartMs)) {
    const count = parseSubscriberCount(fields[field]);
    if (count !== null) return count;
  }
  return null;
};

const getRollingGrowth = (
  fields: Record<string, string>,
  utcDayStartMs: number,
  displayedSubscribers: number,
): { today: number; week: number } => {
  let week = 0;
  let today = 0;

  for (let offset = 0; offset < rollingWindowDays; offset += 1) {
    const dayStartMs = utcDayStartMs - offset * utcDayMs;
    const baseline = getStoredBaseline(fields, dayStartMs);
    if (baseline === null) continue;

    const latest =
      offset === 0
        ? displayedSubscribers
        : (parseSubscriberCount(fields[latestField(dayStartMs)]) ??
          getStoredBaseline(fields, dayStartMs + utcDayMs));
    if (latest === null) continue;

    const growth = Math.max(0, latest - baseline);
    if (offset === 0) today = growth;
    week += growth;
  }

  return { today, week };
};

const getExpiredDayFields = (
  fields: Record<string, string>,
  utcDayStartMs: number,
): string[] => {
  const oldestRetainedDayStartMs =
    utcDayStartMs - (retainedDayBuckets - 1) * utcDayMs;
  return Object.keys(fields).filter((field) => {
    const match =
      /^(?:baseline|recoveredBaseline|repairedBaseline|latest):(\d+)$/.exec(
        field,
      );
    return match ? Number(match[1]) < oldestRetainedDayStartMs : false;
  });
};

const summarizeGrowth = (
  rolling: ReturnType<typeof getRollingGrowth>,
): DailySubscriberObservation["growth"] =>
  rolling.week >= rollingWindowDays
    ? { count: Math.max(1, rolling.today), period: "today" }
    : { count: Math.max(1, rolling.week), period: "week" };

/** The growth to show when there are no readings to compute it from. */
export const unknownSubscriberGrowth = summarizeGrowth({ today: 0, week: 0 });

/** Compute growth for the displayed count without changing the stored readings. */
export async function readDailySubscriberGrowth(
  redis: RedisClient,
  displayedSubscribers: number,
  nowMs = Date.now(),
): Promise<DailySubscriberObservation["growth"]> {
  const growthFor = await readGrowthBaseline(redis, nowMs);
  return growthFor(displayedSubscribers);
}

// Tiny init can read the bounded daily fields while Reddit resolves the live count.
export async function readGrowthBaseline(
  redis: RedisClient,
  nowMs = Date.now(),
) {
  const fields = await redis.hGetAll(subscriberDailyStatsKey);
  const day = getUtcDayStartMs(nowMs);
  return (displayedSubscribers: number) =>
    summarizeGrowth(getRollingGrowth(fields, day, displayedSubscribers));
}

/**
 * Returns the day's baseline, setting it on the first observation. An unusable
 * field is left alone and the next one is used. Each is written with hSetNX, so
 * concurrent repairs agree and a usable baseline is never replaced.
 */
async function establishBaseline(
  redis: RedisClient,
  latestSubscribers: number,
  utcDayStartMs: number,
  nowMs: number,
): Promise<number> {
  for (const [index, field] of baselineFields(utcDayStartMs).entries()) {
    let raw = await redis.hGet(subscriberDailyStatsKey, field);
    if (raw === undefined) {
      const established = await redis.hSetNX(
        subscriberDailyStatsKey,
        field,
        String(latestSubscribers),
      );
      const lateByMs = nowMs - utcDayStartMs;
      if (established === 1 && index > 0) {
        logDiagnostic("warn", "subscriber_baseline_recovered", {
          workflow: "subscriber_daily_stats",
          day: utcDayLabel(utcDayStartMs),
        });
      } else if (established === 1 && lateByMs > lateBaselineMs) {
        logDiagnostic("info", "subscriber_baseline_set", {
          workflow: "subscriber_daily_stats",
          day: utcDayLabel(utcDayStartMs),
          lateByMs,
        });
      }
      raw = await redis.hGet(subscriberDailyStatsKey, field);
    }
    const baseline = parseSubscriberCount(raw);
    if (baseline !== null) return baseline;
  }
  throw new Error("Could not establish the UTC subscriber baseline.");
}

/**
 * Atomically establishes one baseline per UTC day, records the latest Reddit
 * total, and returns non-negative net growth from that baseline.
 *
 * `displayedSubscribers` may include the subscribe route's optimistic +1 while
 * `currentSubscribers` remains the raw Reddit total used to initialize the
 * baseline and persist the latest observation.
 */
export async function observeDailySubscriberCount(
  redis: RedisClient,
  currentSubscribers: number,
  options: {
    nowMs?: number;
    displayedSubscribers?: number;
  } = {},
): Promise<DailySubscriberObservation> {
  const nowMs = options.nowMs ?? Date.now();
  const latestSubscribers = normalizeSubscriberCount(currentSubscribers);
  // Callers skip an unknown count. This keeps a 0 out of the store regardless.
  if (latestSubscribers === 0) throw new Error("Invalid subscriber count: 0");
  const displayedSubscribers = normalizeSubscriberCount(
    options.displayedSubscribers ?? currentSubscribers,
  );
  const utcDayStartMs = getUtcDayStartMs(nowMs);

  const baselineSubscribers = await establishBaseline(
    redis,
    latestSubscribers,
    utcDayStartMs,
    nowMs,
  );

  await redis.hSet(subscriberDailyStatsKey, {
    version: subscriberDailyStatsVersion,
    utcDayStartMs: String(utcDayStartMs),
    baselineSubscribers: String(baselineSubscribers),
    latestSubscribers: String(latestSubscribers),
    observedAtMs: String(nowMs),
    [latestField(utcDayStartMs)]: String(latestSubscribers),
  });

  const storedFields = await redis.hGetAll(subscriberDailyStatsKey);
  const rollingGrowth = getRollingGrowth(
    storedFields,
    utcDayStartMs,
    displayedSubscribers,
  );
  const expiredFields = getExpiredDayFields(storedFields, utcDayStartMs);
  if (expiredFields.length > 0) {
    await redis.hDel(subscriberDailyStatsKey, expiredFields);
  }

  return {
    utcDayStartMs,
    baselineSubscribers,
    latestSubscribers,
    observedAtMs: nowMs,
    newSubscribersToday: rollingGrowth.today,
    newSubscribersThisWeek: rollingGrowth.week,
    growth: summarizeGrowth(rollingGrowth),
  };
}
