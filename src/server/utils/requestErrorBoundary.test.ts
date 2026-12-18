import type { NextFunction, Request, Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  getCurrentSubreddit: vi.fn(async () => ({ language: "en" })),
}));

vi.mock("@devvit/web/server", () => ({
  context: { postId: "t3_post" },
  reddit: { getCurrentSubreddit: hoisted.getCurrentSubreddit },
}));

import express from "express";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import {
  unhandledRequestErrorHandler,
  userActionTimingLogger,
} from "./requestErrorBoundary";

const invoke = async (path: string, headersSent = false) => {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const next = vi.fn();
  await unhandledRequestErrorHandler(
    new Error("route exploded"),
    { path, method: "POST" } as Request,
    { status, json, headersSent } as unknown as Response,
    next as NextFunction,
  );
  return { json, status, next };
};

describe("unhandled request error boundary", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs and returns a valid internal UI toast", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await invoke("/internal/form/delete-goal");
    expect(result.status).toHaveBeenCalledWith(200);
    expect(result.json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("Reference: request-"),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(/unhandled_request_error.*route exploded.*stack/),
    );
  });

  it("returns JSON 503 for uncaught public API failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await invoke("/api/refresh");
    expect(result.status).toHaveBeenCalledWith(503);
    expect(result.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        message: expect.stringContaining("Reference: request-"),
      }),
    );
    expect(errorSpy).toHaveBeenCalledOnce();
  });

  it("ends the request itself, without delegating, when headers were already sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const destroy = vi.fn();
    const next = vi.fn();
    await unhandledRequestErrorHandler(
      new Error("route exploded"),
      {
        path: "/api/refresh",
        method: "POST",
        socket: { destroy },
      } as unknown as Request,
      { headersSent: true, status: vi.fn() } as unknown as Response,
      next as NextFunction,
    );
    expect(next).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("leaves a finished response's connection open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const destroy = vi.fn();
    await unhandledRequestErrorHandler(
      new Error("after the response"),
      {
        path: "/api/refresh",
        method: "POST",
        socket: { destroy },
      } as unknown as Request,
      {
        headersSent: true,
        writableEnded: true,
        status: vi.fn(),
      } as unknown as Response,
      vi.fn() as NextFunction,
    );
    expect(destroy).not.toHaveBeenCalled();
  });

  it("does not throw when headers were sent and there is no socket", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(invoke("/api/refresh", true)).resolves.toBeDefined();
  });

  it("logs a failed error response once instead of throwing it to Express", async () => {
    const bareStatus = vi.fn();
    const end = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const next = vi.fn();
    await expect(
      unhandledRequestErrorHandler(
        new Error("route exploded"),
        { path: "/api/refresh", method: "POST" } as Request,
        {
          headersSent: false,
          removeHeader: vi.fn(),
          setHeader: vi.fn(),
          end,
          status: (code: number) =>
            code === 500
              ? (bareStatus(code), { setHeader: vi.fn() })
              : {
                  json: () => {
                    throw new Error("serialization failed");
                  },
                },
        } as unknown as Response,
        next as NextFunction,
      ),
    ).resolves.toBeUndefined();
    expect(next).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('"event":"request_error_response_failed"'),
    );
    expect(bareStatus).toHaveBeenCalledWith(500);
    expect(end).toHaveBeenCalledOnce();
  });
});

