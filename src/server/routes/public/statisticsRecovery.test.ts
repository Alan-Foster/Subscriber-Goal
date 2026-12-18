import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { journeyIdHeader } from "../../../shared/goalJourneyAnalytics";
import { apiRoutes } from "../../../shared/routes";
import type { StatisticsResponse } from "../../../shared/types/api";
import {
  countsKey,
  coverageKey,
  hourStart,
  pendingMarksKey,
  sessionKey,
} from "../../data/statisticsKeys";
import { diagnosticLines } from "../../testing/diagnosticLines";
import { createFaultWorld, type FaultWorld } from "../../testing/faultHarness";
import { registerInitRoutes } from "./init";
import { registerStatisticsRoutes } from "./statistics";
import { registerSubscribeRoutes } from "./subscribe";

const sdk = vi.hoisted(() => ({
  world: undefined as unknown as { redis: object },
  context: {
    postId: "t3_goal",
    userId: "t2_viewer",
    subredditName: "ExampleSub",
  },
  reddit: {
    getCurrentUser: vi.fn(),
    getCurrentUsername: vi.fn(),
    getCurrentSubreddit: vi.fn(),
    getModerators: vi.fn(),
    getPostById: vi.fn(),
    getSubredditStyles: vi.fn(),
    subscribeToCurrentSubreddit: vi.fn(),
  },
  realtime: { send: vi.fn() },
  telemetry: {
    journeyProgress: vi.fn(),
    journeyInteraction: vi.fn(),
    endJourney: vi.fn(),
  },
}));
vi.mock("@devvit/web/server", () => ({
  context: sdk.context,
  reddit: sdk.reddit,
  realtime: sdk.realtime,
  get redis() {
    return sdk.world.redis;
  },
  // A warm, empty blacklist and a cached icon.
  cache: (_load: unknown, options: { key: string }) =>
    Promise.resolve(options.key.includes("icon") ? "/icon.png" : []),
}));
vi.mock("@devvit/analytics/server/reddit", () => ({
  telemetry: sdk.telemetry,
}));

const upstream = new Error("13 INTERNAL: upstream unavailable");
const valid = {
  receipt: { status: "JOURNEY_RECEIPT_VALID", message: "recorded" },
};
const id = (suffix: number) =>
  `10000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;

const app = express();
app.use(express.json());
registerInitRoutes(app);
registerStatisticsRoutes(app);
registerSubscribeRoutes(app);

let world: FaultWorld;
const silence = (level: "info" | "warn" | "error") =>
  vi.spyOn(console, level).mockImplementation(() => undefined);
let warn: ReturnType<typeof silence>;

async function call(
  route: string,
  options: { body?: object; headers?: Record<string, string> } = {},
) {
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://localhost:${port}${route}`, {
      ...(options.body
        ? { method: "POST", body: JSON.stringify(options.body) }
        : {}),
      headers: { "Content-Type": "application/json", ...options.headers },
    });
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  } finally {
    server.close();
  }
}

const load = (eventId: string) =>
  call(apiRoutes.init, { headers: { "X-SG-Event-ID": eventId } });
const click = (type: "join_click" | "cta_click", eventId: string) =>
  call(apiRoutes.statisticsEvent, { body: { type, eventId } });
const join = (attemptId: string, journeyId?: string) =>
  call(apiRoutes.subscribe, {
    body: { attemptId, shareUsername: false },
    ...(journeyId ? { headers: { [journeyIdHeader]: journeyId } } : {}),
  });

/** Counter totals over every hourly bucket, so an hour rollover is harmless. */
const counts = (): Record<string, number> => {
  const totals: Record<string, number> = {};
  for (const [key, fields] of world.redisImpl.hashes) {
    if (!key.startsWith("statistics:v1:counts:")) continue;
    for (const [field, value] of fields)
      if (!field.startsWith("cta_label:"))
        totals[field] = (totals[field] ?? 0) + Number(value);
  }
  return totals;
};

/**
 * Fails one counter after the writes before it succeeded, whether counters are
 * written one by one or queued on a transaction.
 */
const failCounter = (field: string, times = 1) => {
  for (const method of ["hIncrBy", "tx.hIncrBy"])
    world.plan.add({
      target: "redis",
      method,
      match: (args) => args[1] === field,
      error: upstream,
      times,
    });
};

/** Events counted but still waiting for their visitor and session marks. */
const pending = () => world.redisImpl.hashes.get(pendingMarksKey)?.size ?? 0;
const failMarks = (times: number) =>
  world.plan.add({
    target: "redis",
    method: "bitfield",
    match: ([key]) => String(key).startsWith("statistics:"),
    error: upstream,
    times,
  });

