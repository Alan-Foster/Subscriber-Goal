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

  it("delegates after logging when headers were already sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await invoke("/api/refresh", true);
    expect(result.next).toHaveBeenCalledWith(expect.any(Error));
    expect(result.status).not.toHaveBeenCalled();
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
});
