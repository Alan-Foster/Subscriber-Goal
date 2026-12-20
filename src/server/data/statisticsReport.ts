import type {
  StatisticsCoverage,
  StatisticsCoveragePeriod,
  StatisticsResponse,
} from "../../shared/types/api";
import type { RedisClient } from "../types";

import {
  bitCount,
  compareStatisticsValues,
  difference,
  empty,
  estimate,
  intersection,
  round,
  union,
} from "./statisticsMath";
import { finishPendingMarks } from "./statisticsMarks";
import {
  hourMs,
  retentionHours,
  dedupeWindowHours,
  type SessionKind,
  hourStart,
  countsKey,
  visitorKey,
  sessionKey,
  ctaSessionKey,
  type CoverageFamily,
  coverageKey,
} from "./statisticsKeys";

const parseCount = (value: string | undefined) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
};
const sumField = (rows: Record<string, string>[], field: string) =>
  rows.reduce((sum, row) => sum + parseCount(row[field]), 0);
const rate = (numerator: number | null, denominator: number | null) =>
  numerator !== null && denominator !== null && denominator > 0
    ? round((numerator / denominator) * 100)
    : null;
const range = (start: number, count: number) =>
  Array.from({ length: count }, (_, index) => start + index * hourMs);
async function bitmapRows(
  redis: RedisClient,
  hours: number[],
  key: (hour: number) => string,
): Promise<Uint8Array[]> {
  return await Promise.all(
    hours.map(async (hour) => union([await redis.getBuffer(key(hour))])),
  );
}
async function hourlyEstimateSum(
  redis: RedisClient,
  hours: number[],
  key: (hour: number) => string,
): Promise<number | null> {
  let total = 0;
  for (const row of await bitmapRows(redis, hours, key)) {
    const value = estimate(row);
    if (value === null) return null;
    total += value;
  }
  return total;
}
function cohorts(history: Uint8Array, rows: Uint8Array[]) {
  let prior = union([history]);
  let unique = empty();
  let newVisitors = empty();
  let returning = empty();
  for (const row of rows) {
    unique = union([unique, row]);
    newVisitors = union([newVisitors, difference(row, prior)]);
    returning = union([returning, intersection(row, prior)]);
    prior = union([prior, row]);
  }
  return {
    unique: estimate(unique),
    newVisitors: estimate(newVisitors),
    returning: estimate(returning),
  };
}

const coveragePeriod = (
  first: number | null,
  start: number,
  end: number,
  requestedHours: number,
): StatisticsCoveragePeriod => {
  if (first === null || first >= end)
    return { status: "unavailable", coveredHours: 0, requestedHours };
  const coveredHours = Math.min(
    requestedHours,
    Math.max(0, Math.ceil((end - Math.max(start, first)) / hourMs)),
  );
  return {
    status: first <= start ? "complete" : "partial",
    coveredHours,
    requestedHours,
  };
};
async function coverage(
  redis: RedisClient,
  family: CoverageFamily,
  inferred: number | null,
  currentStart: number,
  previousStart: number,
  end: number,
  hours: number,
): Promise<StatisticsCoverage> {
  const parsed = Number(await redis.get(coverageKey(family)));
  const stored = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  const first =
    stored === null
      ? inferred
      : inferred === null
        ? stored
        : Math.min(stored, inferred);
  return {
    firstKnownAt: first === null ? null : new Date(first).toISOString(),
    inferredFromLegacyData:
      inferred !== null && (stored === null || inferred < stored),
    current: coveragePeriod(first, currentStart, end, hours),
    previous: coveragePeriod(first, previousStart, currentStart, hours),
  };
}
const comparable = (
  current: number | null,
  previous: number | null,
  info: StatisticsCoverage,
  // Both periods must be complete here too before they are compared.
  comparisonInfo: StatisticsCoverage = info,
) =>
  compareStatisticsValues(
    info.current.status === "unavailable" ? null : current,
    info.previous.status === "unavailable" ? null : previous,
    [info, comparisonInfo].every(
      ({ current: now, previous: before }) =>
        now.status === "complete" && before.status === "complete",
    ),
  );

