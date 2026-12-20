import { useEffect, useRef, useState } from "react";
import { showToast } from "@devvit/web/client";
import { apiRoutes } from "../../../shared/routes";
import type { StatisticsResponse } from "../../../shared/types/api";
import { logDiagnostic } from "../../../shared/diagnostics";
import { translate } from "../../../shared/i18n/catalog";
import type { SubGoalLanguage } from "../../../shared/subGoalPostI18n";

import { StatisticsReport } from "./StatisticsReport";
import { getStatisticsMetricGroups } from "./statisticsMetricGroups";

// Validate the fields consumed by the table and footer while exceptions
// still reach the request's localized load-error and retry path.
function parseReport(body: unknown): StatisticsResponse {
  const report = body as StatisticsResponse;
  const { coverage, methodology, metrics } = report;
  const periods = [
    coverage.trafficAndVisitors,
    coverage.sessionsAndInteractions,
    coverage.ctrInvariants,
    coverage.postJoin,
  ];
  const validCoverage = periods.every(
    ({ current }) =>
      ["complete", "partial", "unavailable"].includes(current.status) &&
      Number.isFinite(current.coveredHours) &&
      Number.isFinite(current.requestedHours),
  );
  const validMethodology = [
    methodology.sessionDefinition,
    methodology.membership,
    methodology.anonymousIdentity,
  ].every((value) => typeof value === "string");
  const validMetrics = getStatisticsMetricGroups(metrics).every((group) =>
    group.rows.every(
      ({ value }) =>
        (value.value === null || Number.isFinite(value.value)) &&
        (value.previousValue === null || Number.isFinite(value.previousValue)),
    ),
  );
  if (!validCoverage || !validMethodology || !validMetrics)
    throw new Error("Statistics report is malformed.");
  return report;
}

type Props = { onReturn: () => void; language: SubGoalLanguage };
const ui = {
  return: "← Return",
  title: "Statistics",
  loading: "Loading statistics…",
  retry: "Retry",
};
const useStatisticsReport = (language: SubGoalLanguage) => {
  const [hours, setHours] = useState<24 | 168>(24);
  const [report, setReport] = useState<StatisticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetch(`${apiRoutes.statistics}?hours=${hours}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return parseReport(await response.json());
      })
      .then(setReport)
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        logDiagnostic(
          "warn",
          "statistics_load_failed",
          { workflow: "statistics", phase: "dashboard", hours },
          cause,
        );
        setError(translate(language, "statistics.loadError"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [hours, language, reloadKey]);
  return {
    hours,
    setHours,
    report,
    loading,
    error,
    retry: () => setReloadKey((value) => value + 1),
  };
};

const writeClipboard = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (cause) {
    logDiagnostic(
      "warn",
      "statistics_copy_failed",
      { workflow: "statistics", phase: "clipboard" },
      cause,
    );
    return false;
  }
};

/** Selects the JSON, which stays selected for a manual copy if this fails. */
const copySelection = (input: HTMLInputElement | null): boolean => {
  input?.focus();
  input?.select();
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Keep copying available when the webview denies Clipboard API access.
    return document.execCommand("copy");
  } catch (cause) {
    logDiagnostic(
      "warn",
      "statistics_copy_failed",
      { workflow: "statistics", phase: "clipboard_fallback" },
      cause,
    );
    return false;
  }
};

const useStatisticsExport = (
  report: StatisticsResponse | null,
  language: SubGoalLanguage,
) => {
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const json = report ? JSON.stringify(report) : "";
  const copyJson = async () => {
    const copied =
      (await writeClipboard(json)) || copySelection(jsonInputRef.current);
    try {
      showToast({
        text: translate(
          language,
          copied ? "statistics.copied" : "statistics.copyFailed",
        ),
        appearance: copied ? "success" : "neutral",
      });
    } catch (cause) {
      logDiagnostic(
        "warn",
        "statistics_copy_failed",
        { workflow: "statistics", phase: "toast" },
        cause,
      );
    }
  };

  return { json, jsonInputRef, copyJson };
};

export const StatisticsPage = ({ onReturn, language }: Props) => {
  const { hours, setHours, report, loading, error, retry } =
    useStatisticsReport(language);
  const statisticsExport = useStatisticsExport(report, language);

  return (
    <div
      className="sg-statistics-scroll absolute inset-0 z-20 min-h-0 overflow-y-auto overscroll-contain bg-[color:var(--sg-bg)] text-left text-[color:var(--sg-text-primary)] [touch-action:pan-y] [-webkit-overflow-scrolling:touch]"
      data-statistics-page="true"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 p-3 pb-6">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="cursor-pointer rounded-full border border-[color:var(--sg-border)] px-3 py-1 text-xs font-semibold"
            onClick={onReturn}
          >
            {ui.return}
          </button>
          <h1 className="text-base font-bold">{ui.title}</h1>
          <div className="flex rounded-full border border-[color:var(--sg-border)] p-0.5 text-xs">
            {([24, 168] as const).map((period) => (
              <button
                key={period}
                type="button"
                className={`cursor-pointer rounded-full px-2 py-1 ${hours === period ? "bg-[color:var(--sg-accent)] text-white" : ""}`}
                onClick={() => setHours(period)}
              >
                {period === 24 ? "24 Hours" : "7 Days"}
              </button>
            ))}
          </div>
        </div>
        {loading ? (
          <div className="py-12 text-center text-sm text-[color:var(--sg-text-muted)]">
            {ui.loading}
          </div>
        ) : error ? (
          <div className="rounded-lg border border-red-400 p-3 text-sm">
            {error}
            <button
              type="button"
              className="ml-2 cursor-pointer underline"
              onClick={retry}
            >
              {ui.retry}
            </button>
          </div>
        ) : report ? (
          <StatisticsReport
            report={report}
            language={language}
            {...statisticsExport}
          />
        ) : null}
      </div>
    </div>
  );
};
