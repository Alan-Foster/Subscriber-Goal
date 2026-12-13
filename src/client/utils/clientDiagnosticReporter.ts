import {
  setDiagnosticReporter,
  type DiagnosticReport,
} from "../../shared/diagnostics";
import { toClientDiagnosticReport } from "../../shared/clientDiagnosticReport";
import { apiRoutes } from "../../shared/routes";

/** Reports one page load may send; the server also limits per minute. */
export const maxClientReportsPerPage = 5;

type ReporterOptions = {
  send?: (body: string) => Promise<unknown>;
};

const sendReport = (body: string): Promise<unknown> =>
  fetch(apiRoutes.clientDiagnostic, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  });

/**
 * Forwards browser warn/error diagnostics to the server so they reach devvit
 * logs. Each event and phase is sent once per page, and at most
 * `maxClientReportsPerPage` reports are sent in total. A failed send is
 * dropped: the diagnostic is already in the browser console, and reporting
 * the failure would only cause another report.
 */
export function installClientDiagnosticReporter(
  options: ReporterOptions = {},
): () => void {
  const send = options.send ?? sendReport;
  const sent = new Set<string>();
  setDiagnosticReporter((report: DiagnosticReport) => {
    if (sent.size >= maxClientReportsPerPage) return;
    const body = toClientDiagnosticReport(report);
    if (!body) return;
    const key = `${body.event}:${body.phase ?? ""}`;
    if (sent.has(key)) return;
    sent.add(key);
    void send(JSON.stringify(body)).catch(() => {
      // diagnostic-allow-silent: the diagnostic is already in the browser
      // console; logging this failure would report it again (no recursion).
    });
  });
  return () => setDiagnosticReporter(undefined);
}
