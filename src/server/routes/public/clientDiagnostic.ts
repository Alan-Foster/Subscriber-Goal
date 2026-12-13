import express, {
  type Request,
  type RequestHandler,
  type Router,
} from "express";
import { context, redis } from "@devvit/web/server";
import { apiRoutes } from "../../../shared/routes";
import { logDiagnostic } from "../../../shared/diagnostics";
import { parseClientDiagnosticReport } from "../../../shared/clientDiagnosticReport";
import type { RedisClient } from "../../types";
import { localizedError, rejectRequest, requestHeader } from "./request";

// Browser diagnostics reach devvit logs only through this route (the Devvit
// logs page covers server console output only). Every request is counted
// before its body is checked, so neither valid nor malformed reports can
// flood the 5,000-event log budget: each sender gets `perSenderLimit`
// reports a minute and the installation gets `perInstallationLimit`. Drops
// are summarized at most once per installation every `dropLogWindowMs`.
export const clientDiagnosticLimits = {
  perSenderLimit: 6,
  perInstallationLimit: 30,
  windowMs: 60_000,
  /** Counters outlive their minute so a late report still finds its TTL. */
  ttlMs: 120_000,
  dropLogWindowMs: 600_000,
  dropLogTtlMs: 1_200_000,
  /** A report is under 300 bytes; anything larger is rejected unread. */
  maxBodyBytes: 1024,
} as const;

const workflow = "client_diagnostic";

/**
 * Key strings: `client_diagnostic_rate_v1:<scope>:<window>`, expiring. The
 * window is the minute number, or the 10-minute number for `drop_log`.
 */
export const clientDiagnosticRateKey = (scope: string, window: number) =>
  `client_diagnostic_rate_v1:${scope}:${window}`;

type Limit = "sender" | "installation";

/**
 * Counts one report in the current window. The key is created with its
 * expiry in one SET NX, so an interrupted write never leaves a counter
 * without a TTL; the INCR keeps that TTL. If the key expired between the two
 * calls, INCR recreates it at 1, and EXPIRE restores the TTL.
 */
async function countReport(
  store: RedisClient,
  key: string,
  nowMs: number,
  ttlMs: number = clientDiagnosticLimits.ttlMs,
): Promise<number> {
  const expiration = new Date(nowMs + ttlMs);
  await store.set(key, "0", { nx: true, expiration });
  const count = await store.incrBy(key, 1);
  if (count === 1) await store.expire(key, ttlMs / 1000);
  return count;
}

function senderScope(req: Request): string {
  if (context.userId) return `user:${context.userId}`;
  const visitor = requestHeader(req, "X-SG-Visitor-ID");
  return visitor ? `visitor:${visitor.toLowerCase()}` : "anonymous";
}

/** Returns the limit the report exceeded, or undefined when it may pass. */
async function exceededLimit(
  req: Request,
  nowMs: number,
): Promise<{ limit: Limit; count: number; max: number } | undefined> {
  const minute = Math.floor(nowMs / clientDiagnosticLimits.windowMs);
  const sender = await countReport(
    redis,
    clientDiagnosticRateKey(senderScope(req), minute),
    nowMs,
  );
  const senderMax = clientDiagnosticLimits.perSenderLimit;
  if (sender > senderMax)
    return { limit: "sender", count: sender, max: senderMax };
  const installation = await countReport(
    redis,
    clientDiagnosticRateKey("installation", minute),
    nowMs,
  );
  const installationMax = clientDiagnosticLimits.perInstallationLimit;
  if (installation > installationMax) {
    return { limit: "installation", count: installation, max: installationMax };
  }
  return undefined;
}

/**
 * Logs a drop summary at most once per installation every 10 minutes,
 * however many senders are dropped, so the drop log has a fixed bound.
 */
async function logDroppedReport(limit: Limit, nowMs: number): Promise<void> {
  const { dropLogWindowMs, dropLogTtlMs } = clientDiagnosticLimits;
  const window = Math.floor(nowMs / dropLogWindowMs);
  const key = clientDiagnosticRateKey("drop_log", window);
  if ((await countReport(redis, key, nowMs, dropLogTtlMs)) !== 1) return;
  logDiagnostic("info", "client_diagnostic_dropped", {
    route: apiRoutes.clientDiagnostic,
    workflow,
    reason: `${limit}_limit`,
    windowMinutes: dropLogWindowMs / 60_000,
    postId: context.postId,
  });
}

