import type { Request, Response, Router } from "express";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createDevvitTest } from "@devvit/test/server/vitest";
import { redis } from "@devvit/web/server";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { apiRoutes } from "../../../shared/routes";
import { resetDiagnosticOnceKeys } from "../../../shared/diagnostics";
import { createApp } from "../../app";
import {
  clientDiagnosticLimits,
  clientDiagnosticRateKey,
  registerClientDiagnosticRoutes,
} from "./clientDiagnostic";

const test = createDevvitTest();
const nowMs = Date.UTC(2026, 11, 13, 12, 0, 30);
const minute = Math.floor(nowMs / clientDiagnosticLimits.windowMs);
const senderKey = clientDiagnosticRateKey("user:t2_testuser", minute);
const installationKey = clientDiagnosticRateKey("installation", minute);

type Handler = (req: Request, res: Response) => Promise<void>;

function routeHandler(): Handler {
  let handler: Handler | undefined;
  const router = {
    post: (path: string, ...handlers: Handler[]) => {
      if (path === apiRoutes.clientDiagnostic) handler = handlers.at(-1);
    },
  } as unknown as Router;
  registerClientDiagnosticRoutes(router);
  if (!handler) throw new Error("client diagnostic route not registered");
  return handler;
}

async function post(body: unknown): Promise<number> {
  let status = 200;
  const res = {
    status: (code: number) => {
      status = code;
      return { json: vi.fn(), end: vi.fn() };
    },
  } as unknown as Response;
  await routeHandler()(
    { body, header: () => undefined } as unknown as Request,
    res,
  );
  return status;
}

/** Sends a raw request through the real Express middleware stack. */
async function send(
  path: string,
  body: string,
  contentType = "application/json",
): Promise<number> {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          port,
          method: "POST",
          path,
          headers: { "content-type": contentType },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  } finally {
    server.close();
  }
}

const report = {
  level: "warn",
  event: "subscribe_api_error",
  workflow: "subscribe",
  phase: "http_error",
  status: 503,
};

let lines: string[];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  resetDiagnosticOnceKeys();
  lines = [];
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line: string) => {
      lines.push(`${level} ${line}`);
    });
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const logged = (event: string) =>
  lines.filter((line) => line.includes(`"event":"${event}"`));

test("re-emits a valid report with only allowlisted fields", async () => {
  expect(await post(report)).toBe(204);

  const [line] = logged("client_diagnostic");
  expect(line).toMatch(/^warn \[diagnostic\] /);
  const payload = JSON.parse(line!.replace(/^warn \[diagnostic\] /, ""));
  expect(payload).toEqual({
    event: "client_diagnostic",
    route: apiRoutes.clientDiagnostic,
    clientEvent: "subscribe_api_error",
    workflow: "subscribe",
    phase: "http_error",
    status: 503,
  });
  expect(line).not.toContain("t2_testuser");
});

test("counts each report under an expiring per-minute key", async () => {
  await post(report);
  await post(report);

  await expect(redis.get(senderKey)).resolves.toBe("2");
  await expect(redis.get(installationKey)).resolves.toBe("2");
  const expiresAtSeconds = await redis.expireTime(senderKey);
  expect(expiresAtSeconds * 1000).toBeGreaterThan(nowMs);
  expect(expiresAtSeconds * 1000).toBeLessThanOrEqual(
    nowMs + clientDiagnosticLimits.ttlMs,
  );
});

test("rejects a malformed or free-text report without echoing it", async () => {
  expect(await post({ ...report, message: "u/someone broke it" })).toBe(400);
  expect(await post({ ...report, phase: "has spaces and text" })).toBe(400);
  expect(await post("not json")).toBe(400);

  const rejected = logged("api_request_rejected");
  expect(rejected).toHaveLength(3);
  expect(rejected[0]).toContain('"reason":"unknown_field"');
  expect(rejected[1]).toContain('"reason":"invalid_phase"');
  expect(rejected[2]).toContain('"reason":"invalid_json"');
  expect(lines.join("\n")).not.toContain("someone");
  expect(lines.join("\n")).not.toContain("has spaces");
  expect(logged("client_diagnostic")).toHaveLength(0);
});

test("drops reports over the sender limit and summarizes drops once per window", async () => {
  const max = clientDiagnosticLimits.perSenderLimit;
  for (let i = 0; i < max; i += 1) expect(await post(report)).toBe(204);
  expect(await post(report)).toBe(429);
  expect(await post(report)).toBe(429);

  expect(logged("client_diagnostic")).toHaveLength(max);
  const dropped = logged("client_diagnostic_dropped");
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toContain('"reason":"sender_limit"');
  expect(dropped[0]).toContain('"windowMinutes":10');
});

