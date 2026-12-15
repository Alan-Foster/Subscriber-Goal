import type {
  ErrorRequestHandler,
  Request,
  RequestHandler,
  Response,
} from "express";
import type { UiResponse } from "@devvit/web/shared";
import type { ErrorResponse } from "../../shared/types/api";
import { context, reddit } from "@devvit/web/server";
import {
  createOperationId,
  logDiagnostic,
  sanitizeDiagnosticText,
} from "../../shared/diagnostics";
import { apiRoutes } from "../../shared/routes";
import { resolveAppLanguage, translate } from "../../shared/i18n/catalog";

// Express recognizes error middleware by its four parameters, so `_next`
// stays in the signature even though this handler never delegates.
export const unhandledRequestErrorHandler: ErrorRequestHandler = async (
  error,
  req,
  res,
  _next,
) => {
  const operationId = createOperationId("request");
  logDiagnostic(
    "error",
    "unhandled_request_error",
    {
      operationId,
      route: req.path,
      phase: "unhandled",
      postId: context.postId,
      status: 500,
      method: req.method,
    },
    error,
  );

  // Headers already sent: end the request the way Express would, but without
  // delegating, so Express doesn't print the raw error a second time.
  if (res.headersSent) {
    closeUnfinishedResponse(req, res);
    return;
  }
  try {
    await sendErrorResponse(req, res, operationId);
  } catch (responseError) {
    logDiagnostic(
      "warn",
      "request_error_response_failed",
      { operationId, route: req.path, phase: "response" },
      responseError,
    );
    sendBareFailure(req, res);
  }
};

// A response that already finished is left alone (its connection may serve
// the next request); a partial one can't be completed, so its socket closes.
function closeUnfinishedResponse(req: Request, res: Response): void {
  if (!res.writableEnded) req.socket?.destroy();
}

// Body headers the route (or the failed error writer) may have staged; a bare
// response that kept them would promise a body it never sends.
const staleBodyHeaders = [
  "Content-Length",
  "Content-Type",
  "Content-Encoding",
  "Transfer-Encoding",
  "ETag",
];

// The full error response failed: send a bare, explicitly empty 500 if
// nothing was written yet, otherwise close the partial response.
function sendBareFailure(req: Request, res: Response): void {
  if (res.headersSent) {
    closeUnfinishedResponse(req, res);
    return;
  }
  try {
    for (const header of staleBodyHeaders) res.removeHeader(header);
    res.status(500).setHeader("Content-Length", "0");
    res.end();
  } catch {
    // diagnostic-allow-silent: request_error_response_failed was logged above.
    req.socket?.destroy();
  }
}

async function sendErrorResponse(
  req: Request,
  res: Response,
  operationId: string,
): Promise<void> {
  if (
    req.path.startsWith("/internal/menu/") ||
    req.path.startsWith("/internal/form/")
  ) {
    let language = resolveAppLanguage(undefined);
    try {
      language = resolveAppLanguage(
        (await reddit.getCurrentSubreddit()).language,
      );
    } catch (languageError) {
      logDiagnostic(
        "warn",
        "request_error_language_resolution_failed",
        {
          operationId,
          route: req.path,
          phase: "language_resolution",
        },
        languageError,
      );
    }
    res.status(200).json({
      showToast: translate(language, "errors.request.actionFailed", {
        operationId,
      }),
    } satisfies UiResponse);
    return;
  }
  res.status(req.path.startsWith("/api/") ? 503 : 500).json({
    status: "error",
    message: translate("en", "errors.request.failed", { operationId }),
    messageKey: "errors.request.failed",
    messageParams: { operationId },
  } satisfies ErrorResponse);
}

// Logging only: one line per user action (subscribe, moderator menus and
// forms) with its duration and, for menus and forms, what the moderator was
// shown next: the next form's name or the toast text. Like init, refresh
// exposes timing in a header to avoid a log line per poll.
export const userActionTimingLogger: RequestHandler = (req, res, next) => {
  if (req.method === "GET" && req.path === apiRoutes.refresh) {
    const start = performance.now();
    const json = res.json.bind(res);
    let postKind: string | undefined;
    // Keep failures on their existing diagnostic path.
    res.once("finish", () => {
      if (res.statusCode === 200 && Math.random() < 0.01) {
        logDiagnostic("info", "refresh_served", {
          workflow: "refresh",
          route: apiRoutes.refresh,
          postKind,
          ms: Math.round(performance.now() - start),
          status: res.statusCode,
        });
      }
    });
    res.json = (body: unknown) => {
      const height = (body as { state?: { postHeight?: unknown } } | null)
        ?.state?.postHeight;
      if (
        height === "tiny" ||
        height === "cta" ||
        height === "short" ||
        height === "regular"
      )
        postKind = height;
      res.setHeader(
        "Server-Timing",
        `total;dur=${(performance.now() - start).toFixed(1)}`,
      );
      return json(body);
    };
    next();
    return;
  }
  const isUiRoute =
    req.path.startsWith("/internal/menu/") ||
    req.path.startsWith("/internal/form/");
  if (!isUiRoute && req.path !== apiRoutes.subscribe) {
    next();
    return;
  }
  const requestStartedAt = Date.now();
  let shown = "";
  if (isUiRoute) {
    const sendJson = res.json.bind(res);
    res.json = (body: unknown) => {
      shown = describeUiResponse(body);
      return sendJson(body);
    };
  }
  res.on("finish", () =>
    console.info(
      `[timing] route=${req.path} ms=${Date.now() - requestStartedAt} status=${res.statusCode}${shown}`,
    ),
  );
  next();
};

function describeUiResponse(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const ui = body as {
    showForm?: { name?: unknown };
    showToast?: unknown;
  };
  const form =
    typeof ui.showForm?.name === "string" ? ` form=${ui.showForm.name}` : "";
  const toastText =
    typeof ui.showToast === "string"
      ? ui.showToast
      : (ui.showToast as { text?: unknown } | undefined)?.text;
  const toast =
    typeof toastText === "string"
      ? ` toast=${JSON.stringify(sanitizeDiagnosticText(toastText).slice(0, 120))}`
      : "";
  return form + toast;
}