// The global body parsers skip this route, so its body is read here with a
// small limit, after the request has been counted (see `readBoundedBody`).
const readText = express.text({
  type: () => true,
  limit: clientDiagnosticLimits.maxBodyBytes,
});

const bodyErrors = new WeakMap<Request, string>();

/** Reads the body as text; a parser error is kept for the counted handler. */
const readBoundedBody: RequestHandler = (req, res, next) => {
  void readText(req, res, (error?: unknown) => {
    if (error) {
      const tooLarge =
        typeof error === "object" &&
        error !== null &&
        (error as { type?: unknown }).type === "entity.too.large";
      bodyErrors.set(req, tooLarge ? "body_too_large" : "body_unreadable");
    }
    next();
  });
};

/** Runs a global body parser on every route except this one. */
export function skipClientDiagnosticRoute(
  parser: RequestHandler,
): RequestHandler {
  return (req, res, next) => {
    if (req.path === apiRoutes.clientDiagnostic) {
      next();
      return;
    }
    void parser(req, res, next);
  };
}

/** The report body as an object, or the reason it can't be one. */
function reportBody(req: Request): { body: unknown } | { reason: string } {
  const bodyError = bodyErrors.get(req);
  if (bodyError) return { reason: bodyError };
  if (typeof req.body !== "string") return { body: req.body };
  try {
    return { body: JSON.parse(req.body) as unknown };
  } catch {
    // diagnostic-allow-silent: the caller rejects the request and logs
    // api_request_rejected with reason invalid_json.
    return { reason: "invalid_json" };
  }
}

// The counter-failure warning prints once a minute per server instance.
let lastLimitFailureMinute: number | undefined;

export function registerClientDiagnosticRoutes(router: Router): void {
  router.post(
    apiRoutes.clientDiagnostic,
    readBoundedBody,
    async (req, res): Promise<void> => {
      if (!(await withinLimits(req, res))) return;
      const body = reportBody(req);
      const parsed =
        "reason" in body
          ? ({ ok: false, reason: body.reason } as const)
          : parseClientDiagnosticReport(body.body);
      if (!parsed.ok) {
        rejectRequest(
          res,
          {
            route: apiRoutes.clientDiagnostic,
            workflow,
            status: parsed.reason === "body_too_large" ? 413 : 400,
            reason: parsed.reason,
            postId: context.postId,
          },
          localizedError("errors.api.invalidRequest"),
        );
        return;
      }
      const { level, event, ...fields } = parsed.report;
      logDiagnostic(level, "client_diagnostic", {
        route: apiRoutes.clientDiagnostic,
        clientEvent: event,
        ...fields,
        ...(fields.workflow ? {} : { workflow: "client" }),
        postId: context.postId,
      });
      res.status(204).end();
    },
  );
}

/** Counts the request; answers 429 or 503 and returns false when it can't pass. */
async function withinLimits(
  req: Request,
  res: express.Response,
): Promise<boolean> {
  const nowMs = Date.now();
  try {
    const exceeded = await exceededLimit(req, nowMs);
    if (!exceeded) return true;
    await logDroppedReport(exceeded.limit, nowMs);
    res.status(429).json(localizedError("errors.api.requestFailed"));
    return false;
  } catch (error) {
    // Fail closed: without a working counter nothing bounds the volume.
    const minute = Math.floor(nowMs / clientDiagnosticLimits.windowMs);
    if (minute !== lastLimitFailureMinute) {
      lastLimitFailureMinute = minute;
      logDiagnostic(
        "warn",
        "client_diagnostic_limit_failed",
        { route: apiRoutes.clientDiagnostic, workflow, phase: "rate_limit" },
        error,
      );
    }
    res.status(503).json(localizedError("errors.api.requestFailed"));
    return false;
  }
}