test("logs one drop summary per installation per window, whoever is dropped", async () => {
  await redis.set(
    installationKey,
    String(clientDiagnosticLimits.perInstallationLimit),
  );
  for (let i = 0; i < 5; i += 1) expect(await post(report)).toBe(429);
  expect(logged("client_diagnostic_dropped")).toHaveLength(1);

  vi.setSystemTime(nowMs + clientDiagnosticLimits.dropLogWindowMs);
  await redis.set(
    clientDiagnosticRateKey(
      "installation",
      Math.floor(
        (nowMs + clientDiagnosticLimits.dropLogWindowMs) /
          clientDiagnosticLimits.windowMs,
      ),
    ),
    String(clientDiagnosticLimits.perInstallationLimit),
  );
  expect(await post(report)).toBe(429);
  expect(logged("client_diagnostic_dropped")).toHaveLength(2);
});

test("a malformed report still counts toward the limit", async () => {
  await redis.set(senderKey, String(clientDiagnosticLimits.perSenderLimit));

  expect(await post({ junk: true })).toBe(429);
  expect(logged("api_request_rejected")).toHaveLength(0);
});

test("lets exactly one of two concurrent reports through at the limit", async () => {
  await redis.set(senderKey, String(clientDiagnosticLimits.perSenderLimit - 1));

  const statuses = await Promise.all([post(report), post(report)]);

  expect(statuses.sort()).toEqual([204, 429]);
  expect(logged("client_diagnostic")).toHaveLength(1);
});

test("drops reports over the installation limit", async () => {
  await redis.set(
    installationKey,
    String(clientDiagnosticLimits.perInstallationLimit),
  );

  expect(await post(report)).toBe(429);
  expect(logged("client_diagnostic_dropped")[0]).toContain(
    '"reason":"installation_limit"',
  );
});

test("accepts a report through the Express stack", async () => {
  expect(await send(apiRoutes.clientDiagnostic, JSON.stringify(report))).toBe(
    204,
  );
  expect(logged("client_diagnostic")).toHaveLength(1);
});

test("rejects an oversized body inside the route's budget, not the error handler", async () => {
  const big = JSON.stringify({ ...report, phase: "x".repeat(4096) });

  expect(await send(apiRoutes.clientDiagnostic, big)).toBe(413);

  const rejected = logged("api_request_rejected");
  expect(rejected).toHaveLength(1);
  expect(rejected[0]).toContain('"reason":"body_too_large"');
  expect(logged("unhandled_request_error")).toHaveLength(0);
  await expect(redis.get(senderKey)).resolves.toBe("1");
});

test("rejects malformed JSON inside the route's budget", async () => {
  expect(await send(apiRoutes.clientDiagnostic, "{not json")).toBe(400);

  expect(logged("api_request_rejected")[0]).toContain(
    '"reason":"invalid_json"',
  );
  expect(logged("unhandled_request_error")).toHaveLength(0);
});

test("counts an unreadable body before rejecting it, so it is bounded too", async () => {
  await redis.set(senderKey, String(clientDiagnosticLimits.perSenderLimit));

  expect(await send(apiRoutes.clientDiagnostic, "x".repeat(4096))).toBe(429);
  expect(logged("api_request_rejected")).toHaveLength(0);
});

test("leaves JSON parsing in place for other routes", async () => {
  expect(
    await send(
      apiRoutes.notificationSettings,
      JSON.stringify({ enabled: "yes" }),
    ),
  ).toBe(400);
  expect(logged("api_request_rejected")[0]).toContain(
    '"reason":"invalid_enabled"',
  );
});

test("accepts reports again in the next window", async () => {
  await redis.set(senderKey, "99");
  expect(await post(report)).toBe(429);

  vi.setSystemTime(nowMs + clientDiagnosticLimits.windowMs);

  expect(await post(report)).toBe(204);
});

test("fails closed and warns once a minute when the counter cannot be written", async () => {
  vi.spyOn(redis, "incrBy").mockRejectedValue(new Error("redis down"));

  expect(await post(report)).toBe(503);
  expect(await post(report)).toBe(503);

  expect(logged("client_diagnostic_limit_failed")).toHaveLength(1);
  expect(logged("client_diagnostic_limit_failed")[0]).toMatch(/^warn /);
  expect(logged("client_diagnostic")).toHaveLength(0);
});
