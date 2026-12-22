// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiRoutes } from "../../../shared/routes";
import type {
  StatisticsComparableValue,
  StatisticsCoverage,
  StatisticsResponse,
} from "../../../shared/types/api";
import { showToast } from "@devvit/web/client";
import * as view from "./loadStatisticsView";
import { StatisticsPage } from "./StatisticsPage";
import { getStatisticsMetricGroups } from "./statisticsMetricGroups";

const devvit = vi.hoisted(() => ({
  context: undefined as { appVersion?: string } | undefined,
}));
vi.mock("@devvit/web/client", () => ({
  showToast: vi.fn(),
  get context() {
    return devvit.context;
  },
}));

const unavailable: StatisticsComparableValue = {
  value: null,
  previousValue: null,
  absoluteChange: null,
  percentChange: null,
  comparisonStatus: "unavailable",
};

const increase: StatisticsComparableValue = {
  value: 12,
  previousValue: 8,
  absoluteChange: 4,
  percentChange: 50,
  comparisonStatus: "increase",
};

const coveragePeriod = {
  status: "unavailable",
  coveredHours: 0,
  requestedHours: 24,
} as const;

const coverage: StatisticsCoverage = {
  firstKnownAt: null,
  inferredFromLegacyData: false,
  current: coveragePeriod,
  previous: coveragePeriod,
};

const emptyReport: StatisticsResponse = {
  schemaVersion: 2,
  subreddit: { name: "Example" },
  period: {
    hours: 24,
    generatedAt: "2026-01-03T00:00:00Z",
    start: "2026-01-02T00:00:00Z",
    end: "2026-01-03T00:00:00Z",
    previousStart: "2026-01-01T00:00:00Z",
    previousEnd: "2026-01-02T00:00:00Z",
    bucketGranularitySeconds: 3600,
  },
  metrics: {
    traffic: { impressions: unavailable, viewingSessions: unavailable },
    visitors: {
      unique: unavailable,
      new: unavailable,
      returning: unavailable,
      returningRate: unavailable,
    },
    membership: {
      appTrackedSubscribedSessions: unavailable,
      joinEligibleSessions: unavailable,
    },
    joins: {
      clicks: unavailable,
      uniqueClickSessions: unavailable,
      confirmed: unavailable,
      clickSuccessRate: unavailable,
      ctr: unavailable,
    },
    ctas: {
      clicks: unavailable,
      uniqueClickSessions: unavailable,
      eligibleSessions: unavailable,
      ctr: unavailable,
      byLabel: [],
    },
    postJoin: {
      clicks: unavailable,
      uniqueClickSessions: unavailable,
      eligibleSessions: unavailable,
      ctr: unavailable,
    },
    ctaOnly: {
      clicks: unavailable,
      uniqueClickSessions: unavailable,
      eligibleSessions: unavailable,
      ctr: unavailable,
    },
    interactions: {
      uniqueSessions: unavailable,
      eligibleSessions: unavailable,
      ctr: unavailable,
    },
    legacy: { unclassifiedCtaClicks: unavailable },
  },
  coverage: {
    trafficAndVisitors: coverage,
    sessionsAndInteractions: coverage,
    ctrInvariants: coverage,
    postJoin: coverage,
  },
  methodology: {
    formulas: {},
    uniqueCounting: "",
    newVisitorDefinition: "",
    returningVisitorDefinition: "",
    anonymousIdentity: "",
    membership: "",
    retentionDays: 30,
    dedupeWindowHours: 48,
    approximationLimits: "",
    sessionDefinition: "",
    ctrCoverageDefinition: "",
  },
};