const followUpCta = {
  t3_goal_after_subscribe_action: "newest-post",
  t3_goal_after_subscribe_button_text: "Newest post",
};

beforeEach(async () => {
  vi.resetAllMocks();
  world = createFaultWorld();
  world.redisImpl.detectConflicts = true;
  sdk.world = world;
  sdk.context.userId = "t2_viewer";
  sdk.context.postId = "t3_goal";
  warn = silence("warn");
  silence("info");
  silence("error");
  sdk.reddit.getCurrentSubreddit.mockResolvedValue({
    id: "t5_example",
    name: "ExampleSub",
    numberOfSubscribers: 123,
    nsfw: false,
  });
  sdk.reddit.getCurrentUser.mockResolvedValue({
    username: "Viewer",
    isModerator: true,
    modPermissions: new Map([["ExampleSub", ["all"]]]),
  });
  sdk.reddit.getCurrentUsername.mockResolvedValue("Viewer");
  sdk.reddit.getPostById.mockResolvedValue({ id: "t3_goal" });
  for (const send of Object.values(sdk.telemetry))
    send.mockResolvedValue(valid);
  await world.redisImpl.hSet("subscriber_goals", {
    t3_goal_goal: "250",
    t3_goal_language: "en",
    t3_other_goal: "250",
    t3_other_language: "en",
  });
});
afterEach(() => vi.restoreAllMocks());

describe("14A event counters", () => {
  it("reports each distinct load, click and join once", async () => {
    await load(id(1));
    await load(id(2));
    expect((await click("join_click", id(3))).status).toBe(200);
    expect((await join(id(3))).status).toBe(200);

    const report = await call(`${apiRoutes.statistics}?hours=24`);
    expect(report.status).toBe(200);
    const { metrics } = report.body as unknown as StatisticsResponse;
    expect(metrics.traffic.impressions.value).toBe(2);
    expect(metrics.joins.clicks.value).toBe(1);
    expect(metrics.joins.confirmed.value).toBe(1);
    expect(counts()).toMatchObject({ loads_total: 2, loads_unsubscribed: 2 });
  });

  it("keeps sessions on two posts apart", async () => {
    await load(id(1));
    sdk.context.postId = "t3_other";
    await load(id(2));
    const report = await call(`${apiRoutes.statistics}?hours=24`);
    const { metrics } = report.body as unknown as StatisticsResponse;
    expect(metrics.traffic.viewingSessions.value).toBe(2);
  });

  it("publishes no partial report before a load retries in a later hour", async () => {
    const now = vi.spyOn(Date, "now");
    const start = hourStart(Date.now()) + 60_000;
    now.mockReturnValue(start);
    for (const family of ["traffic", "sessions"] as const)
      await world.redisImpl.set(
        coverageKey(family),
        String(hourStart(start) - 3_600_000),
      );
    const traffic = async () => {
      const report = await call(apiRoutes.statistics + "?hours=24");
      return (report.body as unknown as StatisticsResponse).metrics.traffic;
    };
    failCounter("loads_unsubscribed");
    await load(id(1));
    expect(await traffic()).toMatchObject({
      impressions: { value: 0 },
      viewingSessions: { value: 0 },
    });
    expect(world.redisImpl.bitmaps.size).toBe(0);
    now.mockReturnValue(start + 3_600_000);
    await load(id(1));
    await load(id(1));
    expect(await traffic()).toMatchObject({
      impressions: { value: 1 },
      viewingSessions: { value: 1 },
    });
  });

  it("counts nothing when the pending session record can't be queued", async () => {
    world.plan.add({
      target: "redis",
      method: "tx.hSet",
      match: ([key]) => key === pendingMarksKey,
      error: upstream,
    });
    await load(id(1));
    expect(counts()).toEqual({});
    expect(pending()).toBe(0);
    expect(await world.redisImpl.get(coverageKey("traffic"))).toBeUndefined();
    await load(id(1));
    expect(counts()).toEqual({ loads_total: 1, loads_unsubscribed: 1 });
  });

  it("counts a load whole on replay after one of its counters failed", async () => {
    failCounter("loads_unsubscribed");
    expect((await load(id(1))).status).toBe(200);
    expect(diagnosticLines(warn, "statistics_event_failed")).toEqual([
      expect.objectContaining({ phase: "load" }),
    ]);
    expect(counts()).toEqual({});

    await load(id(1));
    await load(id(1));
    expect(counts()).toEqual({ loads_total: 1, loads_unsubscribed: 1 });
  });

  it.each([
    ["join_click", "join_clicks", { join_clicks: 1 }],
    [
      "cta_click",
      "secondary_cta_clicks",
      { cta_clicks: 1, secondary_cta_clicks: 1 },
    ],
  ] as const)(
    "counts a %s whole on replay after a counter failed",
    async (type, field, expected) => {
      await world.redisImpl.hSet("subscriber_goals", followUpCta);
      failCounter(field);
      expect((await click(type, id(1))).status).toBe(503);
      expect(diagnosticLines(warn, "statistics_event_failed")).toEqual([
        expect.objectContaining({ phase: type }),
      ]);
      expect(counts()).toEqual({});

      expect((await click(type, id(1))).status).toBe(200);
      expect((await click(type, id(1))).status).toBe(200);
      expect(counts()).toMatchObject(expected);
    },
  );

  it("does not recount a click whose transaction committed but lost its reply", async () => {
    world.plan.add({
      target: "redis",
      method: "tx.exec",
      mode: "commit-then-throw",
      error: upstream,
    });
    expect((await click("join_click", id(1))).status).toBe(503);
    expect((await click("join_click", id(1))).status).toBe(200);
    expect(counts()).toEqual({ join_clicks: 1 });
  });

  it("counts one click when the same event is delivered at once", async () => {
    const replies = await Promise.all(
      Array.from({ length: 5 }, () => click("join_click", id(1))),
    );
    expect(replies.map(({ status }) => status)).toEqual(Array(5).fill(200));
    expect(counts()).toEqual({ join_clicks: 1 });
  });

  it("does not mark a later hour's session when an old event is replayed", async () => {
    const now = vi.spyOn(Date, "now");
    const start = hourStart(Date.UTC(2026, 10, 2, 12));
    now.mockReturnValue(start);
    await click("join_click", id(1));
    now.mockReturnValue(start + 3_600_000);
    await click("join_click", id(1));
    expect(world.redisImpl.hashes.has(countsKey(start + 3_600_000))).toBe(
      false,
    );
    expect(
      [...world.redisImpl.bitmaps.keys()].filter((key) =>
        key.endsWith(String(start + 3_600_000)),
      ),
    ).toEqual([]);
  });
});

