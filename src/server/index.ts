import express from "express";
import { createTelemetryRouter } from "@devvit/analytics/server/reddit";
import { createServer, getServerPort } from "@devvit/web/server";
import { registerInternalSystemRoutes } from "./routes/internalSystem";
import { registerInternalUiRoutes } from "./routes/internalUi";
import { registerPublicApiRoutes } from "./routes/publicApi";
import { unhandledRequestErrorHandler } from "./utils/requestErrorBoundary";
import { logDiagnostic } from "../shared/diagnostics";
import { apiRoutes } from "../shared/routes";

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.text());
app.use(createTelemetryRouter());

// Logging only: one line with the duration of each user action (subscribe,
// moderator menus and forms), to compare with posts-updater cron step times.
// Page loads and refresh polling are left out to keep log volume low.
app.use((req, res, next) => {
  if (
    req.path === apiRoutes.subscribe ||
    req.path.startsWith("/internal/menu/") ||
    req.path.startsWith("/internal/form/")
  ) {
    const requestStartedAt = Date.now();
    res.on("finish", () =>
      console.info(
        `[timing] route=${req.path} ms=${Date.now() - requestStartedAt} status=${res.statusCode}`,
      ),
    );
  }
  next();
});

const router = express.Router();

registerPublicApiRoutes(router);
registerInternalSystemRoutes(router);
registerInternalUiRoutes(router);

app.use(router);
app.use(unhandledRequestErrorHandler);

const port = getServerPort();

const server = createServer(app);
server.on("error", (error) =>
  logDiagnostic("error", "server_error", { workflow: "server" }, error),
);
server.listen(port);