describe("getStatisticsMetricGroups", () => {
  it("keeps the report group order and appends CTA label metrics", () => {
    const metrics = {
      ...emptyReport.metrics,
      ctas: {
        ...emptyReport.metrics.ctas,
        byLabel: [
          { label: "Read more", clicks: increase, uniqueSessions: unavailable },
        ],
      },
      postJoin: { ...emptyReport.metrics.postJoin, clicks: increase },
    };
    const groups = getStatisticsMetricGroups(metrics);
    expect(groups.map(({ name }) => name)).toEqual([
      "Traffic",
      "Visitors",
      "Membership",
      "Join Performance",
      "Secondary CTAs",
      "Post-join Button",
      "CTA-only Performance",
      "Overall",
    ]);
    expect(
      groups.find(({ name }) => name === "Secondary CTAs")?.rows.slice(-2),
    ).toEqual([
      { label: "Read more — clicks", value: increase },
      { label: "Read more — unique sessions", value: unavailable },
    ]);
    expect(
      groups.find(({ name }) => name === "Post-join Button")?.rows[0],
    ).toEqual({ label: "Post-join clicks", value: increase });
    expect(
      groups.find(({ name }) => name === "Overall")?.rows.at(-1),
    ).toMatchObject({
      label: "Overall interaction CTR",
      percent: true,
    });
  });
});

