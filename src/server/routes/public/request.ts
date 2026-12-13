import type { Request, Response } from "express";
import { context } from "@devvit/web/server";
import type { ErrorResponse } from "../../../shared/types/api";
import { translate, type MessageKey } from "../../../shared/i18n/catalog";
import { logDiagnostic } from "../../../shared/diagnostics";

export const localizedError = (
  messageKey: MessageKey,
  messageParams: Record<string, string | number> = {},
): ErrorResponse => ({
  status: "error",
  message: translate("en", messageKey, messageParams),
  messageKey,
  ...(Object.keys(messageParams).length > 0 ? { messageParams } : {}),
});

export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const requestHeader = (
  req: Request,
  name: string,
): string | undefined => {
  const value = req.header?.(name)?.trim();
  return value && uuidPattern.test(value) ? value : undefined;
};

export const visitorIdentity = (req: Request): string | undefined =>
  context.userId ?? requestHeader(req, "X-SG-Visitor-ID");

type RejectionStatus = 400 | 401 | 403 | 413 | 429;

/** Why a public route refused a request: logged once, with no body or identity. */
export type RequestRejection = {
  route: string;
  workflow: string;
  status: RejectionStatus;
  /** A stable snake_case reason, for example `login_required`. */
  reason: string;
  postId?: string | undefined;
};

/** Logs `api_request_rejected` at info, then sends the 4xx response. */
export function rejectRequest(
  res: Response,
  rejection: RequestRejection,
  body: ErrorResponse,
): void {
  logDiagnostic("info", "api_request_rejected", rejection);
  res.status(rejection.status).json(body);
}

/**
 * Builds a route's rejecter from its table of reasons, each with the status
 * and message the route already returned, so every call site stays one line.
 */
export function createRequestRejecter<Reason extends string>(
  route: string,
  workflow: string,
  reasons: Readonly<Record<Reason, readonly [RejectionStatus, MessageKey]>>,
): (res: Response, reason: Reason, postId?: string) => void {
  return (res, reason, postId) => {
    const [status, messageKey] = reasons[reason];
    rejectRequest(
      res,
      { route, workflow, status, reason, postId },
      localizedError(messageKey),
    );
  };
}