describe("14A interrupted visitor and session marks", () => {
  const start = hourStart(Date.UTC(2026, 10, 2, 12)) + 60_000;
  const later = start + 3_600_000;
  let info: ReturnType<typeof silence>;
  const report = () => call(`${apiRoutes.statistics}?hours=24`);
  const metrics = async () =>
    ((await report()).body as unknown as StatisticsResponse).metrics;
  const hourBitmaps = (time: number) =>
    [...world.redisImpl.bitmaps.keys()].filter((key) =>
      key.endsWith(String(hourStart(time))),
    );
  beforeEach(() => {
    info = silence("info");
    vi.spyOn(Date, "now").mockReturnValue(start);
  });

  it("leaves nothing pending after a normal event", async () => {
    await load(id(1));
    expect(pending()).toBe(0);
    await report();
    expect(diagnosticLines(info, "statistics_marks_recovered")).toEqual([]);
    expect(diagnosticLines(warn, "statistics_marks_deferred")).toEqual([]);
  });

  it("finishes a click in its own hour when the report is opened later", async () => {
    failMarks(4);
    expect((await click("join_click", id(1))).status).toBe(200);
    expect(diagnosticLines(warn, "statistics_marks_deferred")).toHaveLength(1);
    expect(counts()).toEqual({ join_clicks: 1 });
    expect(pending()).toBe(1);

    vi.mocked(Date.now).mockReturnValue(later);
    const { joins } = await metrics();
    expect(joins.clicks.value).toBe(1);
    expect(joins.uniqueClickSessions.value).toBe(1);
    expect(
      world.redisImpl.bitmaps.has(sessionKey("join_click", hourStart(start))),
    ).toBe(true);
    expect(hourBitmaps(later)).toEqual([]);
    expect(pending()).toBe(0);
    expect(diagnosticLines(info, "statistics_marks_recovered")).toEqual([
      expect.objectContaining({ recovered: 1, dropped: 0 }),
    ]);
  });

  it("counts a session once when its record outlives the marks", async () => {
    world.plan.add({
      target: "redis",
      method: "hDel",
      match: ([key]) => key === pendingMarksKey,
      error: upstream,
    });
    await click("join_click", id(1));
    expect(pending()).toBe(1);
    await click("join_click", id(1));
    const [first, second] = await Promise.all([metrics(), metrics()]);
    for (const { joins } of [first, second]) {
      expect(joins.clicks.value).toBe(1);
      expect(joins.uniqueClickSessions.value).toBe(1);
    }
    expect(pending()).toBe(0);
  });

  it("answers unavailable while marks still fail, then recovers", async () => {
    failMarks(5);
    await click("join_click", id(1));
    expect((await report()).status).toBe(503);
    expect(pending()).toBe(1);
    expect((await metrics()).joins.uniqueClickSessions.value).toBe(1);
  });

  it("drops damaged and expired records without writing their marks", async () => {
    const mark = { key: sessionKey("all", 0), offset: 1 };
    await world.redisImpl.hSet(pendingMarksKey, {
      damaged: "{",
      foreign: JSON.stringify({
        hour: hourStart(start),
        marks: [{ key: "subscriber_goals", offset: 1 }],
      }),
      expired: JSON.stringify({ hour: 0, marks: [mark] }),
    });
    expect((await report()).status).toBe(200);
    expect(world.redisImpl.bitmaps.size).toBe(0);
    expect(pending()).toBe(0);
    expect(diagnosticLines(warn, "statistics_marks_recovered")).toEqual([
      expect.objectContaining({ recovered: 0, dropped: 3 }),
    ]);
  });

  it("finishes a large backlog over several reports", async () => {
    const hour = hourStart(start);
    await world.redisImpl.hSet(
      pendingMarksKey,
      Object.fromEntries(
        Array.from({ length: 501 }, (_, offset) => [
          `event-${offset}`,
          JSON.stringify({
            hour,
            marks: [{ key: sessionKey("all", hour), offset }],
          }),
        ]),
      ),
    );
    expect((await report()).status).toBe(503);
    expect(pending()).toBe(1);
    expect((await report()).status).toBe(200);
    expect(pending()).toBe(0);
  });
});

