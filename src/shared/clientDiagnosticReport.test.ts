import { describe, expect, it } from "vitest";
import {
  parseClientDiagnosticReport,
  toClientDiagnosticReport,
} from "./clientDiagnosticReport";

describe("client diagnostic report", () => {
  it("keeps only allowlisted token fields from a sanitized diagnostic", () => {
    expect(
      toClientDiagnosticReport({
        level: "error",
        payload: {
          event: "cta_click_tracking_failed",
          workflow: "cta_click",
          phase: "record",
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
      workflow: "cta_click",
      phase: "record",
      status: 503,
      errorName: "TypeError",
    });
  });

  it("drops a diagnostic whose event is not a token", () => {
    expect(
      toClientDiagnosticReport({ level: "warn", payload: { event: "a b" } }),
    ).toBeUndefined();
  });

  it.each([
    [null, "body_not_object"],
    [[], "body_not_object"],
    [{ level: "warn", event: "x", extra: "y" }, "unknown_field"],
    [{ level: "info", event: "x" }, "invalid_level"],
    [{ level: "warn", event: "x".repeat(65) }, "invalid_event"],
    [{ level: "warn", event: "x", workflow: "a/b" }, "invalid_workflow"],
    [{ level: "warn", event: "x", status: 1.5 }, "invalid_status"],
    [{ level: "warn", event: "x", status: 1000 }, "invalid_status"],
  ])("rejects %j as %s", (body, reason) => {
    expect(parseClientDiagnosticReport(body)).toEqual({ ok: false, reason });
  });

  it("accepts the report the client builds", () => {
    const report = {
      level: "warn",
      event: "subscribe_api_error",
      workflow: "subscribe",
      phase: "http_error",
      status: 429,
    } as const;
    expect(parseClientDiagnosticReport(report)).toEqual({ ok: true, report });
  });
});
