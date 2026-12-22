import { useEffect, type ReactElement, useState } from "react";
import { context } from "@devvit/web/client";
import { apiRoutes } from "../../../shared/routes";
import { logDiagnostic } from "../../../shared/diagnostics";
import { translate } from "../../../shared/i18n/catalog";
import type { SubGoalLanguage } from "../../../shared/subGoalPostI18n";
import { loadStatisticsView } from "./loadStatisticsView";

type Props = { onReturn: () => void; language: SubGoalLanguage };
const ui = {
  return: "← Return",
  title: "Statistics",
  loading: "Loading statistics…",
  retry: "Retry",
};
const useStatisticsReport = (language: SubGoalLanguage) => {
  const [hours, setHours] = useState<24 | 168>(24);
  const [report, setReport] = useState<ReactElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    // Start both on navigation so the chunk download overlaps the API request.
    const data = fetch(`${apiRoutes.statistics}?hours=${hours}`, {
      signal: controller.signal,
    }).then(async (response): Promise<unknown> => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    });
    void Promise.all([loadStatisticsView(), data])
      .then(([{ StatisticsReport, parseReport }, body]) => {
        if (controller.signal.aborted) return;
        setReport(
          <StatisticsReport report={parseReport(body)} language={language} />,
        );
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        logDiagnostic(
          "warn",
          "statistics_load_failed",
          { workflow: "statistics", phase: "dashboard", hours },
          cause,
        );
        setError(translate(language, "statistics.loadError"));
        setLoading(false);
        controller.abort();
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

export const StatisticsPage = ({ onReturn, language }: Props) => {
  const { hours, setHours, report, loading, error, retry } =
    useStatisticsReport(language);
  // The installed version, or a playtest version such as 2.9.1.4.
  const version = context?.appVersion;

  return (
    <div
      className="sg-statistics-scroll absolute inset-0 z-20 min-h-0 overflow-y-auto overscroll-contain bg-[color:var(--sg-bg)] text-left text-[color:var(--sg-text-primary)] [touch-action:pan-y] [-webkit-overflow-scrolling:touch]"
      data-statistics-page="true"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 p-3 pb-6">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="cursor-pointer whitespace-nowrap rounded-full border border-[color:var(--sg-border)] px-3 py-1 text-xs font-semibold"
            onClick={onReturn}
          >
            {ui.return}
          </button>
          <h1 className="text-center text-base font-bold">
            {version ? `${ui.title} - ${version}` : ui.title}
          </h1>
          <div className="flex whitespace-nowrap rounded-full border border-[color:var(--sg-border)] p-0.5 text-xs">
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
        ) : (
          report
        )}
      </div>
    </div>
  );
};
