import type { Request, Response, Router } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalRoutes } from "../../shared/routes";
import {
  activeFaultWorld,
  createFaultWorld,
  FakeRedisImpl,
  Gate,
  type FaultWorld,
} from "../testing/faultHarness";

const platform = vi.hoisted(() => ({
  runJob: vi.fn(),
  listOptedInUsers: vi.fn(),
  enqueue: vi.fn(),
  deliveryEnabled: true,
}));

vi.mock("@devvit/web/server", async () => {
  const { devvitServerMock } = await import("../testing/faultHarness");
  const sdk = devvitServerMock();
  return {
    get reddit() {
      return sdk.reddit;
    },
    get redis() {
      return Object.assign(sdk.redis, { global: globalBudget });
    },
    cache: sdk.cache,
    context: sdk.context,
    scheduler: { ...sdk.scheduler, runJob: platform.runJob },
  };
});
vi.mock("@devvit/notifications", () => ({
  notifications: {
    listOptedInUsers: platform.listOptedInUsers,
    enqueue: platform.enqueue,
  },
}));
// Production delivery is off; these tests run the code that turns on with it.
vi.mock("./milestoneNotificationCampaign", async (original) => ({
  ...(await original<typeof import("./milestoneNotificationCampaign")>()),
  get MILESTONE_NOTIFICATION_DELIVERY_ENABLED() {
    return platform.deliveryEnabled;
  },
}));

import { setSubGoalData } from "../data/subGoalData";
import { registerInternalSystemRoutes } from "../routes/internalSystem";
import { onPostsUpdaterJob } from "../triggers/scheduler";
import { recoverMilestoneNotificationContinuations } from "./milestoneNotificationRecovery";

type Handler = (req: Request, res: Response) => unknown;
type Line = Record<string, unknown> & { level: string; event?: string };

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.UTC(2026, 10, 1, 12);
const dailyLimit = 25_000;
const dueKey = "milestone_notification_continuations_v2";
const budgetKey = "milestone_notification_daily_budget_v1:2026-11-01";
const pageKey = (cursor = "", postId = "t3_goal") =>
  `milestone_notification_page_v2:${postId}:${start}:${encodeURIComponent(cursor)}`;
const firstPage = {
  campaign: "milestone-completed" as const,
  postId: "t3_goal" as const,
  completedTime: start,
  cursor: "",
  attemptedRecipients: 0,
};
// Opt-in cursors contain a user ID.
const nextCursor = "1764876078573:t2_bob";
const unavailable = new Error("rate limited");

let world: FaultWorld;
let globalBudget: FakeRedisImpl;
let lines: Line[];

const at = (ms: number) => vi.setSystemTime(ms);
const line = (event: string) => lines.filter((l) => l.event === event);
const batch = () => line("milestone_notification_batch");
const ended = () => line("milestone_notification_campaign_ended");
const summaries = () => line("milestone_notification_recovery_summary");
const page = async (key = pageKey()) =>
  JSON.parse((await world.redisImpl.get(key)) ?? "null") as Record<
    string,
    unknown
  > | null;
const campaignJobs = () =>
  platform.runJob.mock.calls
    .map(([request]) => request)
    .filter((request) => request.name === "milestone-notification-job");
const saveGoal = (completedTime: number) =>
  setSubGoalData(world.redisImpl as never, "t3_goal", {
    goal: 10,
    recentSubscriber: "",
    completedTime,
    subredditDisplayName: "ExampleSub",
    colorTheme: "red",
    postHeight: "regular",
    autoCreateNextGoal: true,
    language: "en",
  });
const optedIn = (userIds: string[], next?: string) =>
  platform.listOptedInUsers.mockResolvedValue({ userIds, next });
const sendResult = (successCount: number, errors: object[] = []) =>
  platform.enqueue.mockResolvedValue({
    successCount,
    failureCount: errors.length,
    errors,
  });