export async function getStatisticsReport(
  redis: RedisClient,
  subredditName: string,
  hours: 24 | 168,
  nowMs = Date.now(),
): Promise<StatisticsResponse> {
  const windows = getStatisticsWindows(hours, nowMs);
  const { currentStart, previousStart } = windows;
  await finishPendingMarks(redis, nowMs);
  const traffic = await readStatisticsTraffic(redis, windows, hours);
  const coverage = await readStatisticsCoverage(
    redis,
    windows,
    traffic.firstObservedAt,
    nowMs,
    hours,
  );
  const { trafficCoverage, sessionCoverage, ctrCoverage, postJoinCoverage } =
    coverage;
  const sessions = await readStatisticsSessions(redis, windows);
  const clicks = countStatisticsClicks(traffic);
  const byLabel = await readStatisticsCtaLabels(
    redis,
    windows,
    traffic,
    sessionCoverage,
  );

  return {
    schemaVersion: 2,
    subreddit: { name: subredditName },
    period: {
      hours,
      generatedAt: new Date(nowMs).toISOString(),
      start: new Date(currentStart).toISOString(),
      end: new Date(nowMs).toISOString(),
      previousStart: new Date(previousStart).toISOString(),
      previousEnd: new Date(currentStart).toISOString(),
      bucketGranularitySeconds: 3600,
    },
    metrics: {
      ...buildTrafficAndMembershipMetrics(traffic, sessions, coverage),
      ...buildJoinAndCtaMetrics(clicks, sessions, coverage, byLabel),
      ...buildPostJoinMetrics(clicks, sessions, coverage),
      ...buildInteractionAndLegacyMetrics(clicks, sessions, coverage),
    },
    coverage: {
      trafficAndVisitors: trafficCoverage,
      sessionsAndInteractions: sessionCoverage,
      ctrInvariants: ctrCoverage,
      postJoin: postJoinCoverage,
    },
    methodology: {
      formulas: {
        appImpressions:
          "Successful initializations, deduplicated by client-mount event ID for 48 hours.",
        viewingSessions:
          "Unique anonymous visitor and post combinations within each UTC hour.",
        joinClickSuccessRate: "Confirmed joins / raw Join clicks.",
        joinCtr: "Unique Join-click sessions / Join-eligible sessions.",
        secondaryCtaCtr:
          "Unique follow-up CTA-click sessions / sessions where the follow-up CTA was shown: app-tracked subscribers, plus signed-in viewers who have not joined on active regular and short goals. Logged-out viewers see sign-in buttons instead and are not counted. Short goals show the CTA before Join only on wider screens, so narrow-screen sessions of viewers who have not joined still count as eligible and can understate this rate.",
        postJoinCtr:
          "Unique Post-join click sessions / sessions where an app-tracked subscriber was offered the Post-join button on an active regular or short goal. Short goals show it only on wider screens, so narrow-screen sessions still count as eligible and can understate this rate.",
        ctaOnlyCtr:
          "Unique CTA-only click sessions / eligible CTA-only sessions.",
        overallInteractionCtr:
          "Unique sessions with any tracked interaction / unique eligible interaction sessions. Post-join clicks count as interactions from coverage.postJoin.firstKnownAt, so periods are compared only when both fall after it.",
      },
      uniqueCounting:
        "Approximate 16,384-bit linear-counting bitmaps aggregated into UTC hourly buckets; fully saturated buckets are reported as unavailable rather than capped.",
      newVisitorDefinition:
        "Deprecated compatibility field: a visitor whose first observed session in retained history occurs in the selected period; it can overlap Returning Visitors.",
      returningVisitorDefinition:
        "A visitor with a selected-period session after an earlier retained session; new and returning can overlap within one period.",
      anonymousIdentity:
        "Anonymous uniqueness is browser/device based and resets if local storage is cleared; raw identities are not persisted.",
      membership:
        "Membership means app-tracked subscription state, not verified complete Reddit community membership.",
      retentionDays: 30,
      dedupeWindowHours,
      approximationLimits:
        "Unique counts use one-hash linear counting. Accuracy degrades as a 16,384-bit hourly bucket fills, bitmap intersections remain collision-biased, and fully saturated buckets are unavailable.",
      sessionDefinition:
        "One anonymous visitor plus post per fixed UTC hour. Same-hour retries and remounts are deduplicated, separate hours and different posts count independently, and multiple genuine same-post openings within one hour cannot be distinguished.",
      ctrCoverageDefinition:
        "CTR denominator-repair invariants apply from coverage.ctrInvariants.firstKnownAt; earlier retained session data remains available but may have incomplete eligible-session denominators.",
    },
  };
}

