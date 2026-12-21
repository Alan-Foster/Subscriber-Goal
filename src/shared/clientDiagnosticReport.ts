import type { DiagnosticReport } from "./diagnostics";
import { apiRoutes } from "./routes";

/**
 * The only fields a browser may send to the client diagnostic route. `event`,
 * `workflow` and `errorName` come from fixed lists; `phase` and `reason` are
 * short tokens that may not look like an ID. No message text, request body,
 * destination, username or user ID ever leaves the browser in a report.
 */
export type ClientDiagnosticReport = {
  level: "warn" | "error";
  event: ClientDiagnosticEvent;
  workflow?: string;
  phase?: string;
  reason?: string;
  errorName?: string;
  status?: number;
};

/**
 * Every warn/error event the client logs. `clientDiagnosticReport.test.ts`
 * scans `src/client` and fails when a client event is missing here.
 */
export const clientDiagnosticEvents = [
  "client_async_handler_failed",
  "client_init_recovery_exhausted",
  "client_invalid_goal_snapshot",
  "client_invalid_success_payload",
  "client_non_json_response",
  "client_render_failed",
  "client_request_attempt_failed",
  "client_request_attempt_timeout",
  "client_request_failed",
  "client_request_retry",
  "cta_click_tracking_failed",
  "dynamic_target_failed",
  "dynamic_target_request_failed",
  "journey_event_failed",
  "realtime_connection_failed",
  "realtime_disconnect_failed",
  "statistics_copy_failed",
  "statistics_event_failed",
  "statistics_load_failed",
  "subscribe_api_error",
  "subscribe_invalid_success_payload",
  "subscribe_network_error",
  "subscribe_non_json_response",
  "subscribe_request_timeout",
  "subscription_reconciliation_timeout",
] as const;

export type ClientDiagnosticEvent = (typeof clientDiagnosticEvents)[number];

type ApiRouteName = keyof typeof apiRoutes;

/**
 * Every client workflow name, plus the API route names: the shared retry
 * helper labels a request by its path, which is reported as the route name.
 */
export const clientDiagnosticWorkflows: readonly string[] = [
  "after_subscribe_cta",
  "goal_app",
  "init",
  "init_recovery",
  "journey_analytics",
  "moderator_install_promo",
  "realtime",
  "refresh",
  "statistics",
  "subscribe",
  "subscribe_only_app",
  ...(Object.keys(apiRoutes) as ApiRouteName[]),
];

/** Error names reported as themselves; any other name becomes `other`. */
const knownErrorNames = new Set([
  "AbortError",
  "Error",
  "NetworkError",
  "NonError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TimeoutError",
  "TypeError",
]);

const events = new Set<string>(clientDiagnosticEvents);
const workflows = new Set(clientDiagnosticWorkflows);
const freeTokenFields = ["phase", "reason"] as const;
const tokenPattern = /^[A-Za-z0-9_.:-]{1,64}$/;
/** A Reddit thing ID, a UUID fragment or a long number. */
const idShapedPattern =
  /(?:^|[^a-z])t[1-6]_[a-z0-9]|[0-9a-f]{8}-[0-9a-f]{4}|\d{6}/i;
const maxReportKeys = 12;

const isFreeToken = (value: unknown): value is string =>
  typeof value === "string" &&
  tokenPattern.test(value) &&
  !idShapedPattern.test(value);

const isStatus = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 999;

const routeNameByPath = new Map(
  (Object.entries(apiRoutes) as [ApiRouteName, string][]).map(
    ([name, path]) => [path, name],
  ),
);

/** Reports an API path (the retry helper's label) as its route name. */
function workflowName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.startsWith("/api/")
    ? routeNameByPath.get(value.split("?")[0] ?? "")
    : value;
  return name !== undefined && workflows.has(name) ? name : undefined;
}

const errorCategory = (value: unknown): string | undefined =>
  typeof value !== "string"
    ? undefined
    : knownErrorNames.has(value)
      ? value
      : "other";

/**
 * Builds the report for a sanitized diagnostic. An unregistered event sends
 * nothing; a field whose value is not allowed is left out.
 */
export function toClientDiagnosticReport(
  report: DiagnosticReport,
): ClientDiagnosticReport | undefined {
  const { payload } = report;
  if (typeof payload.event !== "string" || !events.has(payload.event)) {
    return undefined;
  }
  const result: ClientDiagnosticReport = {
    level: report.level,
    event: payload.event as ClientDiagnosticEvent,
  };
  const workflow = workflowName(payload.workflow);
  if (workflow) result.workflow = workflow;
  for (const field of freeTokenFields) {
    const value = payload[field];
    if (isFreeToken(value)) result[field] = value;
  }
  const errorName = errorCategory(payload.errorName);
  if (errorName) result.errorName = errorName;
  if (isStatus(payload.status)) result.status = payload.status;
  return result;
}

/** Why a client report body was rejected, or the validated report. */
export type ParsedClientDiagnosticReport =
  { ok: true; report: ClientDiagnosticReport } | { ok: false; reason: string };

const allowedKeys = new Set<string>([
  "level",
  "event",
  "workflow",
  "errorName",
  "status",
  ...freeTokenFields,
]);

/** Validates a client report body on the server. Any unknown value rejects. */
export function parseClientDiagnosticReport(
  body: unknown,
): ParsedClientDiagnosticReport {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, reason: "body_not_object" };
  }
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > maxReportKeys) {
    return { ok: false, reason: "too_many_keys" };
  }
  if (keys.some((key) => !allowedKeys.has(key))) {
    return { ok: false, reason: "unknown_field" };
  }
  if (record.level !== "warn" && record.level !== "error") {
    return { ok: false, reason: "invalid_level" };
  }
  if (typeof record.event !== "string" || !events.has(record.event)) {
    return { ok: false, reason: "unknown_event" };
  }
  const report: ClientDiagnosticReport = {
    level: record.level,
    event: record.event as ClientDiagnosticEvent,
  };
  if (record.workflow !== undefined) {
    if (typeof record.workflow !== "string" || !workflows.has(record.workflow))
      return { ok: false, reason: "unknown_workflow" };
    report.workflow = record.workflow;
  }
  if (record.errorName !== undefined) {
    if (
      typeof record.errorName !== "string" ||
      (record.errorName !== "other" && !knownErrorNames.has(record.errorName))
    )
      return { ok: false, reason: "unknown_error_name" };
    report.errorName = record.errorName;
  }
  for (const field of freeTokenFields) {
    const value = record[field];
    if (value === undefined) continue;
    if (!isFreeToken(value)) return { ok: false, reason: `invalid_${field}` };
    report[field] = value;
  }
  if (record.status !== undefined) {
    if (!isStatus(record.status)) {
      return { ok: false, reason: "invalid_status" };
    }
    report.status = record.status;
  }
  return { ok: true, report };
}
