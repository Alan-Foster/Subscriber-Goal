import type { StatisticsResponse } from "../../../shared/types/api";
import { getStatisticsMetricGroups } from "./statisticsMetricGroups";
export { StatisticsReport } from "./StatisticsReport";

// Validate the fields consumed by the table and footer while exceptions
// still reach the request's localized load-error and retry path.
export function parseReport(body: unknown): StatisticsResponse {
  const report = body as StatisticsResponse;
  const { coverage, methodology, metrics } = report;
  const periods = [
    coverage.trafficAndVisitors,
    coverage.sessionsAndInteractions,
    coverage.ctrInvariants,
    coverage.postJoin,
  ];
  const validCoverage = periods.every(
    ({ current }) =>
      ["complete", "partial", "unavailable"].includes(current.status) &&
      Number.isFinite(current.coveredHours) &&
      Number.isFinite(current.requestedHours),
  );
  const validMethodology = [
    methodology.sessionDefinition,
    methodology.membership,
    methodology.anonymousIdentity,
  ].every((value) => typeof value === "string");
  const validMetrics = getStatisticsMetricGroups(metrics).every((group) =>
    group.rows.every(
      ({ value }) =>
        (value.value === null || Number.isFinite(value.value)) &&
        (value.previousValue === null || Number.isFinite(value.previousValue)),
    ),
  );
  if (!validCoverage || !validMethodology || !validMetrics)
    throw new Error("Statistics report is malformed.");
  return report;
}