describe("unhandled request error boundary through Express", () => {
  afterEach(() => vi.restoreAllMocks());

  // Express 5's final handler prints the raw error unless env is "test"
  // (vitest's NODE_ENV), so the app runs in production mode here.
  async function requestThrowingRoute(
    mode: boolean | "stale_length_and_failing_json",
  ) {
    const app = express();
    app.set("env", "production");
    app.get("/api/late", (_req, res) => {
      if (mode === true) res.write("partial");
      if (mode === "stale_length_and_failing_json") {
        res.setHeader("Content-Length", "50");
        res.setHeader("Content-Type", "application/json");
        res.json = () => {
          throw new Error("serialization failed");
        };
      }
      throw new Error("late failure for u/alice");
    });
    app.use(unhandledRequestErrorHandler);
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      return await new Promise<{
        status?: number | undefined;
        closedEarly: boolean;
      }>((resolve) => {
        const req = request(
          { host: "127.0.0.1", port, path: "/api/late" },
          (res) => {
            res.on("data", () => undefined);
            res.on("end", () =>
              resolve({ status: res.statusCode, closedEarly: false }),
            );
            res.on("error", () =>
              resolve({ status: res.statusCode, closedEarly: true }),
            );
            res.on("aborted", () =>
              resolve({ status: res.statusCode, closedEarly: true }),
            );
          },
        );
        req.on("error", () => resolve({ closedEarly: true }));
        req.end();
      });
    } finally {
      // Let any scheduled Express error logging run before counting lines.
      await new Promise((resolve) => setTimeout(resolve, 20));
      server.close();
    }
  }

  it("prints one sanitized line when the route fails before writing (positive control)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await requestThrowingRoute(false);
    expect(result.status).toBe(503);
    expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
      expect.stringMatching(
        /^\[diagnostic\] .*"event":"unhandled_request_error".*u\/\[redacted\]/,
      ),
    ]);
  });

  it("sends a complete, empty 500 when the error response fails after the route staged body headers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await requestThrowingRoute("stale_length_and_failing_json");
    expect(result).toEqual({ status: 500, closedEarly: false });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('"event":"request_error_response_failed"'),
    );
  });

  it("prints one sanitized line and closes the connection when headers were sent", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await requestThrowingRoute(true);
    expect(result.closedEarly).toBe(true);
    const lines = error.mock.calls.map((call) => String(call[0]));
    expect(lines).toEqual([
      expect.stringMatching(
        /^\[diagnostic\] .*"event":"unhandled_request_error"/,
      ),
    ]);
    expect(lines.join("\n")).not.toContain("alice");
  });
});

describe("user action timing logger", () => {
  afterEach(() => vi.restoreAllMocks());

  async function post(path: string, body: unknown) {
    const app = express();
    app.use(userActionTimingLogger);
    app.post(path, (_req, res) => {
      res.json(body);
    });
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
      });
      const received: unknown = await response.json();
      // Let the finish listener run.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return received;
    } finally {
      server.close();
    }
  }

  it("logs the next form and the toast a create-goal step showed, and sends the body unchanged", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const formBody = {
      showToast: { text: "Saved for u/alice", appearance: "neutral" },
      showForm: { name: "createSubscriberGoalForm", form: { fields: [] } },
    };

    await expect(
      post("/internal/form/create-goal/setup", formBody),
    ).resolves.toEqual(formBody);

    const line = String(info.mock.calls.at(-1)?.[0]);
    expect(line).toMatch(
      /^\[timing\] route=\/internal\/form\/create-goal\/setup ms=\d+ status=200 form=createSubscriberGoalForm toast="Saved for u\/\[redacted\]"$/,
    );
  });

  it("logs subscribe timing without the body, and ignores other routes", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await post("/api/subscribe", { type: "subscribe" });
    await post("/api/refresh", { type: "refresh" });

    const lines = info.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[timing\] route=\/api\/subscribe ms=\d+ status=200$/,
    );
  });

  it("handles concurrent request timing logs independently without mixing routes", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await Promise.all([
      post("/api/subscribe", { type: "subscribe" }),
      post("/internal/form/create-goal/setup", { showToast: "ok" }),
    ]);

    const lines = info.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(2);
    expect(lines.some((line) => line.includes("route=/api/subscribe"))).toBe(
      true,
    );
    expect(
      lines.some((line) =>
        line.includes("route=/internal/form/create-goal/setup"),
      ),
    ).toBe(true);
  });
});