describe("14A confirmed joins", () => {
  it("counts an accepted join once when its counter failed the first time", async () => {
    failCounter("join_confirmed");
    const first = await join(id(1));
    expect(first).toMatchObject({
      status: 200,
      body: { state: { subscribed: true } },
    });
    expect(diagnosticLines(warn, "subscribe_side_effect_failed")).toEqual([
      expect.objectContaining({ phase: "statistics_confirmed_join" }),
    ]);

    expect((await join(id(1))).status).toBe(200);
    expect((await join(id(1))).status).toBe(200);
    expect(counts()).toEqual({ join_clicks: 1, join_confirmed: 1 });
    expect(sdk.reddit.subscribeToCurrentSubreddit).toHaveBeenCalledOnce();
  });

  it("counts nothing when Reddit refuses the join", async () => {
    sdk.reddit.subscribeToCurrentSubreddit.mockRejectedValue(upstream);
    expect((await join(id(1))).status).toBe(503);
    expect(counts()).toEqual({});
  });
});

describe("14A Journey reporting on Join", () => {
  const failures = () => diagnosticLines(warn, "journey_event_failed");

  it.each([
    ["a follow-up CTA", true, "journeyProgress"],
    ["no follow-up CTA", false, "endJourney"],
  ] as const)(
    "finishes reporting before it answers, with %s",
    async (_label, cta, last) => {
      if (cta) await world.redisImpl.hSet("subscriber_goals", followUpCta);
      const order: string[] = [];
      sdk.telemetry[last].mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        order.push("telemetry");
        return valid;
      });
      // No installed-app promo, which would also count as a follow-up CTA.
      sdk.reddit.getCurrentUser.mockResolvedValue({ username: "Viewer" });
      const reply = await join(id(1), "journey-1");
      order.push("response");
      expect(reply).toMatchObject({
        status: 200,
        body: { journeyTelemetryHandled: true },
      });
      expect(order).toEqual(["telemetry", "response"]);
      expect(failures()).toEqual([]);
      expect(sdk.telemetry.endJourney).toHaveBeenCalledTimes(cta ? 0 : 1);
    },
  );

  it.each([
    ["journeyInteraction", "subscribe_result"],
    ["endJourney", "end_journey"],
  ] as const)(
    "keeps the join and logs when %s rejects",
    async (method, phase) => {
      sdk.reddit.getCurrentUser.mockResolvedValue({ username: "Viewer" });
      sdk.telemetry[method].mockRejectedValue(upstream);
      expect(await join(id(1), "journey-1")).toMatchObject({
        status: 200,
        body: { state: { subscribed: true } },
      });
      expect(failures()).toEqual([expect.objectContaining({ phase })]);
      expect(counts()).toMatchObject({ join_confirmed: 1 });
    },
  );

  it.each([
    ["JOURNEY_RECEIPT_DENIED_RATE_LIMITED", 1],
    ["JOURNEY_RECEIPT_INVALID", 1],
    ["JOURNEY_RECEIPT_UNSPECIFIED", 1],
    ["JOURNEY_RECEIPT_DENIED_PLAYTEST", 0],
    ["JOURNEY_RECEIPT_DENIED_DUPLICATE", 0],
  ])("reads an endJourney receipt of %s", async (status, warnings) => {
    sdk.reddit.getCurrentUser.mockResolvedValue({ username: "Viewer" });
    sdk.telemetry.endJourney.mockResolvedValue({
      receipt: { status, message: "" },
    });
    await join(id(1), "journey-1");
    expect(failures().map(({ reason }) => reason)).toEqual(
      Array(warnings).fill(status),
    );
  });

  it("does not start endJourney after a timed-out interaction settles", async () => {
    sdk.reddit.getCurrentUser.mockResolvedValue({ username: "Viewer" });
    let release!: () => void;
    sdk.telemetry.journeyInteraction.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return valid;
    });
    expect((await join(id(1), "journey-1")).status).toBe(200);
    expect(failures()).toEqual([
      expect.objectContaining({ reason: "timeout" }),
    ]);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sdk.telemetry.endJourney).not.toHaveBeenCalled();
  });

  it("answers and logs a timeout when telemetry never settles", async () => {
    sdk.reddit.getCurrentUser.mockResolvedValue({ username: "Viewer" });
    sdk.telemetry.journeyInteraction.mockReturnValue(new Promise(() => {}));
    expect((await join(id(1), "journey-1")).status).toBe(200);
    expect(failures()).toEqual([
      expect.objectContaining({ reason: "timeout" }),
    ]);
  });
});

