import { afterEach, describe, expect, it, vi } from "vitest";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  installClientDiagnosticReporter,
  maxClientReportsPerPage,
} from "./clientDiagnosticReporter";

describe("client diagnostic reporter", () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    uninstall?.();
    vi.restoreAllMocks();
  });

  const install = (send: (body: string) => Promise<unknown>) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    uninstall = installClientDiagnosticReporter({ send });
  };

  it("sends each event and phase once, and never info", () => {
    const send = vi.fn((_body: string) => Promise.resolve());
    install(send);

    logDiagnostic("info", "subscription_reconciliation_attempt", {});
    logDiagnostic("warn", "subscribe_api_error", { phase: "http_error" });
    logDiagnostic("warn", "subscribe_api_error", { phase: "http_error" });
    logDiagnostic("warn", "subscribe_api_error", { phase: "gateway" });

    expect(send.mock.calls.map(([body]) => JSON.parse(body))).toEqual([
      { level: "warn", event: "subscribe_api_error", phase: "http_error" },
      { level: "warn", event: "subscribe_api_error", phase: "gateway" },
    ]);
  });

  it("stops after the per-page limit", () => {
    const send = vi.fn((_body: string) => Promise.resolve());
    install(send);

    for (let i = 0; i < maxClientReportsPerPage + 3; i += 1) {
      logDiagnostic("error", "client_request_failed", { phase: `phase_${i}` });
    }

    expect(send).toHaveBeenCalledTimes(maxClientReportsPerPage);
  });

  it("keeps failures from different requests apart (by workflow)", () => {
    const send = vi.fn((_body: string) => Promise.resolve());
    install(send);

    for (const path of ["/api/init", "/api/refresh", "/api/init"]) {
      logDiagnostic("error", "client_request_failed", {
        workflow: path,
        phase: "timeout",
      });
    }

    expect(send.mock.calls.map(([body]) => JSON.parse(body))).toEqual([
      {
        level: "error",
        event: "client_request_failed",
        workflow: "init",
        phase: "timeout",
      },
      {
        level: "error",
        event: "client_request_failed",
        workflow: "refresh",
        phase: "timeout",
      },
    ]);
  });

  it("drops a failed send without reporting it again", async () => {
    const send = vi.fn((_body: string) => Promise.reject(new Error("offline")));
    install(send);

    logDiagnostic("error", "subscribe_network_error", { phase: "network" });
    await Promise.resolve();
    await Promise.resolve();

    expect(send).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledOnce();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("posts the report to the client diagnostic route by default", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    uninstall = installClientDiagnosticReporter();

    logDiagnostic("warn", "realtime_disconnect_failed", {
      workflow: "realtime",
      phase: "disconnect",
    });

    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      "/api/client-diagnostic",
      expect.objectContaining({
        method: "POST",
        keepalive: true,
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-SG-Visitor-ID": expect.stringMatching(/^[0-9a-f-]{36}$/),
        }) as unknown,
        body: JSON.stringify({
          level: "warn",
          event: "realtime_disconnect_failed",
          workflow: "realtime",
          phase: "disconnect",
        }),
      }),
    );
  });
});
