import { logDiagnostic } from "../shared/diagnostics";
import { context } from "@devvit/web/client";
import {
  InitialRequestContext,
  startInitialRequest,
} from "./hooks/subGoal/initialRequest";
import { StrictMode, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ClientErrorBoundary } from "./ClientErrorBoundary";
import { installClientDiagnosticReporter } from "./utils/clientDiagnosticReporter";

/**
 * Starts a client root: installs the diagnostic reporter first, so even a
 * failure during the first render reaches devvit logs, then renders the app
 * under an error boundary.
 */
export function mountClientRoot(
  container: HTMLElement,
  App: ComponentType,
  root: string,
): Root {
  installClientDiagnosticReporter();
  const initial = prepareInit();
  const reactRoot = createRoot(container);
  reactRoot.render(
    <StrictMode>
      <ClientErrorBoundary root={root}>
        <InitialRequestContext.Provider value={initial}>
          <App />
        </InitialRequestContext.Provider>
      </ClientErrorBoundary>
    </StrictMode>,
  );
  return reactRoot;
}

function prepareInit() {
  if (!context?.postId) return null;
  try {
    return startInitialRequest();
  } catch (error) {
    // Let the regular hook and its error boundary handle unavailable browser APIs.
    logDiagnostic(
      "error",
      "client_async_handler_failed",
      { workflow: "init", phase: "bootstrap" },
      error,
    );
    return null;
  }
}
