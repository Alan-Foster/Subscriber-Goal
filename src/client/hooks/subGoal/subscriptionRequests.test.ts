// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiRoutes } from "../../../shared/routes";
import { installClientDiagnosticReporter } from "../../utils/clientDiagnosticReporter";
import { requestSubscribeJson } from "./subscriptionRequests";

// R-W2-01: a failed Join request reaches devvit logs through the client
// report route, once per failure kind, and the caller's result is unchanged.
describe("requestSubscribeJson reporting", () => {
  let uninstall: () => void;
  let send: ReturnType<typeof vi.fn<(body: string) => Promise<unknown>>>;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    send = vi.fn(() => Promise.resolve());
    uninstall = installClientDiagnosticReporter({ send });
  });

  afterEach(() => {
    uninstall();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const respond = (status: number, body: string, contentType: string) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(body, {
            status,
            headers: { "content-type": contentType },
          }),
        ),
      ),
    );

  const join = () =>
    requestSubscribeJson(apiRoutes.subscribe, {
      method: "POST",
      body: JSON.stringify({ attemptId: "attempt", shareUsername: true }),
    });

  const reports = () => send.mock.calls.map(([body]) => JSON.parse(body));

  it.each([
    [
      "HTML gateway page",
      502,
      "<html>Bad gateway for u/someone</html>",
      "text/html",
      {
        level: "warn",
        event: "subscribe_non_json_response",
        workflow: "subscribe",
        phase: "protocol",
        status: 502,
      },
      "protocol",
    ],
    [
      "429 JSON error",
      429,
      JSON.stringify({ status: "error", message: "slow down u/someone" }),
      "application/json",
      {
        level: "warn",
        event: "subscribe_api_error",
        workflow: "subscribe",
        phase: "http_error",
        status: 429,
      },
      "api",
    ],
    [
      "503 JSON error",
      503,
      JSON.stringify({ status: "error", message: "unavailable" }),
      "application/json",
      {
        level: "warn",
        event: "subscribe_api_error",
        workflow: "subscribe",
        phase: "http_error",
        status: 503,
      },
      "api",
    ],
  ])(
    "reports a %s once and keeps the result",
    async (_label, status, body, contentType, expected, errorKind) => {
      respond(status, body, contentType);

      const first = await join();
      const second = await join();

      expect(first).toMatchObject({ data: null, errorKind, status });
      expect(second).toEqual(first);
      expect(reports()).toEqual([expected]);
      expect(JSON.stringify(reports())).not.toContain("someone");
    },
  );

  it("reports a network failure with only the error name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("Failed to fetch u/someone"))),
    );

    const result = await join();

    expect(result).toMatchObject({ data: null, errorKind: "network" });
    expect(reports()).toEqual([
      {
        level: "error",
        event: "subscribe_network_error",
        workflow: "subscribe",
        phase: "network",
        errorName: "TypeError",
      },
    ]);
  });

  it("sends nothing for a successful Join", async () => {
    respond(200, JSON.stringify({ type: "subscribe" }), "application/json");

    const result = await join();

    expect(result.errorKind).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
