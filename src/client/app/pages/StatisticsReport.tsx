import { useRef } from "react";
import { showToast } from "@devvit/web/client";
import { logDiagnostic } from "../../../shared/diagnostics";
import type { StatisticsResponse } from "../../../shared/types/api";
import { translate } from "../../../shared/i18n/catalog";
import type { SubGoalLanguage } from "../../../shared/subGoalPostI18n";
import { StatisticsTable } from "./StatisticsTable";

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
  report: StatisticsResponse,
  language: SubGoalLanguage,
) => {
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const json = JSON.stringify(report);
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

const coverageSummary = (coverage: StatisticsResponse["coverage"]): string =>
  (
    [
      ["Traffic", coverage.trafficAndVisitors],
      ["Session", coverage.sessionsAndInteractions],
      ["CTR invariant", coverage.ctrInvariants],
      ["Post-join", coverage.postJoin],
    ] as const
  )
    .map(
      ([name, { current }]) =>
        `${name} coverage: ${current.status} (${current.coveredHours}/${current.requestedHours} hours).`,
    )
    .join(" ");

export const StatisticsReport = ({
  report,
  language,
}: {
  report: StatisticsResponse;
  language: SubGoalLanguage;
}) => {
  const { json, jsonInputRef, copyJson } = useStatisticsExport(
    report,
    language,
  );
  return (
    <>
      <StatisticsTable metrics={report.metrics} />
      <div className="text-[10px] leading-4 text-[color:var(--sg-text-muted)]">
        <div>{coverageSummary(report.coverage)}</div>
        <div>
          {`Rates show — when no eligible denominator exists. ${report.methodology.sessionDefinition} ${report.methodology.membership} ${report.methodology.anonymousIdentity}`}
        </div>
      </div>
      <div
        className="flex flex-wrap items-center gap-2"
        data-statistics-export-controls="true"
      >
        <button
          type="button"
          className="cursor-pointer rounded-full border border-[color:var(--sg-border)] px-3 py-1.5 text-xs font-semibold"
          onClick={() => void copyJson()}
        >
          {translate(language, "statistics.copy")}
        </button>
        <input
          ref={jsonInputRef}
          aria-label={translate(language, "statistics.jsonLabel")}
          className="h-7 min-w-48 flex-1 rounded border border-[color:var(--sg-border)] bg-[color:var(--sg-surface)] px-2 font-mono text-[10px]"
          readOnly
          value={json}
          onClick={(event) => event.currentTarget.select()}
        />
      </div>
    </>
  );
};