/** A page that was sent and whose next page still has to be scheduled. */
const savePending = async (
  overrides: Record<string, unknown> = {},
  key = pageKey(),
) => {
  await world.redisImpl.set(
    key,
    JSON.stringify({
      version: 2,
      job: firstPage,
      phase: "confirmed",
      child: { ...firstPage, cursor: nextCursor, attemptedRecipients: 1 },
      continuation: "pending",
      recoveryAttempts: 0,
      nextRecoveryAt: start,
      updatedAt: start,
      ...overrides,
    }),
  );
  await world.redisImpl.zAdd(dueKey, { member: key, score: start });
};
const recover = (
  options: Partial<
    Parameters<typeof recoverMilestoneNotificationContinuations>[0]
  > = {},
) =>
  recoverMilestoneNotificationContinuations({
    redisClient: world.redis as never,
    schedulerClient: { runJob: platform.runJob },
    getCampaign: async () => ({
      postId: "t3_goal",
      completedTime: start,
      subredditName: "ExampleSub",
      goal: 10,
    }),
    ...options,
  });

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  at(start);
  platform.deliveryEnabled = true;
  world = createFaultWorld({ numberOfSubscribers: 10 });
  globalBudget = new FakeRedisImpl();
  activeFaultWorld.current = world;
  platform.runJob.mockResolvedValue("job-id");
  platform.listOptedInUsers.mockResolvedValue({ userIds: ["t2_alice"] });
  platform.enqueue.mockResolvedValue({
    successCount: 1,
    failureCount: 0,
    errors: [],
  });
  lines = [];
  for (const level of ["info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(" ");
      const json = text.indexOf("{");
      if (json < 0) return;
      try {
        lines.push({ ...JSON.parse(text.slice(json)), level } as Line);
      } catch {
        // Not a structured line.
      }
    });
  await saveGoal(start);
});
afterEach(() => {
  delete activeFaultWorld.current;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function deliver(data: unknown) {
  let handler: Handler | undefined;
  registerInternalSystemRoutes({
    post: (path: string, callback: Handler) => {
      if (path === internalRoutes.scheduler.milestoneNotificationJob)
        handler = callback;
    },
  } as unknown as Router);
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  if (!handler) throw new Error("Milestone route missing");
  await handler(
    { body: { data } } as Request,
    { json, status } as unknown as Response,
  );
  return { json, status };
}

describe("milestone page outcomes (R-W7-09, #453)", () => {
  it("reports a sent page at info", async () => {
    await deliver(firstPage);
    expect(batch()).toEqual([
      {
        level: "info",
        event: "milestone_notification_batch",
        workflow: "milestone_notification",
        phase: "delivery",
        postId: "t3_goal",
        outcome: "processed",
        done: true,
        recipients: 1,
        successCount: 1,
        failureCount: 0,
        invalidRecipients: 0,
        omittedRecipients: 0,
        morePages: false,
      },
    ]);
    expect(await page()).toMatchObject({
      phase: "confirmed",
      outcome: "complete",
    });
  });

  it("warns with failure counts and never logs identifying error text", async () => {
    optedIn(["t2_alice", "t2_bobby", "t2_carol", "not-an-id"], nextCursor);
    sendResult(1, [
      { userId: "t2_bobby", message: "t2_bobby over limit" },
      { userId: "t2_carol", message: "carol over limit" },
    ]);
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "warn",
        outcome: "processed",
        done: false,
        recipients: 3,
        successCount: 1,
        failureCount: 2,
        invalidRecipients: 1,
        morePages: true,
        errors: "2x unknown",
      }),
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/t2_|alice|bobby|carol/);
  });

  it("counts failures without logging short or unattributed user IDs from error text", async () => {
    optedIn(["t2_x9z", "t2_m5p"]);
    sendResult(0, [
      { userId: "t2_x9z", message: "Target x9z is rate limited" },
      { message: "Target m5p is unavailable" },
    ]);

    await deliver(firstPage);

    expect(await page()).toMatchObject({ phase: "confirmed", failureCount: 2 });
    expect(batch()).toEqual([
      expect.objectContaining({ level: "warn", failureCount: 2 }),
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/x9z|m5p/);
    expect(batch()[0]).toMatchObject({ errors: "2x unknown" });
  });

  it("counts recognized failures separately from unknown SDK messages", async () => {
    const ids = [..."abcdefg"].map((letter) => `t2_user${letter}`);
    optedIn(ids);
    sendResult(
      0,
      [
        "rate limited",
        " Rate limited ",
        "RATE LIMITED",
        "rate limited",
        "not opted in",
        "not opted in",
        "unrecognized failure",
      ].map((message, index) => ({ userId: ids[index], message })),
    );
    await deliver(firstPage);
    expect(batch()[0]).toMatchObject({
      failureCount: 7,
      errors: "4x rate_limited; 2x not_opted_in; 1x unknown",
    });
  });

  it("reports failures that come without an error list", async () => {
    platform.enqueue.mockResolvedValue({ successCount: 0, failureCount: 1 });
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({ level: "warn", failureCount: 1 }),
    ]);
    expect(batch()[0]).not.toHaveProperty("errors");
  });

  it("saves an accepted send even when its error list is malformed", async () => {
    platform.enqueue.mockResolvedValue({
      successCount: 1,
      failureCount: 0,
      errors: [{ userId: "t2_alice" }, null],
    });
    const { status } = await deliver(firstPage);
    expect(status).not.toHaveBeenCalled();
    expect(await page()).toMatchObject({ phase: "confirmed", successCount: 1 });
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "warn",
        outcome: "processed",
        errors: "2x unknown",
      }),
    ]);
  });

  it("reports an empty final page at info", async () => {
    optedIn([]);
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "info",
        outcome: "processed",
        recipients: 0,
      }),
    ]);
    expect(batch()[0]).not.toHaveProperty("reason");
    expect(platform.enqueue).not.toHaveBeenCalled();
  });

  it("reports a repeated page as a duplicate and sends nothing", async () => {
    await deliver(firstPage);
    await deliver(firstPage);
    expect(batch()[1]).toMatchObject({
      level: "info",
      outcome: "duplicate",
      reason: "page_confirmed",
    });
    expect(batch()[1]).not.toHaveProperty("recipients");
    expect(platform.enqueue).toHaveBeenCalledOnce();
    expect(await globalBudget.get(budgetKey)).toBe("1");
  });

  it("reports a lost send answer when it happens and on replay, without a resend", async () => {
    platform.enqueue.mockRejectedValue(new Error("response lost"));
    const { status } = await deliver(firstPage);
    expect(status).toHaveBeenCalledWith(503);
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "warn",
        outcome: "unresolved",
        reason: "enqueue_uncertain",
        recipients: 1,
      }),
      expect.objectContaining({
        level: "warn",
        outcome: "unresolved",
        reason: "page_enqueue_started",
      }),
    ]);
    // Nothing may claim a delivery that isn't known.
    for (const entry of batch())
      expect(entry).not.toHaveProperty("successCount");
    expect(platform.enqueue).toHaveBeenCalledOnce();
    expect(await page()).toMatchObject({ phase: "enqueue_started" });
  });

  it("reports an accepted send whose result couldn't be stored", async () => {
    platform.enqueue.mockImplementation(async () => {
      world.plan.add({ target: "redis", method: "watch", error: unavailable });
      return { successCount: 1, failureCount: 0, errors: [] };
    });
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "warn",
        outcome: "unresolved",
        reason: "decision_not_saved",
        successCount: 1,
      }),
    ]);
  });

  it("reports a page that failed before anything was sent or debited", async () => {
    platform.listOptedInUsers.mockRejectedValue(unavailable);
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({ level: "warn", outcome: "failed" }),
    ]);
    expect(line("scheduler_route_failed")).toHaveLength(1);
    expect(await globalBudget.get(budgetKey)).toBeUndefined();
  });

  it("says when the daily limit cut the page short", async () => {
    await globalBudget.set(budgetKey, String(dailyLimit - 1));
    optedIn(["t2_alice", "t2_bob"], nextCursor);
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "info",
        outcome: "processed",
        reason: "daily_limit",
        done: true,
        recipients: 1,
        omittedRecipients: 1,
        morePages: true,
      }),
    ]);
    expect(await globalBudget.get(budgetKey)).toBe(String(dailyLimit));
    expect(campaignJobs()).toEqual([]);
  });

  it.each([
    ["debit", 1],
    ["refund", 2],
  ])("reports a %s whose answer was lost", async (step, failingCall) => {
    await globalBudget.set(budgetKey, String(dailyLimit - 1));
    optedIn(["t2_alice", "t2_bob"]);
    const incrBy = globalBudget.incrBy.bind(globalBudget);
    let calls = 0;
    vi.spyOn(globalBudget, "incrBy").mockImplementation(async (key, amount) => {
      calls += 1;
      if (calls === failingCall) throw unavailable;
      return incrBy(key, amount);
    });
    await deliver(firstPage);
    await deliver(firstPage);
    expect(batch().map((l) => [l.level, l.outcome, l.reason])).toEqual([
      ["warn", "unresolved", `${step}_uncertain`],
      ["warn", "unresolved", "page_unresolved"],
    ]);
    expect(platform.enqueue).not.toHaveBeenCalled();
  });

  it("doesn't call a page unresolved once its refund is confirmed", async () => {
    await globalBudget.set(budgetKey, String(dailyLimit));
    const incrBy = globalBudget.incrBy.bind(globalBudget);
    vi.spyOn(globalBudget, "incrBy").mockImplementation(async (key, amount) => {
      // The refund is stored by the next write; saving the result then fails.
      let writes = 0;
      if (amount < 0)
        world.plan.add({
          target: "redis",
          method: "watch",
          match: () => ++writes === 2,
          error: unavailable,
        });
      return incrBy(key, amount);
    });
    await deliver(firstPage);
    expect(await page()).toMatchObject({ outcome: "refund_confirmed" });
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "warn",
        outcome: "failed",
        omittedRecipients: 1,
      }),
    ]);
  });

  it.each([
    ["before the last page", dailyLimit - 1, 1],
    ["already reached", dailyLimit, 0],
  ])(
    "says when the campaign limit ended it: %s",
    async (_label, attemptedRecipients, recipients) => {
      optedIn(["t2_alice"], nextCursor);
      await deliver({ ...firstPage, cursor: "c", attemptedRecipients });
      expect(batch()).toEqual([
        expect.objectContaining({
          level: "info",
          outcome: "processed",
          reason: "campaign_cap",
          done: true,
          recipients,
        }),
      ]);
      expect(campaignJobs()).toEqual([]);
    },
  );

  it("reports an unresolved cap decision until the terminal write succeeds", async () => {
    const watch = world.redisImpl.watch.bind(world.redisImpl);
    let pageWatches = 0;
    const watchSpy = vi
      .spyOn(world.redisImpl, "watch")
      .mockImplementation(async (...keys) => {
        const transaction = await watch(...keys);
        // The claim commits. The following terminal decision loses its WATCH
        // conflicts, which this fake does not generate on its own.
        if (keys[0] === pageKey() && ++pageWatches > 1) {
          transaction.exec = async () => [];
        }
        return transaction;
      });
    const capped = { ...firstPage, attemptedRecipients: dailyLimit };
    const failed = await deliver(capped);

    expect(await page()).toMatchObject({ phase: "claimed" });
    expect(failed.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "unresolved" }),
    );
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "warn",
        outcome: "unresolved",
        reason: "decision_not_saved",
      }),
    ]);

    watchSpy.mockRestore();
    at(start + minute + 1);
    await deliver(capped);
    expect(await page()).toMatchObject({
      phase: "terminal",
      outcome: "campaign_cap",
    });
    expect(batch().at(-1)).toMatchObject({
      level: "info",
      outcome: "processed",
      reason: "campaign_cap",
    });
    expect(platform.enqueue).not.toHaveBeenCalled();
  });

  it("reports a page whose saved state can't be read as a duplicate", async () => {
    await world.redisImpl.set(pageKey(), "{");
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({
        level: "warn",
        outcome: "duplicate",
        reason: "state_invalid",
      }),
    ]);
  });

  it("resumes a funded page after its claim expired and reports it in full", async () => {
    await world.redisImpl.set(
      pageKey(),
      JSON.stringify({
        version: 2,
        job: firstPage,
        phase: "funded",
        owner: "stopped-run",
        claimUntil: start,
        updatedAt: start - minute,
        budgetKey,
        reserved: 2,
        outcome: "refund_confirmed",
        pageNext: nextCursor,
        recipients: [{ userId: "t2_alice", link: "t3_goal", data: {} }],
      }),
    );
    at(start + 1);
    await deliver(firstPage);
    expect(batch()).toEqual([
      expect.objectContaining({
        outcome: "processed",
        reason: "daily_limit",
        recipients: 1,
        omittedRecipients: 1,
        morePages: true,
      }),
    ]);
  });

  it("logs a payload it rejects", async () => {
    const { status } = await deliver({ ...firstPage, postId: "goal" });
    expect(status).toHaveBeenCalledWith(400);
    expect(line("scheduler_payload_invalid")).toEqual([
      expect.objectContaining({
        level: "warn",
        workflow: "milestone_notification",
        reason: "invalid_payload",
      }),
    ]);
    expect(batch()).toEqual([]);
  });

  it("schedules the next page 1.5 seconds later and keeps its state 14 days", async () => {
    optedIn(["t2_alice"], nextCursor);
    await deliver(firstPage);
    expect(campaignJobs()).toEqual([
      {
        name: "milestone-notification-job",
        data: { ...firstPage, cursor: nextCursor, attemptedRecipients: 1 },
        runAt: new Date(start + 1_500),
      },
    ]);
    expect(await world.redisImpl.zCard(dueKey)).toBe(0);
    at(start + 14 * day - 1);
    expect(await page()).not.toBeNull();
    at(start + 14 * day);
    expect(await page()).toBeNull();
  });

  it("prints only the suppressed line while delivery is off", async () => {
    platform.deliveryEnabled = false;
    await deliver(firstPage);
    expect(batch()).toEqual([]);
    expect(line("milestone_notification_suppressed")).toHaveLength(1);
    expect(await page()).toBeNull();
  });
});