function getStatisticsWindows(hours: 24 | 168, nowMs: number) {
  const currentStart = hourStart(nowMs) - (hours - 1) * hourMs;
  const previousStart = currentStart - hours * hourMs;
  const retainedStart = hourStart(nowMs) - (retentionHours - 1) * hourMs;
  const currentHours = range(currentStart, hours);
  const previousHours = range(previousStart, hours);
  const historicalHours = range(
    retainedStart,
    Math.max(0, (previousStart - retainedStart) / hourMs),
  );
  return {
    currentStart,
    previousStart,
    currentHours,
    previousHours,
    historicalHours,
  };
}

type StatisticsWindows = ReturnType<typeof getStatisticsWindows>;

async function readStatisticsTraffic(
  redis: RedisClient,
  { currentHours, previousHours, historicalHours }: StatisticsWindows,
  hours: 24 | 168,
) {
  const allHours = [...historicalHours, ...previousHours, ...currentHours];
  const [allRows, allVisitors] = await Promise.all([
    Promise.all(allHours.map((hour) => redis.hGetAll(countsKey(hour)))),
    bitmapRows(redis, allHours, visitorKey),
  ]);
  const offset = historicalHours.length;
  const previousRows = allRows.slice(offset, offset + hours);
  const currentRows = allRows.slice(offset + hours);
  const previousVisitors = allVisitors.slice(offset, offset + hours);
  const currentVisitors = allVisitors.slice(offset + hours);
  const previousCohorts = cohorts(
    union(allVisitors.slice(0, offset)),
    previousVisitors,
  );
  const currentCohorts = cohorts(
    union(allVisitors.slice(0, offset + hours)),
    currentVisitors,
  );
  const firstLegacyIndex = allRows.findIndex(
    (row, index) =>
      Object.keys(row).length > 0 || bitCount(allVisitors[index]!) > 0,
  );
  return {
    currentRows,
    previousRows,
    currentCohorts,
    previousCohorts,
    firstObservedAt: firstLegacyIndex < 0 ? null : allHours[firstLegacyIndex]!,
  };
}

type StatisticsTraffic = Awaited<ReturnType<typeof readStatisticsTraffic>>;

async function readStatisticsCoverage(
  redis: RedisClient,
  { currentStart, previousStart }: StatisticsWindows,
  firstObservedAt: number | null,
  nowMs: number,
  hours: 24 | 168,
) {
  const trafficCoverage = await coverage(
    redis,
    "traffic",
    firstObservedAt,
    currentStart,
    previousStart,
    nowMs,
    hours,
  );
  const sessionCoverage = await coverage(
    redis,
    "sessions",
    null,
    currentStart,
    previousStart,
    nowMs,
    hours,
  );
  const ctrCoverage = await coverage(
    redis,
    "ctr-invariants",
    null,
    currentStart,
    previousStart,
    nowMs,
    hours,
  );
  const postJoinCoverage = await coverage(
    redis,
    "post-join",
    null,
    currentStart,
    previousStart,
    nowMs,
    hours,
  );
  return { trafficCoverage, sessionCoverage, ctrCoverage, postJoinCoverage };
}

type StatisticsReportCoverage = Awaited<
  ReturnType<typeof readStatisticsCoverage>
>;

async function readStatisticsSessions(
  redis: RedisClient,
  { currentHours, previousHours }: StatisticsWindows,
) {
  const sessionPair = async (kind: SessionKind) => {
    const [current, previous] = await Promise.all([
      hourlyEstimateSum(redis, currentHours, (hour) => sessionKey(kind, hour)),
      hourlyEstimateSum(redis, previousHours, (hour) => sessionKey(kind, hour)),
    ]);
    return [current, previous] as const;
  };
  const [
    sessions,
    subscribed,
    joinEligible,
    secondaryEligible,
    postJoinEligible,
    ctaOnlyEligible,
    interactionEligible,
    interactions,
    joinSessions,
    secondarySessions,
    postJoinSessions,
    ctaOnlySessions,
  ] = await Promise.all([
    sessionPair("all"),
    sessionPair("subscribed"),
    sessionPair("join_eligible"),
    sessionPair("secondary_eligible"),
    sessionPair("post_join_eligible"),
    sessionPair("cta_only_eligible"),
    sessionPair("interaction_eligible"),
    sessionPair("interaction"),
    sessionPair("join_click"),
    sessionPair("secondary_click"),
    sessionPair("post_join_click"),
    sessionPair("cta_only_click"),
  ]);
  return {
    sessions,
    subscribed,
    joinEligible,
    secondaryEligible,
    postJoinEligible,
    ctaOnlyEligible,
    interactionEligible,
    interactions,
    joinSessions,
    secondarySessions,
    postJoinSessions,
    ctaOnlySessions,
  };
}