describe("14A report access and reads", () => {
  const report = () => call(`${apiRoutes.statistics}?hours=24`);
  beforeEach(async () => {
    await load(id(1));
  });

  it.each([
    [
      "anonymous viewers",
      401,
      () => Reflect.deleteProperty(sdk.context, "userId"),
    ],
    [
      "non-moderators",
      403,
      () => sdk.reddit.getCurrentUser.mockResolvedValue({ username: "Reader" }),
    ],
    [
      "viewers it cannot identify",
      403,
      () => sdk.reddit.getCurrentUser.mockResolvedValue(undefined),
    ],
    [
      "viewers whose lookup failed",
      503,
      () => sdk.reddit.getCurrentUser.mockRejectedValue(upstream),
    ],
  ])("sends no report to %s", async (_label, status, arrange) => {
    expect((await report()).status).toBe(200);
    arrange();
    const reply = await report();
    expect(reply.status).toBe(status);
    expect(reply.body).not.toHaveProperty("metrics");
  });

  it.each(["hGetAll", "getBuffer", "get", "hScan"])(
    "answers unavailable instead of zero when a %s read fails",
    async (method) => {
      expect((await report()).status).toBe(200);
      world.plan.add({
        target: "redis",
        method,
        match: ([key]) => String(key).startsWith("statistics:"),
        error: upstream,
      });
      const reply = await report();
      expect(reply.status).toBe(503);
      expect(reply.body).not.toHaveProperty("metrics");
    },
  );

  it("returns 503 and logs statistics_event_failed when a statistics event write fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      world.plan.add({
        target: "redis",
        method: "watch",
        match: ([key]) => String(key).startsWith("statistics:"),
        error: upstream,
      });
      const reply = await click("join_click", id(99));
      expect(reply.status).toBe(503);
      expect(diagnosticLines(warn, "statistics_event_failed")).toEqual([
        expect.objectContaining({ phase: "join_click" }),
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("isolates confirmed join statistics across two distinct posts", async () => {
    await join(id(10));
    sdk.context.postId = "t3_other";
    await world.redisImpl.hSet("subscriber_goals", {
      t3_other_goal: "100",
      t3_other_post_height: "regular",
    });
    await join(id(11));
    const reply = await report();
    expect(reply.status).toBe(200);
    expect(counts().join_confirmed).toBe(2);
    // Replaying the first post's attempt does not double-count or affect the second post.
    sdk.context.postId = "t3_goal";
    await join(id(10));
    expect(counts().join_confirmed).toBe(2);
  });

  it("handles corrupted non-numeric counter fields without throwing on report read", async () => {
    await world.redisImpl.hSet(countsKey(hourStart(Date.now())), {
      loads_total: "not-a-number",
    });
    const reply = await report();
    expect(reply.status).toBe(200);
    expect(reply.body).toHaveProperty("metrics");
  });
});
