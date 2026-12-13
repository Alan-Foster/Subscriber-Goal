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

  // Headers already sent: end the request the way Express would (destroy the
  // socket), but without delegating, so Express doesn't print the raw error a
  // second time. Express is told nothing more about this request.
  if (res.headersSent) {
    req.socket?.destroy();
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
    req.socket?.destroy();
  }
};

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
// shown next: the next form's name or the toast text. Page loads and refresh
// polling are left out to keep log volume low. The response is sent unchanged.
export const userActionTimingLogger: RequestHandler = (req, res, next) => {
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