type StatisticsSessions = Awaited<ReturnType<typeof readStatisticsSessions>>;

function countStatisticsClicks({
  currentRows,
  previousRows,
}: StatisticsTraffic) {
  const sumPeriod = (field: string) =>
    [sumField(currentRows, field), sumField(previousRows, field)] as const;
  return {
    joinClicks: sumPeriod("join_clicks"),
    joinConfirmations: sumPeriod("join_confirmed"),
    secondaryCtaClicks: sumPeriod("secondary_cta_clicks"),
    postJoinClicks: sumPeriod("post_join_clicks"),
    ctaOnlyClicks: sumPeriod("cta_only_clicks"),
    ctaClicks: sumPeriod("cta_clicks"),
  };
}

type StatisticsClickCounts = ReturnType<typeof countStatisticsClicks>;

async function readStatisticsCtaLabels(
  redis: RedisClient,
  { currentHours, previousHours }: StatisticsWindows,
  { currentRows, previousRows }: StatisticsTraffic,
  sessionCoverage: StatisticsCoverage,
): Promise<StatisticsResponse["metrics"]["ctas"]["byLabel"]> {
  const labels = new Map<string, string>();
  for (const row of [...currentRows, ...previousRows])
    for (const [field, value] of Object.entries(row))
      if (field.startsWith("cta_label:")) labels.set(field.slice(10), value);
  return Promise.all(
    [...labels.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(async ([id, label]) => {
        const [current, previous] = await Promise.all([
          hourlyEstimateSum(redis, currentHours, (hour) =>
            ctaSessionKey(id, hour),
          ),
          hourlyEstimateSum(redis, previousHours, (hour) =>
            ctaSessionKey(id, hour),
          ),
        ]);
        return {
          label,
          clicks: comparable(
            sumField(currentRows, `secondary_cta_click:${id}`),
            sumField(previousRows, `secondary_cta_click:${id}`),
            sessionCoverage,
          ),
          uniqueSessions: comparable(current, previous, sessionCoverage),
        };
      }),
  );
}

function buildTrafficAndMembershipMetrics(
  {
    currentRows,
    previousRows,
    currentCohorts,
    previousCohorts,
  }: StatisticsTraffic,
  { sessions, subscribed, joinEligible }: StatisticsSessions,
  { trafficCoverage, sessionCoverage }: StatisticsReportCoverage,
): Pick<StatisticsResponse["metrics"], "traffic" | "visitors" | "membership"> {
  return {
    traffic: {
      impressions: comparable(
        sumField(currentRows, "loads_total"),
        sumField(previousRows, "loads_total"),
        trafficCoverage,
      ),
      viewingSessions: comparable(sessions[0], sessions[1], sessionCoverage),
    },
    visitors: {
      unique: comparable(
        currentCohorts.unique,
        previousCohorts.unique,
        trafficCoverage,
      ),
      new: comparable(
        currentCohorts.newVisitors,
        previousCohorts.newVisitors,
        trafficCoverage,
      ),
      returning: comparable(
        currentCohorts.returning,
        previousCohorts.returning,
        trafficCoverage,
      ),
      returningRate: comparable(
        rate(currentCohorts.returning, currentCohorts.unique),
        rate(previousCohorts.returning, previousCohorts.unique),
        trafficCoverage,
      ),
    },
    membership: {
      appTrackedSubscribedSessions: comparable(
        subscribed[0],
        subscribed[1],
        sessionCoverage,
      ),
      joinEligibleSessions: comparable(
        joinEligible[0],
        joinEligible[1],
        sessionCoverage,
      ),
    },
  };
}

function buildJoinAndCtaMetrics(
  {
    joinClicks,
    joinConfirmations,
    secondaryCtaClicks,
    ctaOnlyClicks,
  }: StatisticsClickCounts,
  {
    joinSessions,
    joinEligible,
    secondarySessions,
    secondaryEligible,
    ctaOnlySessions,
    ctaOnlyEligible,
  }: StatisticsSessions,
  { sessionCoverage, ctrCoverage }: StatisticsReportCoverage,
  byLabel: StatisticsResponse["metrics"]["ctas"]["byLabel"],
): Pick<StatisticsResponse["metrics"], "joins" | "ctas" | "ctaOnly"> {
  return {
    joins: {
      clicks: comparable(...joinClicks, sessionCoverage),
      uniqueClickSessions: comparable(
        joinSessions[0],
        joinSessions[1],
        sessionCoverage,
      ),
      confirmed: comparable(...joinConfirmations, sessionCoverage),
      clickSuccessRate: comparable(
        rate(joinConfirmations[0], joinClicks[0]),
        rate(joinConfirmations[1], joinClicks[1]),
        sessionCoverage,
      ),
      ctr: comparable(
        rate(joinSessions[0], joinEligible[0]),
        rate(joinSessions[1], joinEligible[1]),
        ctrCoverage,
      ),
    },
    ctas: {
      clicks: comparable(...secondaryCtaClicks, sessionCoverage),
      uniqueClickSessions: comparable(
        secondarySessions[0],
        secondarySessions[1],
        sessionCoverage,
      ),
      eligibleSessions: comparable(
        secondaryEligible[0],
        secondaryEligible[1],
        sessionCoverage,
      ),
      ctr: comparable(
        rate(secondarySessions[0], secondaryEligible[0]),
        rate(secondarySessions[1], secondaryEligible[1]),
        ctrCoverage,
      ),
      byLabel,
    },
    ctaOnly: {
      clicks: comparable(...ctaOnlyClicks, sessionCoverage),
      uniqueClickSessions: comparable(
        ctaOnlySessions[0],
        ctaOnlySessions[1],
        sessionCoverage,
      ),
      eligibleSessions: comparable(
        ctaOnlyEligible[0],
        ctaOnlyEligible[1],
        sessionCoverage,
      ),
      ctr: comparable(
        rate(ctaOnlySessions[0], ctaOnlyEligible[0]),
        rate(ctaOnlySessions[1], ctaOnlyEligible[1]),
        ctrCoverage,
      ),
    },
  };
}

// Every value uses the Post-join coverage, so hours from before this counter
// existed read as unavailable instead of zero.
function buildPostJoinMetrics(
  { postJoinClicks }: StatisticsClickCounts,
  { postJoinSessions, postJoinEligible }: StatisticsSessions,
  { postJoinCoverage }: StatisticsReportCoverage,
): Pick<StatisticsResponse["metrics"], "postJoin"> {
  return {
    postJoin: {
      clicks: comparable(...postJoinClicks, postJoinCoverage),
      uniqueClickSessions: comparable(...postJoinSessions, postJoinCoverage),
      eligibleSessions: comparable(...postJoinEligible, postJoinCoverage),
      ctr: comparable(
        rate(postJoinSessions[0], postJoinEligible[0]),
        rate(postJoinSessions[1], postJoinEligible[1]),
        postJoinCoverage,
      ),
    },
  };
}

function buildInteractionAndLegacyMetrics(
  { secondaryCtaClicks, ctaOnlyClicks, ctaClicks }: StatisticsClickCounts,
  { interactions, interactionEligible }: StatisticsSessions,
  {
    sessionCoverage,
    ctrCoverage,
    trafficCoverage,
    postJoinCoverage,
  }: StatisticsReportCoverage,
): Pick<StatisticsResponse["metrics"], "interactions" | "legacy"> {
  // Interactions include Post-join clicks only since that counter began, so an
  // earlier period would show a false increase.
  return {
    interactions: {
      uniqueSessions: comparable(
        interactions[0],
        interactions[1],
        sessionCoverage,
        postJoinCoverage,
      ),
      eligibleSessions: comparable(
        interactionEligible[0],
        interactionEligible[1],
        sessionCoverage,
      ),
      ctr: comparable(
        rate(interactions[0], interactionEligible[0]),
        rate(interactions[1], interactionEligible[1]),
        ctrCoverage,
        postJoinCoverage,
      ),
    },
    legacy: {
      unclassifiedCtaClicks: comparable(
        Math.max(0, ctaClicks[0] - secondaryCtaClicks[0] - ctaOnlyClicks[0]),
        Math.max(0, ctaClicks[1] - secondaryCtaClicks[1] - ctaOnlyClicks[1]),
        trafficCoverage,
      ),
    },
  };
}