describe("StatisticsPage", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const fetchReport = vi.fn<typeof fetch>();

  const renderPage = async () => {
    await act(async () => {
      root.render(<StatisticsPage onReturn={vi.fn()} language="en" />);
    });
    await act(async () => vi.dynamicImportSettled());
  };

  const metricValues = (metric: string) => {
    const row = Array.from(container.querySelectorAll("tbody tr")).find(
      (candidate) => candidate.querySelector("td div")?.textContent === metric,
    );
    return Array.from(row?.querySelectorAll("td") ?? [])
      .slice(1)
      .map((cell) => cell.textContent);
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", fetchReport);
    fetchReport.mockReset();
    devvit.context = { appVersion: "2.9.1" };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function holdView() {
    const module = await import("./statisticsContent");
    let finish!: (result: typeof module) => void;
    vi.spyOn(view, "loadStatisticsView").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    return () => finish(module);
  }

  it("starts data while the view loads and ignores a late module after Return", async () => {
    const finish = await holdView();
    fetchReport.mockResolvedValue(Response.json(emptyReport));
    await act(async () =>
      root.render(
        <StatisticsPage
          onReturn={() => root.render(<p>Goal</p>)}
          language="en"
        />,
      ),
    );
    expect(fetchReport).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Loading statistics…");
    await act(async () => container.querySelector("button")?.click());
    await act(async () => finish());
    expect(container.textContent).toBe("Goal");
    expect(fetchReport.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("ignores a late 24-hour load after switching to 7 Days", async () => {
    const finish = await holdView();
    fetchReport
      .mockResolvedValueOnce(Response.json(emptyReport))
      .mockResolvedValueOnce(
        Response.json({
          ...emptyReport,
          period: { ...emptyReport.period, hours: 168 },
        }),
      );
    await renderPage();
    const week = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "7 Days",
    );
    await act(async () => week?.click());
    const exported = () =>
      container.querySelector<HTMLInputElement>("input")?.value;
    expect(exported()).toContain('"hours":168');
    await act(async () => finish());
    expect(exported()).toContain('"hours":168');
  });

  it("reports a chunk failure and retries without losing Return", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const load = vi
      .spyOn(view, "loadStatisticsView")
      .mockRejectedValueOnce(new Error("chunk unavailable"));
    fetchReport.mockImplementation(async () => Response.json(emptyReport));
    await renderPage();
    expect(container.textContent).toContain("Couldn’t load statistics");
    expect(container.textContent).toContain("Return");
    expect(warn.mock.calls.flat().join(" ")).toContain(
      "statistics_load_failed",
    );
    const retry = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    );
    await act(async () => retry?.click());
    expect(load).toHaveBeenCalledTimes(2);
    expect(container.querySelector("table")).not.toBeNull();
  });

  it("shows loading while the request is pending and aborts on unmount", async () => {
    fetchReport.mockImplementation(() => new Promise(() => {}));
    await renderPage();

    expect(container.textContent).toContain("Loading statistics…");
    expect(container.querySelector("table")).toBeNull();
    const [url, options] = fetchReport.mock.calls[0]!;
    expect(url).toBe(`${apiRoutes.statistics}?hours=24`);
    expect(options?.signal?.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(options?.signal?.aborted).toBe(true);
  });

  it("renders unavailable values for a report with no data", async () => {
    const postJoin: StatisticsCoverage = {
      ...coverage,
      current: { status: "partial", coveredHours: 3, requestedHours: 24 },
    };
    fetchReport.mockResolvedValue(
      Response.json({
        ...emptyReport,
        coverage: { ...emptyReport.coverage, postJoin },
      }),
    );
    await renderPage();

    expect(metricValues("App impressions")).toEqual(["—", "—", "—"]);
    expect(metricValues("Join CTR")).toEqual(["—", "—", "—"]);
    expect(container.textContent).toContain(
      "CTR invariant coverage: unavailable (0/24 hours). Post-join coverage: partial (3/24 hours).",
    );
  });

  it.each([
    ["the installed version", { appVersion: "2.9.1" }, "Statistics - 2.9.1"],
    ["a later version", { appVersion: "3.0.0.4" }, "Statistics - 3.0.0.4"],
    ["no version", {}, "Statistics"],
    ["no context", undefined, "Statistics"],
  ])(
    "titles the page for %s, even when the report fails",
    async (_, context, title) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      devvit.context = context;
      fetchReport.mockResolvedValue(new Response(null, { status: 503 }));
      await renderPage();
      expect(container.querySelector("h1")?.textContent).toBe(title);
    },
  );

  it("shows the load error and retries the same period", async () => {
    fetchReport.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fetchReport.mockResolvedValueOnce(Response.json(emptyReport));
    await renderPage();

    expect(container.textContent).toContain(
      "Couldn’t load statistics. Try again.",
    );
    const retry = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry",
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());

    expect(fetchReport.mock.calls.map(([url]) => url)).toEqual([
      `${apiRoutes.statistics}?hours=24`,
      `${apiRoutes.statistics}?hours=24`,
    ]);
    expect(metricValues("App impressions")).toEqual(["—", "—", "—"]);
  });

  it("renders populated metrics, CTA label breakdowns, and the matching JSON", async () => {
    const report: StatisticsResponse = {
      ...emptyReport,
      metrics: {
        ...emptyReport.metrics,
        traffic: { ...emptyReport.metrics.traffic, impressions: increase },
        joins: { ...emptyReport.metrics.joins, ctr: increase },
        ctas: {
          ...emptyReport.metrics.ctas,
          byLabel: [
            { label: "Read more", clicks: increase, uniqueSessions: increase },
          ],
        },
      },
    };
    fetchReport.mockResolvedValue(Response.json(report));
    await renderPage();

    expect(metricValues("App impressions")).toEqual(["12", "8", "+50%"]);
    expect(metricValues("Join CTR")).toEqual(["12%", "8%", "+50%"]);
    expect(metricValues("Read more — unique sessions")).toEqual([
      "12",
      "8",
      "+50%",
    ]);
    expect(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Statistics JSON"]',
      )?.value,
    ).toBe(JSON.stringify(report));
  });

  it("renders long CTA labels in the breakdown without dropping metrics", async () => {
    const longLabel =
      "Visit our extraordinarily long community guide and rules resource page";
    const report: StatisticsResponse = {
      ...emptyReport,
      metrics: {
        ...emptyReport.metrics,
        ctas: {
          ...emptyReport.metrics.ctas,
          byLabel: [
            { label: longLabel, clicks: increase, uniqueSessions: increase },
          ],
        },
      },
    };
    fetchReport.mockResolvedValue(Response.json(report));
    await renderPage();
    expect(metricValues(`${longLabel} — unique sessions`)).toEqual([
      "12",
      "8",
      "+50%",
    ]);
  });

  describe("14A copy and report failures", () => {
    const copied = "success";
    const failed = "neutral";

    const stubClipboard = (clipboard: object | undefined) =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: clipboard,
      });
    const stubExecCommand = (execCommand: unknown) =>
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: execCommand,
      });
    const jsonInput = () =>
      container.querySelector<HTMLInputElement>(
        '[aria-label="Statistics JSON"]',
      )!;
    const copy = async () => {
      const button = Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent === "Copy statistics",
      );
      expect(button).toBeDefined();
      await act(async () => button?.click());
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const toasts = () =>
      vi
        .mocked(showToast)
        .mock.calls.map(
          ([toast]) => (toast as { appearance: string }).appearance,
        );

    beforeEach(async () => {
      vi.mocked(showToast).mockReset();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      fetchReport.mockResolvedValue(Response.json(emptyReport));
      await renderPage();
    });
    afterEach(() => {
      Reflect.deleteProperty(navigator, "clipboard");
      Reflect.deleteProperty(document, "execCommand");
      vi.restoreAllMocks();
    });

    const denied = {
      writeText: vi.fn().mockImplementation(async () => {
        throw new DOMException("denied", "NotAllowedError");
      }),
    };
    it.each([
      ["the clipboard works", { writeText: async () => {} }, undefined, copied],
      ["the fallback works", denied, () => true, copied],
      ["the fallback refuses", denied, () => false, failed],
      [
        "the fallback throws",
        denied,
        () => {
          throw new Error("blocked");
        },
        failed,
      ],
      ["neither API exists", undefined, undefined, failed],
    ])(
      "shows one accurate toast when %s",
      async (_label, clipboard, execCommand, expected) => {
        stubClipboard(clipboard);
        stubExecCommand(execCommand);
        await copy();
        expect(toasts()).toEqual([expected]);
        expect(jsonInput().value).toBe(JSON.stringify(emptyReport));
        if (expected === failed) {
          expect(document.activeElement).toBe(jsonInput());
          expect(jsonInput().selectionEnd).toBe(jsonInput().value.length);
        }
      },
    );

    it("does not report a failed copy when only the toast failed", async () => {
      stubClipboard({ writeText: async () => {} });
      const execCommand = vi.fn(() => true);
      stubExecCommand(execCommand);
      vi.mocked(showToast).mockImplementationOnce(() => {
        throw new Error("toast unavailable");
      });
      await copy();
      expect(execCommand).not.toHaveBeenCalled();
      expect(toasts()).toEqual([copied]);
    });

    it.each([
      [
        "incomplete coverage",
        () => Response.json({ ...emptyReport, coverage: {} }),
      ],
      [
        "missing Post-join coverage",
        () =>
          Response.json({
            ...emptyReport,
            coverage: { ...emptyReport.coverage, postJoin: undefined },
          }),
      ],
      [
        "missing traffic",
        () =>
          Response.json({
            ...emptyReport,
            metrics: { ...emptyReport.metrics, traffic: {} },
          }),
      ],
      ["an unreadable body", () => new Response("<html>")],
      ["a body with no metrics", () => Response.json({ status: "error" })],
    ])("shows the load error, not values, for %s", async (_label, reply) => {
      expect(container.querySelector("table")).not.toBeNull();
      fetchReport.mockResolvedValue(reply());
      const week = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "7 Days",
      );
      await act(async () => week?.click());
      expect(container.textContent).toContain("Couldn’t load statistics");
      expect(container.querySelector("table")).toBeNull();
      fetchReport.mockResolvedValue(Response.json(emptyReport));
      const retry = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Retry",
      );
      await act(async () => retry?.click());
      expect(container.querySelector("table")).not.toBeNull();
    });
  });
});