describe("milestone recovery outcomes (R-W7-09, #453)", () => {
  it("schedules a due page once through the updater", async () => {
    await savePending();
    await onPostsUpdaterJob();
    at(start + minute);
    await onPostsUpdaterJob();
    expect(campaignJobs().map(({ data }) => data)).toEqual([
      { ...firstPage, cursor: nextCursor, attemptedRecipients: 1 },
    ]);
    expect(summaries()).toEqual([
      expect.objectContaining({
        due: 1,
        scheduled: 1,
        failed: 0,
        expired: 0,
        stale: 0,
        left: 0,
      }),
    ]);
    expect(ended()).toEqual([]);
  });

  it.each([
    [
      "the goal no longer matches",
      0,
      start + 1,
      "info",
      "expired_or_ineligible",
    ],
    ["the deadline has passed", 7 * day, start, "warn", "expired_or_invalid"],
  ])(
    "says why a campaign ended when %s",
    async (_label, elapsed, completedTime, level, reason) => {
      await savePending({ recoveryAttempts: 2 });
      await saveGoal(completedTime);
      at(start + elapsed);
      await onPostsUpdaterJob();
      expect(ended()).toEqual([
        expect.objectContaining({
          level,
          postId: "t3_goal",
          reason,
          attempts: 2,
        }),
      ]);
      expect(campaignJobs()).toEqual([]);
      expect(await page()).toMatchObject({ continuation: "terminal" });
    },
  );

  it("lets only the run whose write succeeded report the ending", async () => {
    await savePending();
    const first = await recover({
      getCampaign: async () => {
        await recover({ getCampaign: async () => undefined });
        return undefined;
      },
    });
    expect(ended()).toHaveLength(1);
    expect(line("milestone_notification_recovery_skipped")).toHaveLength(1);
    expect(first).toMatchObject({ due: 1, expired: 0 });
  });

  it("logs one give-up line for a deferred page, not two", async () => {
    await savePending({
      phase: "deferred",
      child: firstPage,
      owner: "run",
      deferralCounted: true,
      recoveryAttempts: 11,
    });
    platform.runJob.mockRejectedValue(unavailable);
    await recover();
    expect(line("milestone_notification_page_defer_exhausted")).toEqual([
      expect.objectContaining({ level: "error", attempts: 12 }),
    ]);
    expect(ended()).toEqual([]);
  });

  it("names the post and attempt when scheduling the next page fails", async () => {
    await savePending({ recoveryAttempts: 2 });
    platform.runJob.mockRejectedValue(unavailable);
    await onPostsUpdaterJob();
    expect(line("milestone_notification_recovery_failed")).toEqual([
      expect.objectContaining({
        level: "warn",
        postId: "t3_goal",
        attempts: 3,
      }),
    ]);
    expect(await page()).toMatchObject({
      continuation: "pending",
      recoveryAttempts: 3,
    });
    expect(JSON.stringify(lines)).not.toContain("t2_");
  });

  it("names the post when the saved page can't be read", async () => {
    await savePending();
    world.plan.add({
      target: "redis",
      method: "get",
      match: ([key]) => key === pageKey(),
      error: unavailable,
    });
    await expect(recover()).resolves.toMatchObject({ failed: 1 });
    const [failed] = line("milestone_notification_recovery_failed");
    expect(failed).toMatchObject({ postId: "t3_goal" });
    expect(failed).not.toHaveProperty("attempts");
    expect(await world.redisImpl.zCard(dueKey)).toBe(1);
  });

  it.each([
    ["can't be parsed", "{", "state_invalid"],
    ["is gone", undefined, "state_missing"],
  ])(
    "says a campaign ended when its saved page %s",
    async (_label, raw, reason) => {
      await savePending();
      if (raw) await world.redisImpl.set(pageKey(), raw);
      else await world.redisImpl.del(pageKey());
      await onPostsUpdaterJob();
      at(start + minute);
      await onPostsUpdaterJob();
      expect(ended()).toEqual([
        expect.objectContaining({ level: "warn", postId: "t3_goal", reason }),
      ]);
    },
  );

  it("keeps a continuation published while recovery holds an older missing-page read", async () => {
    await world.redisImpl.zAdd(dueKey, { member: pageKey(), score: start });
    const gate = new Gate();
    world.plan.add({
      target: "redis",
      method: "get",
      match: ([key]) => key === pageKey(),
      mode: "pause",
      pauseAfter: true,
      gate,
    });

    const recovery = recover();
    await gate.reached;
    try {
      await savePending();
    } finally {
      gate.release();
    }

    expect(await recovery).toMatchObject({ stale: 0, left: 1 });
    expect(await page()).toMatchObject({ continuation: "pending" });
    expect(await world.redisImpl.zScore(dueKey, pageKey())).toBe(start);
    expect(ended()).toEqual([]);

    expect(await recover()).toMatchObject({ scheduled: 1, stale: 0 });
    expect(campaignJobs()).toHaveLength(1);
    expect(await world.redisImpl.zCard(dueKey)).toBe(0);
  });

  it("counts and logs a missing stale page only for the removal that won", async () => {
    await world.redisImpl.zAdd(dueKey, { member: pageKey(), score: start });
    const gate = new Gate();
    world.plan.add({
      target: "redis",
      method: "get",
      match: ([key]) => key === pageKey(),
      mode: "pause",
      pauseAfter: true,
      gate,
    });

    const paused = recover();
    await gate.reached;
    try {
      expect(await recover()).toMatchObject({ stale: 1 });
    } finally {
      gate.release();
    }

    expect(await paused).toMatchObject({ stale: 0, left: 0 });
    expect(await world.redisImpl.zCard(dueKey)).toBe(0);
    expect(ended()).toEqual([
      expect.objectContaining({ postId: "t3_goal", reason: "state_missing" }),
    ]);
    expect(campaignJobs()).toEqual([]);
  });

  it("counts a stale entry it removed", async () => {
    await savePending({ continuation: "scheduled" });
    await onPostsUpdaterJob();
    expect(summaries()).toEqual([
      expect.objectContaining({ due: 1, stale: 1, scheduled: 0, left: 0 }),
    ]);
    expect(ended()).toEqual([]);
    expect(await world.redisImpl.zCard(dueKey)).toBe(0);
  });

  it.each([
    ["before the first page", 0, 3],
    ["after the first page", 2, 2],
    ["while checking the goal", 1, 3],
  ])(
    "counts pages left when time runs out %s",
    async (_label, allowed, left) => {
      for (const postId of ["t3_goal", "t3_second", "t3_third"])
        await savePending({}, pageKey("", postId));
      let checks = 0;
      const summary = await recover({ canStart: () => checks++ < allowed });
      expect(summary).toMatchObject({ due: 3, scheduled: 3 - left, left });
      expect(await world.redisImpl.zCard(dueKey)).toBe(left);
    },
  );

  it("takes 20 pages per run and the rest on the next", async () => {
    for (let index = 0; index < 21; index += 1)
      await savePending({}, pageKey("", `t3_g${index}`));
    await onPostsUpdaterJob();
    expect(campaignJobs()).toHaveLength(20);
    at(start + minute);
    await onPostsUpdaterJob();
    expect(summaries().map((l) => l.scheduled)).toEqual([20, 1]);
  });

  it("stays silent while delivery is off", async () => {
    platform.deliveryEnabled = false;
    await savePending();
    await onPostsUpdaterJob();
    expect(summaries()).toEqual([]);
    expect(ended()).toEqual([]);
    expect(campaignJobs()).toEqual([]);
    expect(await world.redisImpl.zCard(dueKey)).toBe(1);
  });

  it("defers a page that fails before debit or send and delivers on retry (R-W7-12)", async () => {
    platform.listOptedInUsers
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce({ userIds: ["t2_alice"] });
    const first = await deliver(firstPage);
    expect(first.status).toHaveBeenCalledWith(503);
    expect(await globalBudget.get(budgetKey)).toBeUndefined();
    expect(line("milestone_notification_page_deferred")).toHaveLength(1);
    const scheduled = campaignJobs();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].data).toEqual(firstPage);

    at(scheduled[0].runAt.getTime());
    const retry = await deliver(scheduled[0].data);
    expect(retry.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "processed", done: true }),
    );
    expect(platform.enqueue).toHaveBeenCalledOnce();
    expect(await page()).toMatchObject({
      phase: "confirmed",
      continuation: "terminal",
    });
  });

  it("does not defer a page whose enqueue outcome is uncertain (R-W7-12 guard)", async () => {
    platform.enqueue.mockRejectedValueOnce(unavailable);
    await deliver(firstPage);
    expect(line("milestone_notification_page_deferred")).toEqual([]);
    expect(campaignJobs()).toEqual([]);
    expect(await page()).toMatchObject({ phase: "enqueue_started" });
  });

  it("stops deferring a pre-delivery failure after the deferral attempt cap (R-W7-12)", async () => {
    platform.listOptedInUsers.mockRejectedValue(unavailable);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      at(start + attempt * 5_000);
      await deliver(firstPage);
    }
    expect(line("milestone_notification_page_defer_exhausted")).toHaveLength(1);
    expect(campaignJobs()).toHaveLength(11);
  });

  it("recovers a pre-delivery failure through posts-updater when deferral runJob fails (R-W7-12)", async () => {
    platform.listOptedInUsers
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce({ userIds: ["t2_alice"] });
    platform.runJob.mockRejectedValueOnce(unavailable);
    await deliver(firstPage);
    expect(line("milestone_notification_page_defer_failed")).toHaveLength(1);
    expect(await world.redisImpl.zCard(dueKey)).toBe(1);

    // Next posts-updater tick recovers the saved deferred page and schedules retry.
    at(start + 5_000);
    await onPostsUpdaterJob();
    const scheduled = campaignJobs();
    expect(scheduled.length).toBeGreaterThanOrEqual(2);
    const recoveredJob = scheduled.at(-1)!;
    at(recoveredJob.runAt.getTime());
    const retry = await deliver(recoveredJob.data);
    expect(retry.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: "processed", done: true }),
    );
    expect(platform.enqueue).toHaveBeenCalledOnce();
  });

  it("keeps two goals' milestone delivery pages isolated", async () => {
    await setSubGoalData(world.redisImpl as never, "t3_other", {
      goal: 20,
      recentSubscriber: "",
      completedTime: start,
      subredditDisplayName: "ExampleSub",
      colorTheme: "red",
      postHeight: "regular",
      autoCreateNextGoal: true,
      language: "en",
    });
    const secondGoalPage = { ...firstPage, postId: "t3_other" as const };
    await deliver(firstPage);
    await deliver(secondGoalPage);
    expect(await page(pageKey("", "t3_goal"))).toMatchObject({
      phase: "confirmed",
      continuation: "terminal",
      job: firstPage,
    });
    expect(await page(pageKey("", "t3_other"))).toMatchObject({
      phase: "confirmed",
      continuation: "terminal",
      job: secondGoalPage,
    });
    expect(platform.enqueue).toHaveBeenCalledTimes(2);
  });

  it("retains a rescheduled recovery page until 14 days after completion and logs stale once expired", async () => {
    await savePending();
    platform.runJob.mockRejectedValueOnce(unavailable);
    await onPostsUpdaterJob();
    const stored = world.redisImpl.strings.get(pageKey());
    expect(stored?.expiresAt).toBe(start + 14 * day);

    at(start + 14 * day - 1_000);
    expect(await world.redisImpl.get(pageKey())).toBeDefined();

    at(start + 14 * day + 1_000);
    expect(await world.redisImpl.get(pageKey())).toBeUndefined();
    lines = [];
    await onPostsUpdaterJob();
    expect(await world.redisImpl.zCard(dueKey)).toBe(0);
    expect(ended()).toEqual([
      expect.objectContaining({ postId: "t3_goal", reason: "state_missing" }),
    ]);
  });
});
