import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clientDiagnosticEvents,
  clientDiagnosticWorkflows,
  parseClientDiagnosticReport,
  toClientDiagnosticReport,
} from "./clientDiagnosticReport";

const clientSources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return clientSources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });

describe("client diagnostic report", () => {
  it("keeps only registered events, workflows and error categories", () => {
    expect(
      toClientDiagnosticReport({
        level: "error",
        payload: {
          event: "cta_click_tracking_failed",
          workflow: "after_subscribe_cta",
          phase: "http_error",
          status: 503,
          errorName: "TypeError",
          errorMessage: "fetch failed for https://discord.com/invite/secret",
          destination: "https://discord.com/invite/secret",
          postId: "t3_post",
          reason: "has free text in it",
        },
      }),
    ).toEqual({
      level: "error",
      event: "cta_click_tracking_failed",
      workflow: "after_subscribe_cta",
      phase: "http_error",
      status: 503,
      errorName: "TypeError",
    });
  });

  it("reports the retry helper's request path as its route name", () => {
    const report = (workflow: string) =>
      toClientDiagnosticReport({
        level: "error",
        payload: { event: "client_request_failed", workflow, phase: "timeout" },
      });
    expect(report("/api/init")?.workflow).toBe("init");
    expect(report("/api/statistics?hours=24")?.workflow).toBe("statistics");
    expect(report("/api/after-subscribe-target")?.workflow).toBe(
      "afterSubscribeTarget",
    );
    expect(report("/api/unknown")?.workflow).toBeUndefined();
  });

  it("drops ID-shaped values and maps unknown error names to other", () => {
    expect(
      toClientDiagnosticReport({
        level: "warn",
        payload: {
          event: "subscribe_api_error",
          workflow: "not_a_workflow",
          phase: "t2_abc123",
          reason: "123e4567-e89b",
          errorName: "MyCustomError_t2_abc",
        },
      }),
    ).toEqual({
      level: "warn",
      event: "subscribe_api_error",
      errorName: "other",
    });
  });

  it("sends nothing for an unregistered event", () => {
    expect(
      toClientDiagnosticReport({
        level: "warn",
        payload: { event: "made_up" },
      }),
    ).toBeUndefined();
  });

  it.each([
    [null, "body_not_object"],
    [[], "body_not_object"],
    [
      { level: "warn", event: "subscribe_api_error", extra: "y" },
      "unknown_field",
    ],
    [{ level: "info", event: "subscribe_api_error" }, "invalid_level"],
    [{ level: "warn", event: "made_up_event" }, "unknown_event"],
    [
      { level: "warn", event: "subscribe_api_error", workflow: "t2_user" },
      "unknown_workflow",
    ],
    [
      { level: "warn", event: "subscribe_api_error", errorName: "Secret" },
      "unknown_error_name",
    ],
    [
      { level: "warn", event: "subscribe_api_error", phase: "post_t3_abc" },
      "invalid_phase",
    ],
    [
      { level: "warn", event: "subscribe_api_error", reason: "user 1234567" },
      "invalid_reason",
    ],
    [
      { level: "warn", event: "subscribe_api_error", status: 1.5 },
      "invalid_status",
    ],
    [
      { level: "warn", event: "subscribe_api_error", status: 1000 },
      "invalid_status",
    ],
  ])("rejects %j as %s", (body, reason) => {
    expect(parseClientDiagnosticReport(body)).toEqual({ ok: false, reason });
  });

  it("accepts the report the client builds", () => {
    const report = {
      level: "warn",
      event: "client_request_failed",
      workflow: "refresh",
      phase: "http_error",
      errorName: "other",
      status: 429,
    } as const;
    expect(parseClientDiagnosticReport(report)).toEqual({ ok: true, report });
  });

  it("registers every warn/error event and workflow the client logs", () => {
    const events = new Set<string>(clientDiagnosticEvents);
    // Logged at info by a call whose level depends on the outcome.
    const infoOnlyEvents = new Set(["subscription_reconciliation_aborted"]);
    const workflows = new Set(clientDiagnosticWorkflows);
    const missing: string[] = [];
    for (const file of clientSources(
      join(globalThis.process.cwd(), "src", "client"),
    )) {
      const source = readFileSync(file, "utf8");
      for (const call of source.matchAll(
        /logDiagnostic\(\s*([\s\S]*?),\s*([\s\S]*?),\s*\{/g,
      )) {
        const [, level = "", eventExpression = ""] = call;
        if (level.trim() === '"info"') continue;
        // Event names are snake_case with at least one underscore; an
        // info-only branch of a ternary-level call is listed below.
        for (const [, event = ""] of eventExpression.matchAll(
          /"([a-z0-9]+(?:_[a-z0-9]+)+)"/g,
        )) {
          if (!events.has(event) && !infoOnlyEvents.has(event)) {
            missing.push(`${file}: event ${event}`);
          }
        }
      }
      for (const [, workflow = ""] of source.matchAll(
        /workflow:\s*"([^"]+)"/g,
      )) {
        if (!workflows.has(workflow))
          missing.push(`${file}: workflow ${workflow}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
