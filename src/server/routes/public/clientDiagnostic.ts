import type { Request, Router } from "express";
import { context, redis } from "@devvit/web/server";
import { apiRoutes } from "../../../shared/routes";
import { logDiagnostic } from "../../../shared/diagnostics";
import { parseClientDiagnosticReport } from "../../../shared/clientDiagnosticReport";
import type { RedisClient } from "../../types";
import { localizedError, rejectRequest, requestHeader } from "./request";

// Browser diagnostics reach devvit logs only through this route (the Devvit
// logs page covers server console output only). Every report is counted
// before it is validated, so neither valid nor malformed reports can flood
// the 5,000-event log budget: each sender gets `perSenderLimit` reports a
// minute and the installation gets `perInstallationLimit`.
export const clientDiagnosticLimits = {
  perSenderLimit: 6,
  perInstallationLimit: 30,
  windowMs: 60_000,
  /** Counters outlive their minute so a late report still finds its TTL. */
  ttlMs: 120_000,
  /** After the first drop in a window, log every this many further drops. */
  dropLogEvery: 50,
} as const;

const workflow = "client_diagnostic";

/** Key strings: `client_diagnostic_rate_v1:<scope>:<minute>`, expiring. */
export const clientDiagnosticRateKey = (scope: string, minute: number) =>
  `client_diagnostic_rate_v1:${scope}:${minute}`;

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
): Promise<number> {
  const expiration = new Date(nowMs + clientDiagnosticLimits.ttlMs);
  await store.set(key, "0", { nx: true, expiration });
  const count = await store.incrBy(key, 1);
  if (count === 1) await store.expire(key, clientDiagnosticLimits.ttlMs / 1000);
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

/** Logs the first drop of a window, then every `dropLogEvery` drops. */
function logDroppedReport(limit: Limit, count: number, max: number): void {
  const dropped = count - max;
  if (dropped !== 1 && dropped % clientDiagnosticLimits.dropLogEvery !== 0) {
    return;
  }
  logDiagnostic("info", "client_diagnostic_dropped", {
    route: apiRoutes.clientDiagnostic,
    workflow,
    reason: `${limit}_limit`,
    limit: max,
    dropped,
    postId: context.postId,
  });
}

// The counter-failure warning prints once a minute per server instance.
let lastLimitFailureMinute: number | undefined;

export function registerClientDiagnosticRoutes(router: Router): void {
  router.post(apiRoutes.clientDiagnostic, async (req, res): Promise<void> => {
    const nowMs = Date.now();
    try {
      const exceeded = await exceededLimit(req, nowMs);
      if (exceeded) {
        logDroppedReport(exceeded.limit, exceeded.count, exceeded.max);
        res.status(429).json(localizedError("errors.api.requestFailed"));
        return;
      }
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
      return;
    }
    const parsed = parseClientDiagnosticReport(req.body);
    if (!parsed.ok) {
      rejectRequest(
        res,
        {
          route: apiRoutes.clientDiagnostic,
          workflow,
          status: 400,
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
  });
}
