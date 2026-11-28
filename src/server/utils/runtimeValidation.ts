import {
  logDiagnostic,
  logDiagnosticOnce,
  type DiagnosticContext,
  type DiagnosticLevel,
} from "../../shared/diagnostics";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

export function parseStoredJson<T>(
  raw: string | undefined,
  guard: (value: unknown) => value is T,
  context: DiagnosticContext,
  {
    event = "persisted_json_invalid",
    level = "warn",
  }: {
    event?: string;
    level?: DiagnosticLevel;
  } = {},
): T | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // diagnostic-allow-silent: log invalid data below without including its contents.
  }
  if (guard(parsed)) return parsed;
  logDiagnostic(level, event, context);
  return undefined;
}

/**
 * Keeps the string entries of a stored list, as the callers always did, and
 * reports (once per workflow and phase) a value that isn't a list or a list
 * with non-string entries, which were dropped silently before.
 */
export function filterStoredStringList(
  value: unknown,
  context: { workflow: string; phase: string },
): string[] {
  const list = Array.isArray(value) ? value : [];
  const kept = list.filter((item): item is string => typeof item === "string");
  if (!Array.isArray(value) || kept.length !== list.length) {
    logDiagnosticOnce(
      `${context.workflow}:${context.phase}`,
      "warn",
      "persisted_record_shape_invalid",
      {
        ...context,
        reason: Array.isArray(value) ? "non_string_entries" : "not_a_list",
        dropped: list.length - kept.length,
        record: "R-S9-16",
      },
    );
  }
  return kept;
}
