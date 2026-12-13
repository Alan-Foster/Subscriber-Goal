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
  const reactRoot = createRoot(container);
  reactRoot.render(
    <StrictMode>
      <ClientErrorBoundary root={root}>
        <App />
      </ClientErrorBoundary>
    </StrictMode>,
  );
  return reactRoot;
}
