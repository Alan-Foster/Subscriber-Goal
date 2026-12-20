export type DiagnosticLevel = "info" | "warn" | "error";

export type DiagnosticContext = {
  operationId?: string | undefined;
  route?: string | undefined;
  workflow?: string | undefined;
  phase?: string | undefined;
  status?: number | undefined;
  postId?: string | undefined;
  category?: string | undefined;
  [key: string]: string | number | boolean | undefined;
};

const maxDiagnosticTextLength = 1200;
export const maxDiagnosticContextTextLength = 300;
export const maxDiagnosticContextFields = 24;

// String() throws for some values (a null-prototype object, an error whose
// message getter throws); diagnostics print a placeholder instead.
const printable = (value: unknown): string => {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    // diagnostic-allow-silent: the placeholder is printed in place of the value.
    return "[unprintable]";
  }
};

export const sanitizeDiagnosticText = (value: unknown): string => {
  const text = printable(value);
  return text
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]")
    .replace(
      /([?&](?:token|key|secret|auth|authorization)=)[^&\s]+/gi,
      "$1[redacted]",
    )
    .replace(/([?&](?:userId|access_token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\b(?:u\/|\/u\/)[A-Za-z0-9_-]+/gi, "u/[redacted]")
    .replace(/\/user\/[A-Za-z0-9_-]+/gi, "/user/[redacted]")
    .replace(/([/\\]Users[/\\])[^/\\\s]+/gi, "$1[redacted]")
    .replace(/(\/home\/)[^/\s]+/gi, "$1[redacted]")
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/(["']username["']\s*:\s*["'])[^"']+/gi, "$1[redacted]")
    .replace(/(["']userId["']\s*:\s*["'])[^"']+/gi, "$1[redacted]")
    .slice(0, maxDiagnosticTextLength);
};

// Context is typed as primitives, but untyped callers can pass anything. An
// object, array or function is never serialized (its fields would skip the
// key-based redaction, and reading it is unbounded): it prints as a fixed
// placeholder. Other values print as sanitized, bounded text.
const contextText = (value: unknown): string => {
  if (typeof value === "function") return "[function]";
  if (Array.isArray(value)) return "[array]";
  if (typeof value === "object" && value !== null) return "[object]";
  return printable(value);
};

const sanitizeContext = (context: DiagnosticContext): DiagnosticContext =>
  Object.fromEntries(
    Object.entries(context)
      .slice(0, maxDiagnosticContextFields)
      .map(([key, value]: [string, unknown]) => {
        if (
          value === undefined ||
          typeof value === "number" ||
          typeof value === "boolean"
        )
          return [key, value];
        if (/^(?:userId|username)$/i.test(key)) return [key, "[redacted]"];
        return [
          key,
          sanitizeDiagnosticText(contextText(value)).slice(
            0,
            maxDiagnosticContextTextLength,
          ),
        ];
      }),
  ) as DiagnosticContext;

// Keeps each log entry short: the first three stack frames, each reduced to
// `function@file:line`, joined on one line. The message carries the rest.
const maxStackFrames = 3;
const compactStack = (stack: string): string =>
  stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, maxStackFrames)
    .map((line) => {
      const match =
        /^at (?:(.+?) \()?(?:.*[/\\])?([^/\\]+?):(\d+)(?::\d+)?\)?$/u.exec(
          line,
        );
      if (!match) return line.slice(3);
      const [, fn, file, lineNumber] = match;
      return fn ? `${fn}@${file}:${lineNumber}` : `${file}:${lineNumber}`;
    })
    .join(" < ");

// Multi-line messages (gRPC errors embed their own call stack) become one line.
const oneLine = (value: unknown): string =>
  sanitizeDiagnosticText(value).replace(/\s*\n\s*/g, " | ");

const errorDetails = (error: unknown): Record<string, string> => {
  try {
    return describeError(error);
  } catch {
    // diagnostic-allow-silent: the placeholder is printed in place of the error.
    return { errorName: "Unknown", errorMessage: "[unprintable]" };
  }
};

const describeError = (error: unknown): Record<string, string> => {
  if (!(error instanceof Error)) {
    return { errorName: "NonError", errorMessage: oneLine(error) };
  }
  const details: Record<string, string> = {
    errorName: sanitizeDiagnosticText(error.name),
    errorMessage: oneLine(error.message),
  };
  const stack = error.stack ? compactStack(error.stack) : "";
  if (stack) details.stack = sanitizeDiagnosticText(stack);
  if (error.cause !== undefined) {
    details.cause = oneLine(error.cause);
  }
  return details;
};

export const createOperationId = (prefix = "op"): string => {
  const randomPart =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${randomPart}`;
};

/** A sanitized diagnostic, as printed, handed to an installed reporter. */
export type DiagnosticReport = {
  level: Exclude<DiagnosticLevel, "info">;
  payload: Readonly<Record<string, string | number | boolean | undefined>>;
};

export type DiagnosticReporter = (report: DiagnosticReport) => void;

// The browser installs a reporter so warn/error diagnostics also reach the
// server (and devvit logs); the server never installs one. `reporting` stops
// a diagnostic logged while reporting from being reported again.
let diagnosticReporter: DiagnosticReporter | undefined;
let reporting = false;

/** Installs (or with `undefined`, removes) the warn/error reporter. */
export function setDiagnosticReporter(
  reporter: DiagnosticReporter | undefined,
): void {
  diagnosticReporter = reporter;
}

function report(
  level: DiagnosticLevel,
  payload: DiagnosticReport["payload"],
): void {
  if (level === "info" || !diagnosticReporter || reporting) return;
  reporting = true;
  try {
    diagnosticReporter({ level, payload });
  } finally {
    reporting = false;
  }
}

// #227: a context over the field cap keeps its first fields, and the line
// names the ones it dropped, so a dropped field is never silent. Tests install
// a listener that fails any test logging such a line.
let fieldCapListener:
  ((event: string, droppedFields: readonly string[]) => void) | undefined;

/** Installs (or with `undefined`, removes) the over-cap listener (tests). */
export function setDiagnosticFieldCapListener(
  listener: typeof fieldCapListener,
): void {
  fieldCapListener = listener;
}

function droppedContextFields(context: DiagnosticContext): string[] {
  return Object.keys(context).slice(maxDiagnosticContextFields);
}

export function logDiagnostic(
  level: DiagnosticLevel,
  event: string,
  context: DiagnosticContext,
  error?: unknown,
): void {
  let printed = false;
  try {
    // A context `event` key can't replace the event name.
    const { event: _contextEvent, ...fields } = sanitizeContext(context);
    const dropped = droppedContextFields(context);
    const payload = {
      event: sanitizeDiagnosticText(event),
      ...fields,
      ...(dropped.length > 0
        ? {
            contextFieldsDropped: sanitizeDiagnosticText(
              dropped.join(","),
            ).slice(0, maxDiagnosticContextTextLength),
          }
        : {}),
      ...(error === undefined ? {} : errorDetails(error)),
    };
    printDiagnostic(level, `[diagnostic] ${JSON.stringify(payload)}`);
    printed = true;
    if (dropped.length > 0) fieldCapListener?.(event, dropped);
    report(level, payload);
  } catch {
    // diagnostic-allow-silent: logging must never break application control
    // flow. If the line itself failed, a minimal one keeps level and event.
    if (!printed) printFallbackDiagnostic(level, event);
  }
}

function printDiagnostic(level: DiagnosticLevel, line: string): void {
  if (level === "error") globalThis.console.error(line);
  else if (level === "warn") globalThis.console.warn(line);
  else globalThis.console.info(line);
}

function printFallbackDiagnostic(level: DiagnosticLevel, event: string): void {
  try {
    printDiagnostic(
      level,
      `[diagnostic] ${JSON.stringify({ event: sanitizeDiagnosticText(event), diagnosticFailed: true })}`,
    );
  } catch {
    // diagnostic-allow-silent: the console itself failed; nothing can print.
  }
}

// Detection logs for conditions that, once true, would otherwise repeat on
// every read (for example a corrupt stored record). A key logs once, then stays
// quiet until 500 newer distinct keys have logged after it: at capacity only
// the oldest key is forgotten, so memory is bounded and a key can only repeat
// after that many other reports, never because the cache was wiped.
const loggedOnceKeys = new Set<string>();
const maxLoggedOnceKeys = 500;

/** Logs like logDiagnostic, but once per `key` (see the eviction rule above). */
export function logDiagnosticOnce(
  key: string,
  level: DiagnosticLevel,
  event: string,
  context: DiagnosticContext,
  error?: unknown,
): boolean {
  const onceKey = `${event}:${key}`;
  if (loggedOnceKeys.has(onceKey)) return false;
  if (loggedOnceKeys.size >= maxLoggedOnceKeys) {
    const oldest = loggedOnceKeys.values().next().value;
    if (oldest !== undefined) loggedOnceKeys.delete(oldest);
  }
  loggedOnceKeys.add(onceKey);
  logDiagnostic(level, event, context, error);
  return true;
}

/** Test helper: forget which once-only diagnostics were already logged. */
export function resetDiagnosticOnceKeys(): void {
  loggedOnceKeys.clear();
}
