import { createServer, getServerPort } from "@devvit/web/server";
import { createApp } from "./app";
import { logDiagnostic } from "../shared/diagnostics";

const port = getServerPort();

const server = createServer(createApp());
server.on("error", (error) =>
  logDiagnostic("error", "server_error", { workflow: "server" }, error),
);
server.listen(port);
