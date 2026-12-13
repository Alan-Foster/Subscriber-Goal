import type { DiagnosticReport } from "./diagnostics";

/**
 * The only fields a browser may send to the client diagnostic route. Each is a
 * short token or a status code: no message text, request body, destination,
 * username or user ID ever leaves the browser through this report.
 */
export type ClientDiagnosticReport = {
  level: "warn" | "error";
  event: string;
  workflow?: string;
  phase?: string;
  reason?: string;
  errorName?: string;
  status?: number;
};

const tokenFields = ["workflow", "phase", "reason", "errorName"] as const;
const tokenPattern = /^[A-Za-z0-9_.:-]{1,64}$/;
/** More keys than a report can hold marks the body as malformed. */
const maxReportKeys = 12;

const isToken = (value: unknown): value is string =>
  typeof value === "string" && tokenPattern.test(value);

const isStatus = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 999;

/**
 * Keeps the allowlisted fields of a sanitized diagnostic. A field that is not
 * a short token is left out, so a report never carries free text.
 */
export function toClientDiagnosticReport(
  report: DiagnosticReport,
): ClientDiagnosticReport | undefined {
  const { payload } = report;
  if (!isToken(payload.event)) return undefined;
  const result: ClientDiagnosticReport = {
    level: report.level,
    event: payload.event,
  };
  for (const field of tokenFields) {
    const value = payload[field];
    if (isToken(value)) result[field] = value;
  }
  if (isStatus(payload.status)) result.status = payload.status;
  return result;
}

/** Why a client report body was rejected, or the validated report. */
export type ParsedClientDiagnosticReport =
  { ok: true; report: ClientDiagnosticReport } | { ok: false; reason: string };

/** Validates a client report body on the server. Unknown keys are rejected. */
export function parseClientDiagnosticReport(
  body: unknown,
): ParsedClientDiagnosticReport {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, reason: "body_not_object" };
  }
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > maxReportKeys)
    return { ok: false, reason: "too_many_keys" };
  const allowed = new Set<string>(["level", "event", "status", ...tokenFields]);
  if (keys.some((key) => !allowed.has(key))) {
    return { ok: false, reason: "unknown_field" };
  }
  if (record.level !== "warn" && record.level !== "error") {
    return { ok: false, reason: "invalid_level" };
  }
  if (!isToken(record.event)) return { ok: false, reason: "invalid_event" };
  const report: ClientDiagnosticReport = {
    level: record.level,
    event: record.event,
  };
  for (const field of tokenFields) {
    const value = record[field];
    if (value === undefined) continue;
    if (!isToken(value)) return { ok: false, reason: `invalid_${field}` };
    report[field] = value;
  }
  if (record.status !== undefined) {
    if (!isStatus(record.status))
      return { ok: false, reason: "invalid_status" };
    report.status = record.status;
  }
  return { ok: true, report };
}
