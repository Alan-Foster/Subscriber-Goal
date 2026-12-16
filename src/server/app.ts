import { logDiagnostic } from "../shared/diagnostics";
import express, { type Express } from "express";
import { createTelemetryRouter } from "@devvit/analytics/server/reddit";
import { registerInternalSystemRoutes } from "./routes/internalSystem";
import { registerInternalUiRoutes } from "./routes/internalUi";
import { registerPublicApiRoutes } from "./routes/publicApi";
import { skipClientDiagnosticRoute } from "./routes/public/clientDiagnostic";
import {
  unhandledRequestErrorHandler,
  userActionTimingLogger,
} from "./utils/requestErrorBoundary";

/**
 * Builds the Express app: body parsers, telemetry, timing, routes and the
 * request error boundary. The client diagnostic route reads its own body
 * with a small limit after counting the request, so every global parser,
 * including the telemetry router's, skips it.
 */
export function createApp(): Express {
  const app = express();

  app.use(skipClientDiagnosticRoute(express.json()));
  app.use(skipClientDiagnosticRoute(express.urlencoded({ extended: true })));
  app.use(skipClientDiagnosticRoute(express.text()));
  // The telemetry router runs its own express.json() on every path.
  app.use(skipClientDiagnosticRoute(createTelemetryRouter()));

  app.use(userActionTimingLogger);

  const router = express.Router();

  registerPublicApiRoutes(router);
  registerInternalSystemRoutes(router);
  registerInternalUiRoutes(router);

  app.use(router);
  app.use("/internal", (req, _res, next) => {
    logDiagnostic("warn", "internal_route_unmatched", {
      workflow: "internal_routing",
      method: req.method,
      route: req.baseUrl + req.path,
      status: 404,
    });
    next();
  });
  app.use(unhandledRequestErrorHandler);
  return app;
}
