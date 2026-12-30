import { savedIconKey } from "../utils/subredditIcon";
import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";
import {
  blacklistLastKnownKey,
  blacklistLastKnownTtlMs,
} from "../utils/subredditBlacklist";
import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ServerAppSettings } from "../settings";
import { goalHealthThrottleKey } from "../core/goalHealth";
import { getPostUpdateRecheckKey } from "../utils/postStatus";

const emptyCrosspostSummary = {
  status: "success" as const,
  revisionsFetched: 0,
  newPostsSeen: 0,
  crosspostsCreated: 0,
  crosspostsSkipped: 0,
  crosspostsFailed: 0,
  actionsMirrored: 0,
  actionsFailed: 0,
  crosspostsCreatedThisRun: 0,
  crosspostsBlockedByRunCap: 0,
  crosspostsBlockedByHourlyCap: 0,
  crosspostPersistenceFailedAfterCreate: 0,
  crosspostsSkippedBySourceCooldown: 0,
  crosspostsSkippedByInFlight: 0,
  crosspostsSkippedByExistingDetection: 0,
};

const baseSettings: ServerAppSettings = {
  promoSubreddit: "SubGoal",
  crosspostAuthoritySubreddit: "SubGoal",
  crosspostMaxSourcePostAgeMinutes: 10,
  crosspostIngestionEnabled: true,
  crosspostMaxRevisionAgeMinutes: 10,
  maxCrosspostsPerRun: 2,
  maxCrosspostsPerHour: 10,
  crosspostRetryWindowMinutes: 1440,
  crosspostRetryBaseDelaySeconds: 60,
  crosspostRetryMaxDelayMinutes: 30,
  crosspostPendingBatchSize: 25,
};

const hoisted = vi.hoisted(() => ({
  context: {
    subredditId: "t5_test",
    subredditName: undefined as string | undefined,
  },
  reddit: {
    getWikiPage: vi.fn(),
    getSubredditStyles: vi.fn(),
    getCurrentSubreddit: vi.fn(),
    getPostById: vi.fn(),
    getAppUser: vi.fn(),
    getUserById: vi.fn(),
  },
  redis: {
    expireTime: vi.fn(),
    get: vi.fn(),
    zRange: vi.fn(),
    set: vi.fn(),
    hGet: vi.fn(),
    hLen: vi.fn(),
    hGetAll: vi.fn(),
    hSet: vi.fn(),
    del: vi.fn(),
    expire: vi.fn(),
  },
  getAppSettings: vi.fn(),
  processCrosspostDispatchQueue: vi.fn(),
  countPendingCrossposts: vi.fn(),
  processPostKindMigrationBatch: vi.fn(),
  processLegacyAfterSubscribeActionMigrationBatch: vi.fn(),
  dispatchAutomaticGoalRetryJob: vi.fn(),
  processDueOnboardingSubscriberGoal: vi.fn(),
  processDueOnboardingReminder: vi.fn(),
  getQueuedUpdates: vi.fn(),
  queueUpdate: vi.fn(),
  cancelUpdates: vi.fn(),
  untrackPost: vi.fn(),
  cancelAutoCreateNextGoal: vi.fn(),
  clearAutomaticSuccessorSuppression: vi.fn(),
  getSubGoalData: vi.fn(),
  checkCompletionStatus: vi.fn(),
  repairAutoCreateNextGoal: vi.fn(),
  withCommunityGoalMutationLease: vi.fn(),
  applyTextFallback: vi.fn(),
  applyGoalPostFrameStyle: vi.fn(),
  removeSubscriberGoalPost: vi.fn(),
  observeDailySubscriberCount: vi.fn(),
  getLastKnownSubscriberCount: vi.fn(),
  ensureCommunityPostActivityBackfill: vi.fn(),
  resolveAppAccountHealthGate: vi.fn(),
  resolveAppAccountRecoveryGate: vi.fn(),
  dispatchScheduledJobs: vi.fn(),
  retireSubscriberGoalPost: vi.fn(),
  getPostOperationalState: vi.fn(),
  savePostOperationalState: vi.fn(),
  clearPostOperationalState: vi.fn(),
  scheduleHighlightRepair: vi.fn(),
  queueConfirmedSourceDeletionCleanup: vi.fn(),
}));

vi.mock("@devvit/web/server", () => ({
  settings: { get: async () => false },
  context: hoisted.context,
  reddit: hoisted.reddit,
  redis: hoisted.redis,
  scheduler: {},
}));

vi.mock("../settings", () => ({
  getAppSettings: hoisted.getAppSettings,
}));

vi.mock("../crosspost/bookkeeping", () => ({
  isCrosspostAuthorityInstall: (
    appSettings: ServerAppSettings,
    subredditName: string,
  ): boolean =>
    subredditName.trim().replace(/^r\//i, "").toLowerCase() ===
    (appSettings.crosspostAuthoritySubreddit || appSettings.promoSubreddit)
      .trim()
      .replace(/^r\//i, "")
      .toLowerCase(),
}));

vi.mock("../crosspost/dispatch", () => ({
  processCrosspostDispatchQueue: hoisted.processCrosspostDispatchQueue,
}));

vi.mock("../data/crosspostData", () => ({
  countPendingCrossposts: hoisted.countPendingCrossposts,
}));

vi.mock("../data/subscriberDailyStats", () => ({
  observeDailySubscriberCount: hoisted.observeDailySubscriberCount,
  getLastKnownSubscriberCount: hoisted.getLastKnownSubscriberCount,
}));

vi.mock("../data/ctaActivity", () => ({
  ensureCommunityPostActivityBackfill:
    hoisted.ensureCommunityPostActivityBackfill,
}));

vi.mock("../data/postKindMigration", () => ({
  processPostKindMigrationBatch: hoisted.processPostKindMigrationBatch,
}));

vi.mock("../data/legacyAfterSubscribeActionMigration", () => ({
  processLegacyAfterSubscribeActionMigrationBatch:
    hoisted.processLegacyAfterSubscribeActionMigrationBatch,
}));
vi.mock("../data/subGoalData", () => ({
  autoCreateNextGoalSuccessorsKey: "auto_create_next_goal_v1_successors",
  cancelAutoCreateNextGoal: hoisted.cancelAutoCreateNextGoal,
  clearAutomaticSuccessorSuppression:
    hoisted.clearAutomaticSuccessorSuppression,
  checkCompletionStatus: hoisted.checkCompletionStatus,
  getSubGoalData: hoisted.getSubGoalData,
  repairAutoCreateNextGoal: hoisted.repairAutoCreateNextGoal,
}));

const queueScores = new Map<string, number>();

vi.mock("../data/updaterData", () => ({
  cancelUpdates: hoisted.cancelUpdates,
  getQueuedUpdates: hoisted.getQueuedUpdates,
  // The updater reads pages by score (#398); tests set the queue in order.
  // Each post keeps the score it had when first seen, as in Redis.
  getQueuedUpdatesPage: async (
    _redis: unknown,
    range: { minScore: number; offset: number; count: number },
  ) =>
    (((await hoisted.getQueuedUpdates()) as string[] | undefined) ?? [])
      .map((member) => {
        if (!queueScores.has(member)) queueScores.set(member, queueScores.size);
        return { member, score: queueScores.get(member)! };
      })
      .filter(({ score }) => score >= range.minScore)
      .slice(range.offset, range.offset + range.count),
  queueUpdate: hoisted.queueUpdate,
  untrackPost: hoisted.untrackPost,
}));

vi.mock("../data/subscriberGoalPostRegistry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../data/subscriberGoalPostRegistry")
  >()),
  removeSubscriberGoalPost: hoisted.removeSubscriberGoalPost,
}));

vi.mock("../utils/textFallback", () => ({
  applyTextFallback: hoisted.applyTextFallback,
}));

vi.mock("../jobs/automaticGoalRetry", () => ({
  dispatchAutomaticGoalRetryJob: hoisted.dispatchAutomaticGoalRetryJob,
}));

vi.mock("../core/onboardingSubscriberGoal", () => ({
  onboardingSubscriberGoalStateKey: "onboarding_subscriber_goal_v4_state",
  processDueOnboardingSubscriberGoal:
    hoisted.processDueOnboardingSubscriberGoal,
}));
vi.mock("../core/communityGoalMutation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/communityGoalMutation")>()),
  withCommunityGoalMutationLease: hoisted.withCommunityGoalMutationLease,
}));
vi.mock("../core/postRetirement", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/postRetirement")>()),
  retireSubscriberGoalPost: hoisted.retireSubscriberGoalPost,
}));
vi.mock("../data/postOperationalState", () => ({
  getPostOperationalState: hoisted.getPostOperationalState,
  savePostOperationalState: hoisted.savePostOperationalState,
  clearPostOperationalState: hoisted.clearPostOperationalState,
}));
vi.mock("../data/highlightRepair", () => ({
  scheduleHighlightRepair: hoisted.scheduleHighlightRepair,
}));

vi.mock("../jobs/onboarding", async () => {
  const { processDueOnboarding } = await import("../core/onboarding");
  return {
    // The real dispatcher returns the job runner's outcome (sweep 06A).
    dispatchOnboardingJob: async (
      options: Parameters<typeof processDueOnboarding>[0],
    ) => {
      await processDueOnboarding(options);
      return { status: "idle" };
    },
  };
});

vi.mock("../core/onboardingWarning", () => ({
  processDueOnboardingReminder: hoisted.processDueOnboardingReminder,
}));

vi.mock("../jobs/appAccountHealth", () => ({
  resolveAppAccountHealthGate: hoisted.resolveAppAccountHealthGate,
}));
vi.mock("../jobs/appAccountRecovery", () => ({
  resolveAppAccountRecoveryGate: hoisted.resolveAppAccountRecoveryGate,
}));

vi.mock("../jobs/scheduled", () => ({
  dispatchScheduledJobs: hoisted.dispatchScheduledJobs,
}));
vi.mock("../core/sourcePostDeletion", () => ({
  queueConfirmedSourceDeletionCleanup:
    hoisted.queueConfirmedSourceDeletionCleanup,
}));

vi.mock("../core/post", () => ({
  applyGoalPostFrameStyle: hoisted.applyGoalPostFrameStyle,
}));

import { onPostsUpdaterJob } from "./scheduler";
import { classifyPostLookupError } from "../core/postRetirement";

describe("queued post edit error classification", () => {
  const postId = "t3_retry";

  it.each([
    ["S10", 5, `5 NOT_FOUND: post ${postId} has been deleted`],
    [
      "S1",
      13,
      `13 INTERNAL: failed to fetch existing post ${postId} from runtime db: post not found`,
    ],
  ])(
    "classifies %s as unavailable, never missing (D13, #346)",
    (_shape, code, message) => {
      const error = Object.assign(new Error(message), { code });

      expect(classifyPostLookupError(error, postId)).toEqual({
        status: "unavailable",
        reason: message,
      });
    },
  );

  it.each([
    ["another post", 5, "5 NOT_FOUND: post t3_other has been deleted"],
    ["a Redis key", 5, "5 NOT_FOUND: key subscriber_goals not found"],
    ["S3", undefined, "transaction not found"],
    ["S7", 13, "13 INTERNAL: upstream unavailable"],
    [
      "S11",
      2,
      'Post "https://plugins.devvit.net/LinksAndComments/Info": read tcp reset',
    ],
  ])("keeps a failure about %s retryable (#346)", (_shape, code, message) => {
    const error = Object.assign(new Error(message), { code });

    expect(classifyPostLookupError(error, postId).status).toBe("retryable");
  });
});

describe("onPostsUpdaterJob crosspost scheduling", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    hoisted.context.subredditName = undefined;
    hoisted.reddit.getSubredditStyles
      .mockReset()
      .mockResolvedValue({ icon: "/icon.png" });
    hoisted.reddit.getCurrentSubreddit.mockReset();
    hoisted.reddit.getPostById.mockReset();
    hoisted.reddit.getWikiPage.mockReset().mockResolvedValue({ content: "[]" });
    hoisted.redis.expireTime = vi.fn(async () =>
      Math.floor((Date.now() + blacklistLastKnownTtlMs) / 1000),
    );
    hoisted.redis.get.mockReset();
    hoisted.redis.get.mockImplementation(async (key: string) =>
      key === blacklistLastKnownKey
        ? "[]"
        : key === goalHealthThrottleKey
          ? JSON.stringify({ checkedAt: Date.now() })
          : undefined,
    );
    hoisted.redis.set.mockReset();
    hoisted.redis.zRange.mockReset().mockResolvedValue([]);
    hoisted.redis.hGet.mockReset();
    hoisted.redis.hLen.mockReset();
    hoisted.redis.hGetAll.mockReset();
    hoisted.redis.hSet.mockReset();
    hoisted.redis.del.mockReset();
    hoisted.reddit.getAppUser.mockReset();
    hoisted.getAppSettings.mockReset();
    hoisted.processCrosspostDispatchQueue.mockReset();
    hoisted.countPendingCrossposts.mockReset();
    hoisted.processPostKindMigrationBatch.mockReset();
    hoisted.processLegacyAfterSubscribeActionMigrationBatch.mockReset();
    hoisted.dispatchAutomaticGoalRetryJob.mockReset();
    hoisted.processDueOnboardingSubscriberGoal.mockReset();
    hoisted.processDueOnboardingReminder.mockReset();
    hoisted.getQueuedUpdates.mockReset();
    queueScores.clear();
    hoisted.queueUpdate.mockReset();
    hoisted.cancelUpdates.mockReset();
    hoisted.untrackPost.mockReset();
    hoisted.cancelAutoCreateNextGoal.mockReset();
    hoisted.getSubGoalData.mockReset();
    hoisted.checkCompletionStatus.mockReset();
    hoisted.repairAutoCreateNextGoal.mockReset();
    hoisted.withCommunityGoalMutationLease.mockReset();
    hoisted.applyTextFallback.mockReset();
    hoisted.applyGoalPostFrameStyle.mockReset();
    hoisted.removeSubscriberGoalPost.mockReset();
    hoisted.observeDailySubscriberCount.mockReset();
    hoisted.getLastKnownSubscriberCount.mockReset();
    hoisted.resolveAppAccountHealthGate.mockReset();
    hoisted.resolveAppAccountRecoveryGate.mockReset();
    hoisted.dispatchScheduledJobs.mockReset();
    hoisted.retireSubscriberGoalPost.mockReset();
    hoisted.getPostOperationalState.mockReset();
    hoisted.savePostOperationalState.mockReset();
    hoisted.clearPostOperationalState.mockReset();
    hoisted.scheduleHighlightRepair.mockReset();
    hoisted.queueConfirmedSourceDeletionCleanup.mockReset();
    hoisted.queueConfirmedSourceDeletionCleanup.mockResolvedValue("dispatched");
    hoisted.getPostOperationalState.mockResolvedValue(undefined);
    hoisted.retireSubscriberGoalPost.mockImplementation(
      async (_redis: unknown, postId: string) => {
        await hoisted.cancelUpdates(_redis, postId);
        await hoisted.untrackPost(_redis, postId);
        await hoisted.cancelAutoCreateNextGoal(_redis, postId);
        await hoisted.removeSubscriberGoalPost(_redis, postId);
      },
    );
    hoisted.getAppSettings.mockReturnValue(baseSettings);
    hoisted.processCrosspostDispatchQueue.mockResolvedValue(
      emptyCrosspostSummary,
    );
    hoisted.processPostKindMigrationBatch.mockResolvedValue({});
    hoisted.processLegacyAfterSubscribeActionMigrationBatch.mockResolvedValue(
      {},
    );
    hoisted.countPendingCrossposts.mockResolvedValue(0);
    hoisted.dispatchAutomaticGoalRetryJob.mockResolvedValue({ status: "idle" });
    hoisted.processDueOnboardingSubscriberGoal.mockResolvedValue({
      status: "not_due",
      trackedInspected: 0,
      highlightedInspected: 0,
      recentInspected: 0,
    });
    hoisted.processDueOnboardingReminder.mockResolvedValue({
      status: "not_due",
      trackedInspected: 0,
      highlightedInspected: 0,
      recentInspected: 0,
    });
    hoisted.getQueuedUpdates.mockResolvedValue([]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 12,
      recentSubscriber: "",
      completedTime: 0,
      subredditDisplayName: "CorporateGifts",
      colorTheme: "red",
      postHeight: "regular",
      autoCreateNextGoal: true,
      language: "en",
    });
    hoisted.repairAutoCreateNextGoal.mockResolvedValue({
      status: "scheduled",
      runAt: 86_401_000,
      failureCount: 0,
    });
    hoisted.withCommunityGoalMutationLease.mockImplementation(
      async (_redis: unknown, operation: () => Promise<unknown>) => operation(),
    );
    hoisted.redis.hGet.mockResolvedValue(undefined);
    hoisted.redis.hLen.mockResolvedValue(0);
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_test",
      name: "CorporateGifts",
      type: "public",
      numberOfSubscribers: 10,
    });
    hoisted.observeDailySubscriberCount.mockResolvedValue({
      growth: { count: 1, period: "week" },
    });
    hoisted.getLastKnownSubscriberCount.mockResolvedValue(null);
    hoisted.resolveAppAccountHealthGate.mockResolvedValue(undefined);
    hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
      status: "stale",
    });
    hoisted.dispatchScheduledJobs.mockResolvedValue(new Map());
  });

  it("skips crosspost ingestion and pending-depth lookup outside authority installs", async () => {
    hoisted.context.subredditName = "CorporateGifts";

    await onPostsUpdaterJob();

    expect(hoisted.processCrosspostDispatchQueue).not.toHaveBeenCalled();
    expect(hoisted.countPendingCrossposts).not.toHaveBeenCalled();
    expect(hoisted.observeDailySubscriberCount).toHaveBeenCalledWith(
      expect.anything(),
      10,
    );
    expect(
      hoisted.processLegacyAfterSubscribeActionMigrationBatch,
    ).toHaveBeenCalledWith(expect.anything(), {
      name: "CorporateGifts",
      type: "public",
    });
    expect(hoisted.processDueOnboardingSubscriberGoal).toHaveBeenCalledWith({
      reddit: hoisted.reddit,
      redis: expect.anything(),
      appSettings: baseSettings,
      nowMs: expect.any(Number),
      canStart: expect.any(Function),
    });
    expect(hoisted.processDueOnboardingReminder).toHaveBeenCalledWith({
      reddit: hoisted.reddit,
      redis: expect.anything(),
      nowMs: expect.any(Number),
      canStart: expect.any(Function),
    });
  });

  it("runs every cron step in order, as listed in the run summary", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    // Step lines now print only for failed or slow steps, so the order is
    // read from the summary, which lists every action in the order it ran.
    const lines: string[] = [];
    for (const level of ["info", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
    await onPostsUpdaterJob();
    const summaryLine = lines.find((l) => l.includes('"cron_run_summary"'));
    const summary = JSON.parse(
      String(summaryLine).replace("[diagnostic] ", ""),
    ) as Record<string, unknown>;
    // Fast idle actions are listed by name in `idle`; the rest keep their
    // own a_ field, in the order they ran.
    const idle =
      typeof summary.idle === "string" ? summary.idle.split(",") : [];
    const steps = Object.keys(summary)
      .filter((key) => key.startsWith("a_"))
      .map((key) => key.slice(2));
    expect(
      [
        "recovery_gate",
        "community_activity",
        "health_gate",
        "goal_refresh",
        "blacklist_refresh",
        "icon_refresh",
        "milestone_recovery",
        "post_retirement",
        "permission_gated_jobs",
        "crosspost_dispatch",
        "maintenance_migrations",
        "onboarding",
        "automatic_goal_retry",
        "queued_post_updates",
        "goal_health",
      ].filter((step) => !idle.includes(step)),
    ).toEqual(steps);
    expect(idle.length).toBeGreaterThan(0);
    expect([...steps, ...idle].sort()).toEqual(
      [
        "blacklist_refresh",
        "icon_refresh",
        "milestone_recovery",
        "post_retirement",
        "recovery_gate",
        "community_activity",
        "health_gate",
        "goal_refresh",
        "permission_gated_jobs",
        "crosspost_dispatch",
        "maintenance_migrations",
        "onboarding",
        "automatic_goal_retry",
        "queued_post_updates",
        "goal_health",
      ].sort(),
    );
  });

  // Backs the scheduler's Redis with the fault-harness fake, so cron marks,
  // failure history, locks and the real backfills all work.
  const wireFakeRedis = () => {
    const fake = new FakeRedisImpl();
    // As in beforeEach: goal health was checked just now, so it stays idle.
    void fake.set(
      goalHealthThrottleKey,
      JSON.stringify({ checkedAt: Date.now() }),
    );
    const record = hoisted.redis as Record<string, unknown>;
    const saved = { ...record };
    for (const name of Object.getOwnPropertyNames(FakeRedisImpl.prototype)) {
      const method = (fake as unknown as Record<string, unknown>)[name];
      if (name !== "constructor" && typeof method === "function")
        record[name] = method.bind(fake);
    }
    onTestFinished(() => {
      for (const key of Object.keys(record))
        if (!(key in saved)) delete record[key];
      Object.assign(record, saved);
    });
    return fake;
  };
  const captureAll = () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
    return lines;
  };
  const summaryOf = (lines: string[]) =>
    JSON.parse(
      String(lines.find((line) => line.includes('"cron_run_summary"'))).replace(
        "[diagnostic] ",
        "",
      ),
    ) as Record<string, unknown>;
  const healthyRun = () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.processPostKindMigrationBatch.mockResolvedValue({
      scanned: 0,
      failed: 0,
    });
    hoisted.processLegacyAfterSubscribeActionMigrationBatch.mockResolvedValue({
      scanned: 0,
      failed: 0,
    });
    wireFakeRedis();
  };

  it("prints exactly one line, the summary, on a healthy quiet run", async () => {
    healthyRun();
    // The first run finishes one-time backfills, which log their completion.
    captureAll();
    await onPostsUpdaterJob();
    vi.restoreAllMocks();
    const lines = captureAll();
    await onPostsUpdaterJob();

    expect(lines.map((line) => line.slice(0, 200))).toHaveLength(1);
    const summary = summaryOf(lines);
    expect(summary).toMatchObject({
      event: "cron_run_summary",
      failed: 0,
      previousRun: "finished",
      a_community_activity: expect.stringMatching(/^acted\(subscribers=10\)/),
    });
    expect(summary.idle).toContain("queued_post_updates");
    expect(summary.a_goal_refresh).toContain("disabled");
  });

  it("prioritizes pending goal_refresh recovery before startup refreshes and retirement queues (#590 F2/R4)", async () => {
    healthyRun();
    await hoisted.redis.hSet("subscriber_goal_refresh_v1", {
      source: "t3_pending",
      phase: "confirmed",
    });
    const lines = captureAll();
    await onPostsUpdaterJob();
    const summary = summaryOf(lines);
    const actionKeys = Object.keys(summary).filter((key) =>
      key.startsWith("a_"),
    );
    const refreshIdx = actionKeys.indexOf("a_goal_refresh");
    const retirementIdx = actionKeys.indexOf("a_post_retirement");
    expect(refreshIdx).toBeGreaterThanOrEqual(0);
    expect(retirementIdx).toBeGreaterThan(refreshIdx);
  });

  it("prints a line for a slow sub-step and its counts on their own line", async () => {
    healthyRun();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.processPostKindMigrationBatch.mockImplementation(async () => {
      now += 1_000;
      return { scanned: 3, repaired: 1, failed: 0 };
    });
    const lines = captureAll();
    await onPostsUpdaterJob();
    expect(lines).toContain(
      "[posts-updater] step=post_kind_migration slow 1000ms",
    );
    expect(
      lines.find((line) => line.includes("scheduler_maintenance_step_result")),
    ).toBe(
      '[diagnostic] {"event":"scheduler_maintenance_step_result","workflow":"post_kind_migration","scanned":3,"repaired":1}',
    );
    expect(summaryOf(lines)).toMatchObject({
      failed: 0,
      a_maintenance_migrations: expect.stringMatching(
        /^acted\(ran=\d,post_kind_migration[,)]/,
      ),
    });
  });

  it("keeps every step, skip reason and duration when both migrations report many counts (#545 F1)", async () => {
    healthyRun();
    // A first run finishes the one-time backfills and their result lines.
    captureAll();
    await onPostsUpdaterJob();
    vi.restoreAllMocks();
    hoisted.processPostKindMigrationBatch.mockResolvedValue({
      scanned: 10,
      repaired: 4,
      preservedShort: 3,
      recognizedTiny: 2,
      conflicting: 1,
      failed: 0,
    });
    hoisted.processLegacyAfterSubscribeActionMigrationBatch.mockResolvedValue({
      scanned: 25,
      convertedCanonicalCreatePostDefaults: 9,
      convertedActionless: 8,
      preservedExplicit: 7,
      alreadyTopPostDefaults: 6,
      ineligible: 5,
      raced: 4,
      terminal: 3,
      failed: 0,
    });
    const lines = captureAll();
    await onPostsUpdaterJob();

    const results = lines
      .filter((line) => line.includes("scheduler_maintenance_step_result"))
      .map((line) => JSON.parse(line.replace("[diagnostic] ", "")));
    expect(results).toEqual([
      expect.objectContaining({ workflow: "post_kind_migration", scanned: 10 }),
      expect.objectContaining({
        workflow: "after_subscribe_action_migration",
        scanned: 25,
        terminal: 3,
      }),
    ]);
    const maintenance = String(summaryOf(lines).a_maintenance_migrations);
    expect(maintenance).toMatch(
      /^acted\(ran=\d,post_kind_migration,after_subscribe_migration,.*legacy_erasure_retry:none_due,source_deletion_prune:not_due.*\) \d+ms$/,
    );
    expect(maintenance.length).toBeLessThanOrEqual(300);
  });

  it("counts failed migration items as a recurring failure, but not a healthy batch (#545 F3)", async () => {
    healthyRun();
    hoisted.processPostKindMigrationBatch.mockResolvedValue({
      scanned: 1,
      failed: 1,
    });
    const lines = captureAll();
    await onPostsUpdaterJob();
    await onPostsUpdaterJob();
    const summaries = lines
      .filter((line) => line.includes('"cron_run_summary"'))
      .map((line) => JSON.parse(line.replace("[diagnostic] ", "")));
    expect(summaries.map((summary) => summary.failed)).toEqual([1, 1]);
    expect(summaries[1].recurringFailures).toBe(1);
    expect(summaries[1].a_maintenance_migrations).toMatch(
      /^failed\(x2 first recorded \d{4}-[^;]+; ran=\d,post_kind_migration/,
    );
    expect(
      lines.filter(
        (line) =>
          line.includes('"cron_action_failed"') &&
          line.includes('"reason":"post_kind_migration:items_failed"'),
      ),
    ).toHaveLength(2);
    expect(
      lines.find((line) => line.includes("scheduler_maintenance_step_result")),
    ).toMatch(/^\[diagnostic\] \{.*"failed":1/);

    hoisted.processPostKindMigrationBatch.mockResolvedValue({
      scanned: 2,
      repaired: 2,
      failed: 0,
    });
    lines.length = 0;
    await onPostsUpdaterJob();
    expect(summaryOf(lines)).toMatchObject({
      failed: 0,
      a_maintenance_migrations: expect.stringMatching(/^acted\(/),
    });
  });

  it("runs the legacy after-subscribe migration during an NSFW scheduler tick", async () => {
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      name: "CorporateGifts",
      type: "public",
      nsfw: true,
      numberOfSubscribers: 10,
    });
    await onPostsUpdaterJob();
    expect(
      hoisted.processLegacyAfterSubscribeActionMigrationBatch,
    ).toHaveBeenCalledOnce();
  });

  it("keeps running later actions when one throws, and prints a run summary", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.dispatchAutomaticGoalRetryJob.mockRejectedValueOnce(
      new Error("autogoal exploded"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    await onPostsUpdaterJob();

    expect(hoisted.getQueuedUpdates).toHaveBeenCalledOnce();
    const lines = [...error.mock.calls, ...warn.mock.calls].map((c) =>
      String(c[0]),
    );
    const failed = lines.find((l) => l.includes('"cron_action_failed"'));
    expect(failed).toContain('"phase":"automatic_goal_retry"');
    const summary = lines.find((l) => l.includes('"cron_run_summary"'));
    expect(summary).toContain('"a_automatic_goal_retry":"failed(');
    expect(summary).toMatch(/"idle":"[^"]*queued_post_updates/);
  });

  it.each([
    ["processDueOnboardingReminder", "onboarding_reminder:execution"],
    [
      "processDueOnboardingSubscriberGoal",
      "onboarding_subscriber_goal:execution",
    ],
  ] as const)(
    "counts a throw caught by %s and continues the updater",
    async (method, reason) => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted[method].mockRejectedValueOnce(
        new Error("13 INTERNAL: upstream unavailable"),
      );
      vi.spyOn(console, "error").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      await onPostsUpdaterJob();

      expect(hoisted.processDueOnboardingSubscriberGoal).toHaveBeenCalledOnce();
      expect(hoisted.getQueuedUpdates).toHaveBeenCalledOnce();
      const failure = warn.mock.calls
        .map(([line]) => String(line))
        .find(
          (line) =>
            line.includes('"event":"cron_action_failed"') &&
            line.includes('"phase":"onboarding"'),
        );
      expect(failure).toEqual(expect.stringContaining(`"reason":"${reason}"`));
    },
  );
  it("counts a failure that a real action catches itself (R-S8-02)", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.processPostKindMigrationBatch.mockRejectedValueOnce(
      new Error("migration exploded"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});

    await onPostsUpdaterJob();

    const errorLines = error.mock.calls.map((c) => String(c[0]));
    expect(errorLines.some((l) => l.includes('"scheduler_task_failed"'))).toBe(
      true,
    );
    expect(errorLines.some((l) => l.includes('"cron_action_failed"'))).toBe(
      false,
    );
    const warnLines = warn.mock.calls.map((c) => String(c[0]));
    const failed = warnLines.find((l) => l.includes('"cron_action_failed"'));
    expect(failed).toContain('"phase":"maintenance_migrations"');
    // The test Redis has no zRange, so tracking repair also fails and is
    // reported alongside the injected failure.
    expect(failed).toMatch(/"reason":"[^"]*post_kind_migration/);
    const summary = warnLines.find((l) => l.includes('"cron_run_summary"'));
    expect(summary).toContain('"a_maintenance_migrations":"failed(');
    expect(hoisted.getQueuedUpdates).toHaveBeenCalledOnce();
  });

  it("records the aggregate total even with no queued posts", async () => {
    hoisted.context.subredditName = "CorporateGifts";

    await onPostsUpdaterJob();

    expect(hoisted.observeDailySubscriberCount).toHaveBeenCalledWith(
      expect.anything(),
      10,
    );
    expect(hoisted.getQueuedUpdates).toHaveBeenCalledOnce();
  });

  it("continues independent work while permission-dependent queues wait, then resumes", async () => {
    hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
      status: "missing",
    });

    await onPostsUpdaterJob();

    expect(hoisted.resolveAppAccountRecoveryGate).toHaveBeenCalledOnce();
    expect(hoisted.observeDailySubscriberCount).toHaveBeenCalled();
    expect(hoisted.processDueOnboardingReminder).toHaveBeenCalled();
    expect(hoisted.resolveAppAccountHealthGate).not.toHaveBeenCalled();
    expect(hoisted.dispatchScheduledJobs).not.toHaveBeenCalled();
    expect(hoisted.processDueOnboardingSubscriberGoal).not.toHaveBeenCalled();
    expect(hoisted.dispatchAutomaticGoalRetryJob).not.toHaveBeenCalled();
    expect(hoisted.getQueuedUpdates).toHaveBeenCalled();
    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    expect(hoisted.cancelAutoCreateNextGoal).not.toHaveBeenCalled();

    hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
      status: "healthy",
    });
    await onPostsUpdaterJob();
    expect(hoisted.dispatchScheduledJobs).toHaveBeenCalledOnce();
    expect(hoisted.dispatchScheduledJobs).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      baseSettings,
      expect.any(Number),
      expect.objectContaining({ name: "CorporateGifts" }),
      expect.any(Function),
    );
    expect(hoisted.processDueOnboardingSubscriberGoal).toHaveBeenCalledOnce();
    expect(hoisted.dispatchAutomaticGoalRetryJob).toHaveBeenCalledOnce();
  });

  it("defers runner work when earlier scheduler work spends the budget", async () => {
    const startedAt = Date.now();
    let now = startedAt;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.resolveAppAccountHealthGate.mockImplementationOnce(async () => {
      now = startedAt + 20_000;
      return { healthy: true };
    });
    try {
      await onPostsUpdaterJob();
      expect(hoisted.resolveAppAccountHealthGate).toHaveBeenCalledOnce();
      expect(hoisted.dispatchScheduledJobs).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  function queuedEditFixture() {
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const values = new Map<string, string>([
      [goalHealthThrottleKey, JSON.stringify({ checkedAt: clock })],
    ]);
    const expirations = new Map<string, Date | undefined>();
    hoisted.redis.get.mockImplementation(async (key: string) =>
      values.get(key),
    );
    hoisted.redis.set.mockImplementation(
      async (key: string, value: string, options?: { expiration?: Date }) => {
        values.set(key, value);
        expirations.set(key, options?.expiration);
      },
    );
    hoisted.redis.del.mockImplementation(async (key: string) => {
      values.delete(key);
      expirations.delete(key);
    });
    hoisted.context.subredditName = "SubGoal";
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_test",
      name: "SubGoal",
      numberOfSubscribers: 20,
    });
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_gone"]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_gone",
      authorName: "[deleted]",
      removed: false,
      spam: false,
    });
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    return {
      values,
      expirations,
      now: () => clock,
      advance: (ms: number) => {
        clock += ms;
      },
      // D13 (#346): an S1/S10 edit failure is a pause, logged as a warning.
      logs: (event = "subscriber_goal_update_paused") =>
        [...errorSpy.mock.calls, ...warnSpy.mock.calls]
          .map(([line]) => String(line))
          .filter(
            (line) =>
              line.includes(`"${event}"`) &&
              line.includes('"postId":"t3_gone"'),
          ),
    };
  }

  const queuedEditErrors = [
    [
      "S10",
      Object.assign(new Error("5 NOT_FOUND: post t3_gone has been deleted"), {
        code: 5,
      }),
    ],
    [
      "S1",
      Object.assign(
        new Error(
          "13 INTERNAL: failed to fetch existing post t3_gone from runtime db: post not found",
        ),
        { code: 13 },
      ),
    ],
  ] as const;

  it.each(queuedEditErrors)(
    "card #309 proven fixture pauses on a failed %s edit and keeps the post (D13, #346)",
    async (_shape, error) => {
      const fixture = queuedEditFixture();
      hoisted.applyTextFallback.mockRejectedValue(error);

      await onPostsUpdaterJob();

      expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
      expect(fixture.logs()).toHaveLength(1);
      expect(hoisted.retireSubscriberGoalPost).not.toHaveBeenCalled();
      expect(
        hoisted.queueConfirmedSourceDeletionCleanup,
      ).not.toHaveBeenCalled();
      expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
      expect(hoisted.untrackPost).not.toHaveBeenCalled();
    },
  );

  const queuedEditFailureKey = "post_update_failures_v1:t3_gone";
  const queuedEditRecheckKey = getPostUpdateRecheckKey("t3_gone");
  const minute = 60_000;
  const day = 24 * 60 * minute;

  it.each(queuedEditErrors)(
    "backs off a recurring %s edit failure",
    async (_shape, error) => {
      const fixture = queuedEditFixture();
      hoisted.applyTextFallback.mockRejectedValue(error);
      const firstFailedMs = fixture.now();
      await onPostsUpdaterJob();
      expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
      expect(fixture.logs()).toHaveLength(1);

      fixture.advance(minute);
      await onPostsUpdaterJob();
      expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
      expect(fixture.logs()).toHaveLength(1);
      expect(fixture.logs()[0]).toContain('"count":1');
      expect(fixture.logs()[0]).toContain(`"firstFailedMs":${firstFailedMs}`);
      expect(fixture.values.get(queuedEditFailureKey)).toBe(
        JSON.stringify({ count: 1, firstFailedMs }),
      );
      // #346: the streak lasts 7 days past its next recheck, so a long pause
      // can't lose its count and first-seen time between checks.
      expect(fixture.expirations.get(queuedEditFailureKey)).toEqual(
        new Date(firstFailedMs + 2 * minute + 7 * day),
      );
      hoisted.applyTextFallback.mockResolvedValue(undefined);
      fixture.advance(minute);
      await onPostsUpdaterJob();
      expect(fixture.values.has(queuedEditFailureKey)).toBe(false);
    },
  );

  it("coalesces a late edit failure from an overlapping delivery", async () => {
    const fixture = queuedEditFixture();
    const error = queuedEditErrors[0][1];
    const edit = new Gate();
    hoisted.applyTextFallback.mockRejectedValue(error);
    hoisted.applyTextFallback.mockImplementationOnce(async () => {
      edit.arrive();
      await edit.released;
      throw error;
    });
    const overlappingRun = onPostsUpdaterJob();
    await edit.reached;
    try {
      await onPostsUpdaterJob();
    } finally {
      edit.release();
      await overlappingRun;
    }

    await onPostsUpdaterJob();
    expect(hoisted.applyTextFallback).toHaveBeenCalledTimes(2);
    expect(fixture.values.get(queuedEditFailureKey)).toBe(
      JSON.stringify({ count: 1, firstFailedMs: fixture.now() }),
    );
  });

  it("counts a failed edit only once on same-minute replay", async () => {
    const fixture = queuedEditFixture();
    hoisted.applyTextFallback.mockRejectedValue(queuedEditErrors[0][1]);
    await onPostsUpdaterJob();
    await onPostsUpdaterJob();
    expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
    expect(fixture.logs()).toHaveLength(1);
    expect(fixture.values.get(queuedEditFailureKey)).toBe(
      JSON.stringify({ count: 1, firstFailedMs: fixture.now() }),
    );
  });

  it("tries only once a day after exhausting the fast retries", async () => {
    const fixture = queuedEditFixture();
    hoisted.applyTextFallback.mockRejectedValue(queuedEditErrors[0][1]);
    const firstFailedMs = fixture.now();
    for (const delay of [0, 2, 5, 15, 60]) {
      fixture.advance(delay * minute);
      await onPostsUpdaterJob();
    }
    expect(fixture.logs("scheduler_post_update_exhausted")).toHaveLength(1);
    expect(fixture.logs("scheduler_post_update_exhausted")[0]).toContain(
      '"count":5',
    );
    expect(fixture.logs("scheduler_post_update_exhausted")[0]).toContain(
      `"firstFailedMs":${firstFailedMs}`,
    );
    expect(fixture.values.get(queuedEditRecheckKey)).toBe(
      String(fixture.now() + day),
    );
    fixture.advance(day - minute);
    await onPostsUpdaterJob();
    expect(hoisted.applyTextFallback).toHaveBeenCalledTimes(5);
    fixture.advance(minute);
    await onPostsUpdaterJob();
    expect(hoisted.applyTextFallback).toHaveBeenCalledTimes(6);
    expect(fixture.logs().at(-1)).toContain('"count":6');
    expect(fixture.values.get(queuedEditRecheckKey)).toBe(
      String(fixture.now() + day),
    );
  });

  it("clears the failed edit streak on success and resumes normal updates", async () => {
    const fixture = queuedEditFixture();
    hoisted.applyTextFallback.mockRejectedValueOnce(queuedEditErrors[1][1]);
    await onPostsUpdaterJob();
    fixture.advance(2 * minute);
    await onPostsUpdaterJob();
    expect(fixture.values.has(queuedEditFailureKey)).toBe(false);
    expect(hoisted.queueUpdate).toHaveBeenCalledTimes(1);

    fixture.advance(minute);
    await onPostsUpdaterJob();
    expect(hoisted.queueUpdate).toHaveBeenCalledTimes(2);
    expect(fixture.logs()).toHaveLength(1);

    hoisted.applyTextFallback.mockRejectedValueOnce(queuedEditErrors[1][1]);
    fixture.advance(minute);
    await onPostsUpdaterJob();
    expect(fixture.logs()).toHaveLength(2);
  });

  it("caps general non-edit failures at hourly backoff, exhausts at 30 days once, and clears on recovery (#508)", async () => {
    const fixture = queuedEditFixture();
    // 1) Transient propagating non-edit failure (queueUpdate) backs off 2 min, then recovers and clears streak.
    // Note: applyGoalPostFrameStyle catches style API errors internally as best-effort (src/server/core/post.ts).
    hoisted.queueUpdate.mockRejectedValueOnce(
      new Error("redis queue write failed"),
    );
    await onPostsUpdaterJob();
    expect(fixture.values.has(queuedEditFailureKey)).toBe(true);
    expect(hoisted.queueUpdate).toHaveBeenCalledTimes(1);

    // 1 minute later: still backed off, skipped.
    fixture.advance(minute);
    await onPostsUpdaterJob();
    expect(hoisted.queueUpdate).toHaveBeenCalledTimes(1);

    // 2 minutes after failure: retries, succeeds, and clears failure streak.
    fixture.advance(minute);
    await onPostsUpdaterJob();
    expect(hoisted.queueUpdate).toHaveBeenCalledTimes(2);
    expect(fixture.values.has(queuedEditFailureKey)).toBe(false);

    // 2) Persistent general failure (getPostById 13 INTERNAL) stays at 60-minute backoff
    // (not daily) and exhausts at 30 days once.
    hoisted.reddit.getPostById.mockRejectedValue(
      Object.assign(new Error("13 INTERNAL: upstream unavailable"), {
        code: 13,
      }),
    );
    await onPostsUpdaterJob();
    for (const delay of [2 * minute, 5 * minute, 15 * minute, 60 * minute]) {
      fixture.advance(delay);
      await onPostsUpdaterJob();
    }
    expect(fixture.logs("scheduler_post_update_exhausted")).toHaveLength(1);
    // Steady-state recheck for general errors is 60 minutes, not 24 hours.
    expect(fixture.values.get(queuedEditRecheckKey)).toBe(
      String(fixture.now() + 60 * minute),
    );
    for (let dayIndex = 0; dayIndex < 30; dayIndex += 1) {
      fixture.advance(24 * 60 * minute);
      await onPostsUpdaterJob();
    }
    expect(fixture.logs("scheduler_post_update_pause_exhausted")).toHaveLength(
      1,
    );
    // A further recheck after 30-day pause exhaustion does not log pause_exhausted again.
    fixture.advance(30 * 24 * 60 * minute);
    await onPostsUpdaterJob();
    expect(fixture.logs("scheduler_post_update_pause_exhausted")).toHaveLength(
      1,
    );
  });

  it("backs off when confirmed deletion retirement fails and retires immediately when it succeeds (#508)", async () => {
    const fixture = queuedEditFixture();
    const deletedPost = {
      authorName: "[deleted]",
      removed: false,
      removedByCategory: "deleted",
      spam: false,
      archived: false,
      locked: false,
    };

    // Attempt 1: lookup throws S10, confirmation read shows author-deleted,
    // but retireSubscriberGoalPost throws -> records failure streak and backs off 2m.
    hoisted.reddit.getPostById
      .mockRejectedValueOnce(queuedEditErrors[0][1])
      .mockResolvedValueOnce(deletedPost);
    hoisted.retireSubscriberGoalPost.mockRejectedValueOnce(
      new Error("redis retirement write failed"),
    );
    await onPostsUpdaterJob();
    expect(fixture.values.has(queuedEditFailureKey)).toBe(true);
    expect(fixture.values.get(queuedEditRecheckKey)).toBe(
      String(fixture.now() + 2 * minute),
    );
    expect(hoisted.retireSubscriberGoalPost).toHaveBeenCalledTimes(1);

    // 1 minute later: still backed off.
    fixture.advance(minute);
    await onPostsUpdaterJob();
    expect(hoisted.retireSubscriberGoalPost).toHaveBeenCalledTimes(1);

    // 2 minutes after failure: retries, confirms deletion, and retires immediately.
    hoisted.reddit.getPostById
      .mockRejectedValueOnce(queuedEditErrors[0][1])
      .mockResolvedValueOnce(deletedPost);
    fixture.advance(minute);
    await onPostsUpdaterJob();
    expect(hoisted.retireSubscriberGoalPost).toHaveBeenCalledTimes(2);
    expect(hoisted.queueConfirmedSourceDeletionCleanup).toHaveBeenCalledTimes(
      2,
    );
  });

  it("recovers within 60 minutes after a 90-minute getPostById outage and clears the streak (#508)", async () => {
    const fixture = queuedEditFixture();
    const outageError = Object.assign(
      new Error("13 INTERNAL: upstream unavailable"),
      { code: 13 },
    );
    hoisted.reddit.getPostById.mockRejectedValue(outageError);

    // Run every minute during a 90-minute outage.
    for (let elapsed = 0; elapsed < 90; elapsed += 1) {
      await onPostsUpdaterJob();
      fixture.advance(minute);
    }
    expect(fixture.values.has(queuedEditFailureKey)).toBe(true);

    // Outage ends at minute 90; restore getPostById.
    hoisted.reddit.getPostById.mockResolvedValue({
      authorName: "subscriber-goal",
      removed: false,
      spam: false,
      archived: false,
      locked: false,
    });
    hoisted.applyTextFallback.mockClear();

    // Must update within 60 minutes of recovery and clear the streak.
    for (let after = 0; after <= 60; after += 1) {
      await onPostsUpdaterJob();
      if (hoisted.applyTextFallback.mock.calls.length > 0) break;
      fixture.advance(minute);
    }
    expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
    expect(fixture.values.has(queuedEditFailureKey)).toBe(false);
  });

  it("skips the daily count and uses the last-known one for posts when Reddit returns 0 (#541)", async () => {
    const fixture = queuedEditFixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_test",
        name: "SubGoal",
        numberOfSubscribers: 0,
      });
      hoisted.getLastKnownSubscriberCount.mockResolvedValue(74);
      hoisted.getSubGoalData.mockResolvedValue({
        goal: 100,
        completedTime: 0,
        postHeight: "regular",
      });

      await onPostsUpdaterJob();
      fixture.advance(minute);
      await onPostsUpdaterJob();

      expect(hoisted.observeDailySubscriberCount).not.toHaveBeenCalled();
      expect(hoisted.applyTextFallback).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ goal: 100, subscribers: 74 }),
      );
      expect(hoisted.checkCompletionStatus).not.toHaveBeenCalled();
      const summaries = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('"cron_run_summary"'));
      expect(summaries).toHaveLength(2);
      expect(summaries[1]).toContain(`"a_community_activity":"failed(`);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not penalize a busy community lease in checkCompletionStatus (#508)", async () => {
    const fixture = queuedEditFixture();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { CommunityGoalMutationInProgressError } =
        await import("../core/communityGoalMutation");
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_test",
        name: "SubGoal",
        numberOfSubscribers: 100,
      });
      hoisted.getSubGoalData.mockResolvedValue({
        goal: 10,
        completedTime: 0,
        postHeight: "regular",
      });
      hoisted.checkCompletionStatus.mockRejectedValueOnce(
        new CommunityGoalMutationInProgressError(),
      );

      await onPostsUpdaterJob();
      expect(fixture.values.has(queuedEditFailureKey)).toBe(false);
      expect(fixture.values.has(queuedEditRecheckKey)).toBe(false);
      expect(
        infoSpy.mock.calls.some(
          ([line]) =>
            String(line).includes('"event":"scheduler_post_update_deferred"') &&
            String(line).includes('"reason":"lock_busy"'),
        ),
      ).toBe(true);

      // Retries on the very next minute without backoff and completes normally.
      hoisted.checkCompletionStatus.mockResolvedValueOnce(1_000);
      fixture.advance(minute);
      await onPostsUpdaterJob();
      expect(hoisted.checkCompletionStatus).toHaveBeenCalledTimes(2);
      expect(fixture.values.has(queuedEditFailureKey)).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("caps cleanupCompletedUpdate failures without penalizing busy community leases (#508)", async () => {
    const fixture = queuedEditFixture();
    const { CommunityGoalMutationInProgressError } =
      await import("../core/communityGoalMutation");
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 10,
      completedTime: 1_000,
      postHeight: "regular",
    });

    // Busy community lease must NOT record a failure streak.
    hoisted.withCommunityGoalMutationLease.mockRejectedValueOnce(
      new CommunityGoalMutationInProgressError(),
    );
    await onPostsUpdaterJob();
    expect(fixture.values.has(queuedEditFailureKey)).toBe(false);

    // Non-lease error during auto_successor_repair DOES record a failure streak.
    hoisted.withCommunityGoalMutationLease.mockRejectedValueOnce(
      new Error("redis lease backend unavailable"),
    );
    await onPostsUpdaterJob();
    expect(fixture.values.has(queuedEditFailureKey)).toBe(true);

    // After backoff expires, a real cancelUpdates failure increments the streak.
    fixture.advance(2 * minute);
    hoisted.cancelUpdates.mockRejectedValueOnce(
      new Error("redis cancel failed"),
    );
    await onPostsUpdaterJob();
    expect(fixture.values.get(queuedEditFailureKey)).toContain('"count":2');

    // After next backoff expires, successful cleanup clears the failure streak.
    fixture.advance(5 * minute);
    await onPostsUpdaterJob();
    expect(fixture.values.has(queuedEditFailureKey)).toBe(false);
  });

  it("adds the post's removal fields to a failed update log, without changing the outcome (R-W6-01)", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_gone"]);
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_test",
      name: "SubGoal",
      numberOfSubscribers: 20,
    });
    hoisted.reddit.getPostById.mockResolvedValue({
      authorName: "[deleted]",
      removed: false,
      spam: false,
    });
    hoisted.applyTextFallback.mockRejectedValueOnce(
      new Error(
        "13 INTERNAL: failed to fetch existing post t3_gone from runtime db: post not found",
      ),
    );
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    await expect(onPostsUpdaterJob()).resolves.toBeUndefined();

    expect(hoisted.queueUpdate).not.toHaveBeenCalledWith(
      expect.anything(),
      "t3_gone",
      expect.anything(),
    );
    // #346: the same evidence now rides on the pause line (D13).
    const line = warnSpy.mock.calls
      .map((call) => String(call[0]))
      .find((entry) => entry.includes('"subscriber_goal_update_paused"'));
    expect(line).toContain('"postId":"t3_gone"');
    expect(line).toContain('"removedByCategory":"none"');
    expect(line).toContain('"authorDeleted":true');
    expect(line).toContain('"record":"R-W6-01"');
    expect(line).toContain("post not found");
    warnSpy.mockRestore();
  });

  it.each([
    "pending",
    "processing",
    "locked",
    "not_due",
    "insufficient_permissions",
    "verification_failed",
  ])(
    "defers posting during %s recovery while detecting goal completion",
    async (status) => {
      hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({ status });
      hoisted.context.subredditName = "SubGoal";
      hoisted.getQueuedUpdates.mockResolvedValue(["t3_goal"]);
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_test",
        name: "SubGoal",
        numberOfSubscribers: 20,
      });
      hoisted.reddit.getPostById.mockResolvedValue({});
      hoisted.checkCompletionStatus.mockResolvedValue(1_000);
      await onPostsUpdaterJob();
      expect(hoisted.checkCompletionStatus).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        "t3_goal",
      );
      expect(hoisted.applyTextFallback).toHaveBeenCalled();
      expect(hoisted.dispatchAutomaticGoalRetryJob).not.toHaveBeenCalled();
      expect(hoisted.processDueOnboardingSubscriberGoal).not.toHaveBeenCalled();
      expect(hoisted.dispatchScheduledJobs).not.toHaveBeenCalled();
      expect(hoisted.processCrosspostDispatchQueue).not.toHaveBeenCalled();
    },
  );

  it.each(["unknown", "unhealthy", "throw"])(
    "keeps dependent work queued for a %s health result",
    async (status) => {
      if (status === "throw")
        hoisted.resolveAppAccountHealthGate.mockRejectedValue(
          new Error("lookup failed"),
        );
      else
        hoisted.resolveAppAccountHealthGate.mockResolvedValue({
          status,
          healthy: false,
        });
      await onPostsUpdaterJob();
      expect(hoisted.dispatchScheduledJobs).not.toHaveBeenCalled();
      expect(hoisted.dispatchAutomaticGoalRetryJob).not.toHaveBeenCalled();
      expect(hoisted.observeDailySubscriberCount).toHaveBeenCalled();
    },
  );

  it.each(["posts", "all"])(
    "resumes gated work after exhausted health retries verify %s through the real health worker",
    async (permission) => {
      const health = await vi.importActual<
        typeof import("../core/appAccountHealth")
      >("../core/appAccountHealth");
      const { resolveAppAccountHealthGate } = await vi.importActual<
        typeof import("../jobs/appAccountHealth")
      >("../jobs/appAccountHealth");
      const redis = new FakeRedisImpl();
      await redis.hSet(health.appAccountHealthRetryStateKey, {
        status: "exhausted",
        attempts: "3",
        nextRunAt: "1000",
        subredditName: "CorporateGifts",
        lastError: "missing_posts_permission",
      });
      await redis.hSet(health.appAccountHealthStateKey, {
        status: "unhealthy",
      });
      await redis.hSet("app_account_recovery_v1_state", {
        status: "healthy",
        incidentToken: "existing",
      });
      hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
        status: "healthy",
      });
      hoisted.resolveAppAccountHealthGate.mockImplementation((args) =>
        resolveAppAccountHealthGate({ ...args, redis: redis as never }),
      );
      hoisted.reddit.getAppUser.mockResolvedValue({
        username: "subscriber-goal",
        getModPermissionsForSubreddit: async () => [permission],
      });
      const now = vi.spyOn(Date, "now").mockReturnValue(999);
      await onPostsUpdaterJob();
      expect(hoisted.reddit.getAppUser).not.toHaveBeenCalled();
      expect(hoisted.dispatchScheduledJobs).not.toHaveBeenCalled();
      expect(hoisted.dispatchAutomaticGoalRetryJob).not.toHaveBeenCalled();
      expect(hoisted.processDueOnboardingSubscriberGoal).not.toHaveBeenCalled();
      expect(hoisted.observeDailySubscriberCount).toHaveBeenCalledOnce();

      now.mockReturnValue(1000);
      await onPostsUpdaterJob();
      expect(hoisted.reddit.getAppUser).toHaveBeenCalledOnce();
      expect(await redis.hGetAll(health.appAccountHealthRetryStateKey)).toEqual(
        {},
      );
      expect(hoisted.scheduleHighlightRepair).toHaveBeenCalledOnce();
      expect(hoisted.dispatchScheduledJobs).toHaveBeenCalledOnce();
      expect(hoisted.dispatchAutomaticGoalRetryJob).toHaveBeenCalledOnce();
      expect(hoisted.processDueOnboardingSubscriberGoal).toHaveBeenCalledOnce();

      now.mockReturnValue(2000);
      await onPostsUpdaterJob();
      expect(hoisted.reddit.getAppUser).toHaveBeenCalledOnce();
      expect(hoisted.scheduleHighlightRepair).toHaveBeenCalledOnce();
      expect(hoisted.dispatchAutomaticGoalRetryJob).toHaveBeenCalledTimes(2);
    },
  );

  it("isolates aggregate observation failures from the remaining scheduler", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.observeDailySubscriberCount.mockRejectedValue(
      new Error("redis unavailable"),
    );

    await expect(onPostsUpdaterJob()).resolves.toBeUndefined();

    expect(hoisted.processPostKindMigrationBatch).toHaveBeenCalledOnce();
    expect(hoisted.redis.hGetAll).not.toHaveBeenCalledWith(
      "subscriber_stats_migration_state",
    );
    expect(errorSpy).not.toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_task_failed.*(?:subscriber_stats_migration|recent_subscriber_migration)/,
      ),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_task_failed.*subscriber_daily_stats.*redis unavailable.*stack/,
      ),
    );
  });

  it("runs the health check after normal updater work and isolates diagnostic failures", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    hoisted.redis.get.mockImplementation(async (key: string) => {
      if (key === goalHealthThrottleKey)
        throw new Error("diagnostic read unavailable");
      return undefined;
    });

    await expect(onPostsUpdaterJob()).resolves.toBeUndefined();

    expect(hoisted.getQueuedUpdates).toHaveBeenCalledOnce();
    // Earlier actions can warn too (cron_action_failed), so compare against
    // the goal health warning itself.
    const healthWarning = warning.mock.calls.findIndex((call) =>
      String(call[0]).includes("goal_health_check_failed"),
    );
    expect(healthWarning).toBeGreaterThanOrEqual(0);
    expect(hoisted.getQueuedUpdates.mock.invocationCallOrder[0]).toBeLessThan(
      warning.mock.invocationCallOrder[healthWarning] ?? 0,
    );
    expect(hoisted.dispatchAutomaticGoalRetryJob).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_health_check_failed.*diagnostic read unavailable/,
      ),
    );
    expect(hoisted.reddit.getCurrentSubreddit).toHaveBeenCalledOnce();
  });

  it("isolates the aggregate Reddit lookup when no posts need updating", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.reddit.getCurrentSubreddit.mockRejectedValue(
      new Error("reddit unavailable"),
    );

    await expect(onPostsUpdaterJob()).resolves.toBeUndefined();

    expect(hoisted.observeDailySubscriberCount).not.toHaveBeenCalled();
    expect(hoisted.processPostKindMigrationBatch).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_task_failed.*current_subreddit.*reddit unavailable.*stack/,
      ),
    );
  });

  it.each(["dispatch", "pending_depth"])(
    "isolates crosspost %s failure and continues the same scheduler tick",
    async (phase) => {
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      hoisted.context.subredditName = "SubGoal";
      const failure = new Error(`crosspost ${phase} unavailable`);
      if (phase === "dispatch")
        hoisted.processCrosspostDispatchQueue.mockRejectedValue(failure);
      else hoisted.countPendingCrossposts.mockRejectedValue(failure);
      hoisted.getQueuedUpdates.mockResolvedValue(["t3_active"]);
      hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_active" });

      await expect(onPostsUpdaterJob()).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `scheduler_task_failed.*crosspost_dispatch.*crosspost ${phase} unavailable.*stack`,
          ),
        ),
      );
      expect(
        hoisted.processCrosspostDispatchQueue,
      ).toHaveBeenCalledExactlyOnceWith(
        baseSettings,
        "scheduler_posts_updater",
        expect.any(Number),
      );
      expect(hoisted.countPendingCrossposts).toHaveBeenCalledTimes(
        phase === "dispatch" ? 0 : 1,
      );
      expect(hoisted.processPostKindMigrationBatch).toHaveBeenCalledOnce();
      expect(hoisted.processDueOnboardingSubscriberGoal).toHaveBeenCalledOnce();
      expect(hoisted.dispatchAutomaticGoalRetryJob).toHaveBeenCalledOnce();
      expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
      expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalledOnce();
      expect(hoisted.queueUpdate).toHaveBeenCalledWith(
        hoisted.redis,
        "t3_active",
        expect.any(Date),
      );
    },
  );

  it("skips crosspost dispatch and depth reads on a permission-gated authority tick", async () => {
    hoisted.context.subredditName = "SubGoal";
    hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
      status: "missing",
    });
    await onPostsUpdaterJob();
    expect(hoisted.processCrosspostDispatchQueue).not.toHaveBeenCalled();
    expect(hoisted.countPendingCrossposts).not.toHaveBeenCalled();
    expect(hoisted.processPostKindMigrationBatch).toHaveBeenCalledOnce();
  });

  it("runs crosspost ingestion from the authority install", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "SubGoal";
    hoisted.countPendingCrossposts.mockResolvedValue(1);

    await onPostsUpdaterJob();

    expect(hoisted.dispatchScheduledJobs).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      baseSettings,
      expect.any(Number),
      undefined,
      expect.any(Function),
    );
    expect(hoisted.processCrosspostDispatchQueue).toHaveBeenCalledWith(
      baseSettings,
      "scheduler_posts_updater",
      expect.any(Number),
    );
    expect(hoisted.countPendingCrossposts).toHaveBeenCalledWith(
      expect.anything(),
      "SubGoal",
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /\[crosspost\] scheduler ingestion summary: status=success.*pendingDepth=1 error=none/,
      ),
    );
  });

  it.each([
    "moderator",
    "automod_filtered",
    "reddit",
    "community_ops",
    "new_remover",
  ])(
    "pauses %s removal without losing queued work, then resumes when active",
    async (category) => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.getQueuedUpdates.mockResolvedValue(["t3_removed"]);
      const post = {
        id: "t3_removed",
        removedByCategory: category as string | undefined,
      };
      hoisted.reddit.getPostById.mockResolvedValue(post);
      await onPostsUpdaterJob();
      expect(hoisted.retireSubscriberGoalPost).not.toHaveBeenCalled();
      expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
      expect(hoisted.untrackPost).not.toHaveBeenCalled();
      expect(hoisted.cancelAutoCreateNextGoal).not.toHaveBeenCalled();
      expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
      expect(
        hoisted.queueConfirmedSourceDeletionCleanup,
      ).not.toHaveBeenCalled();
      expect(hoisted.applyTextFallback).not.toHaveBeenCalled();
      expect(hoisted.applyGoalPostFrameStyle).not.toHaveBeenCalled();
      expect(hoisted.queueUpdate).not.toHaveBeenCalled();
      post.removedByCategory = undefined;
      await onPostsUpdaterJob();
      expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
      expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalledOnce();
      expect(hoisted.queueUpdate).toHaveBeenCalledWith(
        expect.anything(),
        "t3_removed",
        expect.any(Date),
      );
      expect(hoisted.retireSubscriberGoalPost).not.toHaveBeenCalled();
    },
  );

  it.each(["moderator", "content_takedown"])(
    "rechecks %s-removed completed posts hourly while retaining queued work",
    async (category) => {
      let clock = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      const values = new Map<string, string>();
      hoisted.redis.get.mockImplementation(async (key: string) =>
        values.get(key),
      );
      hoisted.redis.set.mockImplementation(
        async (key: string, value: string) => {
          values.set(key, value);
        },
      );
      hoisted.redis.del.mockImplementation(async (key: string) => {
        values.delete(key);
      });
      hoisted.getQueuedUpdates.mockResolvedValue(["t3_removed"]);
      const goalData = await hoisted.getSubGoalData();
      hoisted.getSubGoalData.mockResolvedValue({
        ...goalData,
        completedTime: clock - 1,
      });
      const post = {
        id: "t3_removed",
        removedByCategory: category as string | undefined,
      };
      hoisted.reddit.getPostById.mockResolvedValue(post);
      await onPostsUpdaterJob();
      expect(hoisted.reddit.getPostById).toHaveBeenCalledTimes(1);
      expect(hoisted.redis.set).toHaveBeenCalledWith(
        "subscriber_goal_update_recheck_v1:t3_removed",
        String(clock + 3_600_000),
        { expiration: new Date(clock + 3_600_000) },
      );
      clock += 60_000;
      await onPostsUpdaterJob();
      expect(hoisted.reddit.getPostById).toHaveBeenCalledTimes(1);
      expect(hoisted.applyTextFallback).not.toHaveBeenCalled();
      expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
      post.removedByCategory = undefined;
      clock += 3_540_000;
      await onPostsUpdaterJob();
      expect(hoisted.reddit.getPostById).toHaveBeenCalledTimes(2);
      expect(hoisted.applyTextFallback).toHaveBeenCalledOnce();
      expect(hoisted.redis.del).toHaveBeenCalledWith(
        "subscriber_goal_update_recheck_v1:t3_removed",
      );
      expect(hoisted.retireSubscriberGoalPost).not.toHaveBeenCalled();
    },
  );

  it("does not reconcile completion or update a filtered goal before checking removal", async () => {
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_filtered"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 5,
      completedTime: 0,
      postHeight: "regular",
    });
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_filtered",
      spam: true,
    });
    await onPostsUpdaterJob();
    expect(hoisted.checkCompletionStatus).not.toHaveBeenCalled();
    expect(hoisted.applyTextFallback).not.toHaveBeenCalled();
    expect(hoisted.retireSubscriberGoalPost).not.toHaveBeenCalled();
  });

  it("cleans up deleted posts without updating or requeueing", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_deleted"]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_deleted",
      removedByCategory: "deleted",
    });

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "t3_deleted",
    );
    expect(hoisted.queueConfirmedSourceDeletionCleanup).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      baseSettings,
      {
        postId: "t3_deleted",
        subredditId: "t5_test",
        subredditName: "CorporateGifts",
      },
    );
    expect(hoisted.untrackPost).toHaveBeenCalledWith(
      expect.anything(),
      "t3_deleted",
    );
    expect(hoisted.cancelAutoCreateNextGoal).toHaveBeenCalledWith(
      expect.anything(),
      "t3_deleted",
    );
    expect(hoisted.applyTextFallback).not.toHaveBeenCalled();
    expect(hoisted.queueUpdate).not.toHaveBeenCalled();
  });

  it("updates and requeues active posts with no removedByCategory", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_active"]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_active",
      removedByCategory: undefined,
    });

    await onPostsUpdaterJob();

    expect(hoisted.applyTextFallback).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t3_active" }),
      expect.objectContaining({
        goal: 12,
        subscribers: 10,
        subredditName: "CorporateGifts",
      }),
    );
    expect(hoisted.queueUpdate).toHaveBeenCalledWith(
      expect.anything(),
      "t3_active",
      expect.any(Date),
    );
    expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t3_active" }),
      "regular",
    );
    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    expect(hoisted.untrackPost).not.toHaveBeenCalled();
    expect(hoisted.cancelAutoCreateNextGoal).not.toHaveBeenCalled();
  });

  it("skips rendering an archived goal while preserving completion checks", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      name: "CorporateGifts",
      type: "public",
      numberOfSubscribers: 20,
    });
    hoisted.checkCompletionStatus.mockResolvedValue(1_000);
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_archived"]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_archived",
      archived: true,
      locked: false,
    });

    await onPostsUpdaterJob();

    expect(hoisted.checkCompletionStatus).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "t3_archived",
    );
    expect(hoisted.applyTextFallback).not.toHaveBeenCalled();
    expect(hoisted.applyGoalPostFrameStyle).not.toHaveBeenCalled();
    expect(hoisted.savePostOperationalState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        postId: "t3_archived",
        archived: true,
      }),
    );
    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "t3_archived",
    );
  });

  it("continues rendering a locked goal without unlocking it", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_locked"]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_locked",
      archived: false,
      locked: true,
    });

    await onPostsUpdaterJob();

    expect(hoisted.applyTextFallback).toHaveBeenCalled();
    expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalled();
    expect(hoisted.savePostOperationalState).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ locked: true, archived: false }),
    );
  });

  it("repairs short post frame styles for active queued posts", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_short"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 12,
      recentSubscriber: "",
      completedTime: 0,
      subredditDisplayName: "CorporateGifts",
      colorTheme: "red",
      postHeight: "short",
      autoCreateNextGoal: true,
      language: "en",
    });
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_short",
      removedByCategory: undefined,
    });

    await onPostsUpdaterJob();

    expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t3_short" }),
      "short",
    );
    expect(hoisted.queueUpdate).toHaveBeenCalledWith(
      expect.anything(),
      "t3_short",
      expect.any(Date),
    );
  });

  it("retires a missing post only after a fresh read shows author deletion (D13, #346)", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_missing"]);
    hoisted.reddit.getPostById
      .mockRejectedValueOnce(
        Object.assign(new Error("post not found"), { status: 404 }),
      )
      .mockResolvedValueOnce({
        id: "t3_missing",
        removedByCategory: "deleted",
      });

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "t3_missing",
    );
    expect(hoisted.queueConfirmedSourceDeletionCleanup).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      baseSettings,
      {
        postId: "t3_missing",
        subredditId: "t5_test",
        subredditName: "CorporateGifts",
      },
    );
    expect(hoisted.untrackPost).toHaveBeenCalledWith(
      expect.anything(),
      "t3_missing",
    );
    expect(hoisted.cancelAutoCreateNextGoal).toHaveBeenCalledWith(
      expect.anything(),
      "t3_missing",
    );
    expect(hoisted.queueUpdate).not.toHaveBeenCalled();
  });

  it("pauses instead of retiring when a 404 lookup is not confirmed (R-S9-19, #346)", async () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_missing"]);
    hoisted.reddit.getPostById.mockRejectedValue(
      Object.assign(new Error("post not found"), { status: 404 }),
    );

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    expect(hoisted.untrackPost).not.toHaveBeenCalled();
    expect(hoisted.cancelAutoCreateNextGoal).not.toHaveBeenCalled();
    expect(hoisted.queueConfirmedSourceDeletionCleanup).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /subscriber_goal_update_paused.*"postId":"t3_missing".*"lookupOutcome":"missing".*"reason":"recheck_missing".*"count":1/,
      ),
    );
  });

  it("keeps transient post lookup errors queued for retry", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_retry"]);
    hoisted.reddit.getPostById.mockRejectedValue(
      new Error("503 Service Unavailable"),
    );

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    expect(hoisted.untrackPost).not.toHaveBeenCalled();
    expect(hoisted.cancelAutoCreateNextGoal).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_post_update_failed.*t3_retry.*503 Service Unavailable.*stack/,
      ),
    );
  });

  it("cleans up invalid post ids from queue and tracking", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["bad_id"]);

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "bad_id",
    );
    expect(hoisted.untrackPost).toHaveBeenCalledWith(
      expect.anything(),
      "bad_id",
    );
    expect(hoisted.cancelAutoCreateNextGoal).toHaveBeenCalledWith(
      expect.anything(),
      "bad_id",
    );
    expect(hoisted.reddit.getPostById).not.toHaveBeenCalled();
  });

  it("renders and requeues posts with emergency goal data", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_no_goal"]);
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_no_goal" });
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 0,
      recentSubscriber: "",
      completedTime: 0,
      subredditDisplayName: "CorporateGifts",
      colorTheme: "red",
      postHeight: "regular",
      autoCreateNextGoal: true,
      language: "en",
    });

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    expect(hoisted.untrackPost).not.toHaveBeenCalled();
    expect(hoisted.cancelAutoCreateNextGoal).not.toHaveBeenCalled();
    expect(hoisted.applyTextFallback).toHaveBeenCalledWith(
      { id: "t3_no_goal" },
      expect.objectContaining({ goal: 15, subscribers: 10 }),
    );
    expect(hoisted.queueUpdate).toHaveBeenCalledWith(
      expect.anything(),
      "t3_no_goal",
      expect.any(Date),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /subscriber_goal_emergency_fallback.*post_update.*t3_no_goal.*"recoveredGoal":15/,
      ),
    );
  });

  it("logs the emergency fallback error once and reports the post as a recurring cron failure (R-S9-12)", async () => {
    resetDiagnosticOnceKeys();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_no_goal"]);
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_no_goal" });
    hoisted.getSubGoalData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
      goal: 0,
      recentSubscriber: "",
      completedTime: 0,
      subredditDisplayName: "CorporateGifts",
      colorTheme: "red",
      postHeight: "regular",
      autoCreateNextGoal: true,
      language: "en",
    });

    await onPostsUpdaterJob();
    await onPostsUpdaterJob();

    const fallbackErrors = error.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('"subscriber_goal_emergency_fallback"'));
    expect(fallbackErrors).toHaveLength(1);
    const failures = warn.mock.calls
      .map((c) => String(c[0]))
      .filter(
        (l) =>
          l.includes('"cron_action_failed"') &&
          l.includes("goal_unusable:post:t3_no_goal"),
      );
    expect(failures).toHaveLength(2);
    expect(hoisted.applyTextFallback).toHaveBeenCalledTimes(2);
  });

  it("repairs successor work for a goal completed on the current tick before cleanup", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      name: "CorporateGifts",
      type: "public",
      numberOfSubscribers: 12,
    });
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_completed_now"]);
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_completed_now" });
    hoisted.checkCompletionStatus.mockResolvedValue(1_000);
    hoisted.getSubGoalData
      .mockResolvedValueOnce({
        goal: 12,
        completedTime: 0,
        autoCreateNextGoal: true,
        postHeight: "regular",
        colorTheme: "red",
        language: "en",
      })
      .mockResolvedValue({
        goal: 12,
        completedTime: 1_000,
        autoCreateNextGoal: true,
        postHeight: "regular",
        colorTheme: "red",
        language: "en",
      });

    await onPostsUpdaterJob();

    expect(hoisted.repairAutoCreateNextGoal).toHaveBeenCalledWith(
      expect.anything(),
      "t3_completed_now",
      1_000,
    );
    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "t3_completed_now",
    );
  });

  it("defers a completed source's cleanup on a busy lease with an info log, not an error (#348)", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_busy"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 12,
      completedTime: 1_000,
      postHeight: "regular",
      colorTheme: "red",
      language: "en",
    });
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_busy" });
    const { CommunityGoalMutationInProgressError } =
      await import("../core/communityGoalMutation");
    hoisted.withCommunityGoalMutationLease.mockRejectedValueOnce(
      new CommunityGoalMutationInProgressError(),
    );

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_post_update_deferred.*"postId":"t3_busy".*"reason":"lock_busy"/,
      ),
    );
    expect(errorSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("scheduler_post_update_failed"),
    );

    await onPostsUpdaterJob();
    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "t3_busy",
    );
  });

  it("counts repeated budget skips for both startup refreshes", async () => {
    const fake = wireFakeRedis();
    const lines = captureAll();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const get = fake.hGet.bind(fake);
    let paused = false;
    // Simulate a pause during run-start bookkeeping, before either action.
    hoisted.redis.hGet = vi.fn(async (key: string, field: string) => {
      if (!paused && field === "startedMs") {
        paused = true;
        now += 18_000;
      }
      return get(key, field);
    });
    try {
      for (let count = 1; count <= 2; count++) {
        paused = false;
        lines.length = 0;
        await onPostsUpdaterJob();
        const summary = summaryOf(lines);
        for (const name of ["blacklist_refresh", "icon_refresh"]) {
          expect(summary["a_" + name]).toContain(
            "failed(x" + count + " first recorded",
          );
          expect(summary["a_" + name]).toContain("skipped:budget_exhausted");
        }
      }
      expect(hoisted.reddit.getWikiPage).not.toHaveBeenCalled();
      expect(hoisted.reddit.getSubredditStyles).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("refreshes the blacklist on busy ticks before queued updates exhaust the budget", async () => {
    const fake = wireFakeRedis();
    const lines = captureAll();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.reddit.getWikiPage
      .mockResolvedValueOnce({ content: '[{"name":"CorporateGifts"}]' })
      .mockResolvedValueOnce({ content: "[]" });
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_first", "t3_second"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 1_000_000,
      completedTime: 0,
      postHeight: "regular",
      colorTheme: "red",
      language: "en",
    });
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => {
      now += 20_000;
      return { id };
    });
    try {
      for (const expected of ['["corporategifts"]', "[]"]) {
        lines.length = 0;
        await onPostsUpdaterJob();
        expect(lines.join(" ")).toMatch(
          /scheduler_post_updates_deferred.*budget_exhausted/,
        );
        expect(await fake.get(blacklistLastKnownKey)).toBe(expected);
        expect(hoisted.reddit.getSubredditStyles).toHaveBeenCalledWith(
          "t5_test",
        );
        expect(await fake.get(savedIconKey("t5_test"))).toContain("/icon.png");
        expect(summaryOf(lines).a_blacklist_refresh).toMatch(
          /^acted\(updated\)/,
        );
        now += 11 * 60_000;
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("stops queued post updates at the run deadline and logs the deferred count (R-S7-07, #348)", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_first", "t3_second"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 1_000_000,
      completedTime: 0,
      postHeight: "regular",
      colorTheme: "red",
      language: "en",
    });
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => {
      clock += 25_000;
      return { id };
    });
    try {
      await onPostsUpdaterJob();
    } finally {
      now.mockRestore();
    }

    expect(hoisted.reddit.getPostById.mock.calls.flat()).toEqual(["t3_first"]);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_post_updates_deferred.*"reason":"budget_exhausted".*"attempted":1.*"deferred":1/,
      ),
    );
  });

  it("keeps a completed source queued after repair failure and cleans it on a successful tick", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_stranded"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 12,
      completedTime: 1_000,
      autoCreateNextGoal: true,
      postHeight: "regular",
      colorTheme: "red",
      language: "en",
    });
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_stranded" });
    hoisted.repairAutoCreateNextGoal
      .mockRejectedValueOnce(new Error("redis unavailable"))
      .mockResolvedValueOnce({
        status: "scheduled",
        runAt: 86_401_000,
        failureCount: 0,
      });

    await onPostsUpdaterJob();
    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_post_update_failed.*auto_successor_repair.*t3_stranded.*redis unavailable.*stack/,
      ),
    );

    await onPostsUpdaterJob();
    expect(hoisted.repairAutoCreateNextGoal).toHaveBeenCalledTimes(2);
    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "t3_stranded",
    );
  });

  it("rechecks repaired work when completed-source cleanup fails", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_cleanup_retry"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 12,
      completedTime: 1_000,
      autoCreateNextGoal: true,
      postHeight: "regular",
      colorTheme: "red",
      language: "en",
    });
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_cleanup_retry" });
    hoisted.cancelUpdates
      .mockRejectedValueOnce(new Error("cleanup unavailable"))
      .mockResolvedValueOnce(undefined);

    await onPostsUpdaterJob();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /scheduler_post_update_failed.*completed_update_cleanup.*t3_cleanup_retry.*cleanup unavailable.*stack/,
      ),
    );
    await onPostsUpdaterJob();

    expect(hoisted.repairAutoCreateNextGoal).toHaveBeenCalledTimes(2);
    expect(hoisted.cancelUpdates).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["disabled", false, undefined, undefined],
    ["superseded", true, "t3_successor", undefined],
    [
      "onboarding takeover",
      true,
      undefined,
      {
        intent: "orphaned_completed_goal",
        replacementSourcePostId: "t3_terminal",
        status: "pending",
      },
    ],
  ])(
    "respects %s completed-source decisions",
    async (_label, autoCreateNextGoal, successor, onboarding) => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.getQueuedUpdates.mockResolvedValue(["t3_terminal"]);
      hoisted.getSubGoalData.mockResolvedValue({
        goal: 12,
        completedTime: 1_000,
        autoCreateNextGoal,
        postHeight: "regular",
        colorTheme: "red",
        language: "en",
      });
      hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_terminal" });
      hoisted.redis.hGet.mockImplementation(
        async (key: string, field: string) => {
          if (key === "auto_create_next_goal_v1_successors") return successor;
          return onboarding?.[field as keyof typeof onboarding];
        },
      );

      await onPostsUpdaterJob();

      if (_label === "disabled") {
        expect(hoisted.repairAutoCreateNextGoal).toHaveBeenCalledWith(
          expect.anything(),
          "t3_terminal",
          1_000,
        );
      } else {
        expect(hoisted.repairAutoCreateNextGoal).not.toHaveBeenCalled();
      }
      expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
        expect.anything(),
        "t3_terminal",
      );
    },
  );

  it("preserves exhausted successor state while cleaning the completed source", async () => {
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_exhausted"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 12,
      completedTime: 1_000,
      autoCreateNextGoal: true,
      postHeight: "regular",
      colorTheme: "red",
      language: "en",
    });
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_exhausted" });
    hoisted.repairAutoCreateNextGoal.mockResolvedValue({
      status: "exhausted",
      failureCount: 6,
    });

    await onPostsUpdaterJob();

    expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
      expect.anything(),
      "t3_exhausted",
    );
  });

  it.each(["onboarding_reconciliation", "unknown"])(
    "clears %s successor suppression and repairs mandatory work",
    async (automaticSuccessorSuppression) => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.getQueuedUpdates.mockResolvedValue(["t3_suppressed"]);
      hoisted.getSubGoalData.mockResolvedValue({
        goal: 12,
        completedTime: 1_000,
        autoCreateNextGoal: true,
        automaticSuccessorSuppression,
        postHeight: "regular",
        colorTheme: "red",
        language: "en",
      });
      hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_suppressed" });

      await onPostsUpdaterJob();

      expect(hoisted.clearAutomaticSuccessorSuppression).toHaveBeenCalledWith(
        expect.anything(),
        "t3_suppressed",
      );
      expect(hoisted.repairAutoCreateNextGoal).toHaveBeenCalledWith(
        expect.anything(),
        "t3_suppressed",
        1_000,
      );
      expect(hoisted.cancelUpdates).toHaveBeenCalledWith(
        expect.anything(),
        "t3_suppressed",
      );
    },
  );

  it("does not perform a stale repair after overlapping work maps a successor", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_overlap"]);
    hoisted.getSubGoalData.mockResolvedValue({
      goal: 12,
      completedTime: 1_000,
      autoCreateNextGoal: true,
      postHeight: "regular",
      colorTheme: "red",
      language: "en",
    });
    hoisted.reddit.getPostById.mockResolvedValue({ id: "t3_overlap" });
    hoisted.withCommunityGoalMutationLease
      .mockRejectedValueOnce(new Error("community mutation in progress"))
      .mockImplementationOnce(
        async (_redis: unknown, operation: () => Promise<unknown>) =>
          operation(),
      );

    await onPostsUpdaterJob();
    expect(hoisted.cancelUpdates).not.toHaveBeenCalled();

    hoisted.redis.hGet.mockImplementation(async (key: string) =>
      key === "auto_create_next_goal_v1_successors"
        ? "t3_newer_successor"
        : undefined,
    );
    await onPostsUpdaterJob();

    expect(hoisted.repairAutoCreateNextGoal).not.toHaveBeenCalled();
    expect(hoisted.cancelUpdates).toHaveBeenCalledOnce();
  });

  it("starts no maintenance step after the run's deadline, and logs each skip (#398)", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    const startedAt = Date.now();
    let now = startedAt;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.context.subredditName = "CorporateGifts";
    // An earlier step uses the whole budget.
    hoisted.resolveAppAccountHealthGate.mockImplementationOnce(async () => {
      now = startedAt + 20_000;
      return { healthy: true };
    });
    try {
      await onPostsUpdaterJob();
    } finally {
      clock.mockRestore();
    }

    expect(hoisted.processPostKindMigrationBatch).not.toHaveBeenCalled();
    expect(
      hoisted.processLegacyAfterSubscribeActionMigrationBatch,
    ).not.toHaveBeenCalled();
    const lines = infoSpy.mock.calls.map(([line]) => String(line));
    expect(
      lines.some((line) => line.includes("step=subscriber_tracking_repair")),
    ).toBe(false);
    for (const workflow of [
      "post_kind_migration",
      "after_subscribe_action_migration",
      "subscriber_tracking_repair",
    ]) {
      expect(lines).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `scheduler_maintenance_step_skipped.*"workflow":"${workflow}".*"reason":"budget_exhausted"`,
          ),
        ),
      );
    }
  });

  it("reads the update queue in bounded pages and reaches posts behind paused ones (#398)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    const queue = Array.from({ length: 120 }, (_, i) => `t3_p${i}`);
    hoisted.getQueuedUpdates.mockResolvedValue(queue);
    // Every post is paused, so none is re-queued and all keep their place.
    hoisted.redis.get.mockImplementation(async (key: string) =>
      key === blacklistLastKnownKey
        ? "[]"
        : key === goalHealthThrottleKey
          ? JSON.stringify({ checkedAt: Date.now() })
          : key.startsWith("subscriber_goal_update_recheck_v1:")
            ? String(Date.now() + 60_000)
            : undefined,
    );
    const updaterData = await import("../data/updaterData");
    const read = vi.spyOn(updaterData, "getQueuedUpdatesPage");
    await onPostsUpdaterJob();
    const counts = read.mock.calls.map((call) => call[1].count);

    expect(counts.length).toBeGreaterThan(1);
    expect(counts.every((count) => count === 50)).toBe(true);
    // Every post was reached: each one's recheck gate was read. The skips
    // are reported in one summary line (#361 item 12).
    const reached = new Set(
      hoisted.redis.get.mock.calls
        .map(([key]) => String(key))
        .filter((key) => key.startsWith("subscriber_goal_update_recheck_v1:")),
    );
    expect(reached.size).toBe(120);
    const summaries = vi
      .mocked(console.info)
      .mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes("recheck_not_due"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatch(/"skipped":120/);
  });

  it("logs the paused-skip summary when a later queue page fails (#361 item 12)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    const queue = Array.from({ length: 120 }, (_, i) => `t3_p${i}`);
    hoisted.getQueuedUpdates
      .mockResolvedValueOnce(queue)
      .mockRejectedValueOnce(new Error("injected page read failure"));
    hoisted.redis.get.mockImplementation(async (key: string) =>
      key === blacklistLastKnownKey
        ? "[]"
        : key === goalHealthThrottleKey
          ? JSON.stringify({ checkedAt: Date.now() })
          : key.startsWith("subscriber_goal_update_recheck_v1:")
            ? String(Date.now() + 60_000)
            : undefined,
    );

    await onPostsUpdaterJob();

    const summaries = vi
      .mocked(console.info)
      .mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes("recheck_not_due"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatch(/"skipped":50/);
    // The read failure still reaches the cron action's error handling.
    expect(
      [...errorSpy.mock.calls, ...vi.mocked(console.warn).mock.calls].some(
        (call) =>
          call.map(String).join(" ").includes("injected page read failure"),
      ),
    ).toBe(true);
  });

  it("updates each queued post once while updated posts leave the read range (#398)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    // Re-queuing gives a post a later score, outside this run's range; the
    // page mock drops it the same way.
    const queue = Array.from({ length: 70 }, (_, i) => `t3_a${i}`);
    hoisted.getQueuedUpdates.mockImplementation(async () => [...queue]);
    hoisted.queueUpdate.mockImplementation(
      async (_redis: unknown, postId: string) => {
        queue.splice(queue.indexOf(postId), 1);
      },
    );
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      removedByCategory: undefined,
    }));

    await onPostsUpdaterJob();

    const updated = hoisted.applyTextFallback.mock.calls.map(
      ([post]) => (post as { id: string }).id,
    );
    expect(updated).toHaveLength(70);
    expect(new Set(updated).size).toBe(70);
    expect(queue).toEqual([]);
  });

  it("skips paused posts at the front instead of rereading them for each later post (#398)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    const paused = Array.from({ length: 49 }, (_, i) => `t3_p${i}`);
    const active = Array.from({ length: 30 }, (_, i) => `t3_a${i}`);
    const queue = [...paused, ...active];
    hoisted.getQueuedUpdates.mockImplementation(async () => [...queue]);
    hoisted.queueUpdate.mockImplementation(
      async (_redis: unknown, postId: string) => {
        queue.splice(queue.indexOf(postId), 1);
      },
    );
    hoisted.redis.get.mockImplementation(async (key: string) =>
      key === blacklistLastKnownKey
        ? "[]"
        : key === goalHealthThrottleKey
          ? JSON.stringify({ checkedAt: Date.now() })
          : /^subscriber_goal_update_recheck_v1:t3_p/.test(key)
            ? String(Date.now() + 60_000)
            : undefined,
    );
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      removedByCategory: undefined,
    }));
    const updaterData = await import("../data/updaterData");
    const read = vi.spyOn(updaterData, "getQueuedUpdatesPage");

    await onPostsUpdaterJob();

    expect(hoisted.applyTextFallback).toHaveBeenCalledTimes(30);
    // Without skipping the front, each active post would need its own read.
    expect(read.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("processes all 150 equal-score queued posts without skipping when processed posts leave the range (#512)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    const sharedScore = 1_000;
    const queue = Array.from({ length: 150 }, (_, i) => `t3_eq${i}`);
    const updaterData = await import("../data/updaterData");
    const pageSpy = vi
      .spyOn(updaterData, "getQueuedUpdatesPage")
      .mockImplementation(async (_redis, range) =>
        queue
          .filter(
            () =>
              sharedScore >= range.minScore && sharedScore <= range.maxScore,
          )
          .slice(range.offset, range.offset + range.count)
          .map((member) => ({ member, score: sharedScore })),
      );
    hoisted.queueUpdate.mockImplementation(
      async (_redis: unknown, postId: string) => {
        const index = queue.indexOf(postId);
        if (index >= 0) queue.splice(index, 1);
      },
    );
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      removedByCategory: undefined,
    }));

    try {
      await onPostsUpdaterJob();
    } finally {
      pageSpy.mockRestore();
    }

    const updated = hoisted.applyTextFallback.mock.calls.map(
      ([post]) => (post as { id: string }).id,
    );
    expect(updated).toHaveLength(150);
    expect(new Set(updated).size).toBe(150);
    expect(queue).toEqual([]);
  });

  it("processes mixed paused and active equal-score posts without skipping or looping (#512)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    const sharedScore = 1_000;
    const paused = Array.from({ length: 60 }, (_, i) => `t3_eqp${i}`);
    const active = Array.from({ length: 90 }, (_, i) => `t3_eqa${i}`);
    const queue = [...paused, ...active];
    const updaterData = await import("../data/updaterData");
    const pageSpy = vi
      .spyOn(updaterData, "getQueuedUpdatesPage")
      .mockImplementation(async (_redis, range) =>
        queue
          .filter(
            () =>
              sharedScore >= range.minScore && sharedScore <= range.maxScore,
          )
          .slice(range.offset, range.offset + range.count)
          .map((member) => ({ member, score: sharedScore })),
      );
    hoisted.queueUpdate.mockImplementation(
      async (_redis: unknown, postId: string) => {
        const index = queue.indexOf(postId);
        if (index >= 0) queue.splice(index, 1);
      },
    );
    hoisted.redis.get.mockImplementation(async (key: string) =>
      key === blacklistLastKnownKey
        ? "[]"
        : key === goalHealthThrottleKey
          ? JSON.stringify({ checkedAt: Date.now() })
          : /^subscriber_goal_update_recheck_v1:t3_eqp/.test(key)
            ? String(Date.now() + 60_000)
            : undefined,
    );
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      removedByCategory: undefined,
    }));

    try {
      await onPostsUpdaterJob();
    } finally {
      pageSpy.mockRestore();
    }

    const updated = hoisted.applyTextFallback.mock.calls.map(
      ([post]) => (post as { id: string }).id,
    );
    expect(updated).toHaveLength(90);
    expect(new Set(updated).size).toBe(90);
    expect(queue).toEqual(paused);
  });

  it("defers remaining equal-score posts when the run budget runs out (#512)", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const startedAt = Date.now();
    let now = startedAt;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.context.subredditName = "CorporateGifts";
    const sharedScore = 1_000;
    const queue = Array.from({ length: 150 }, (_, i) => `t3_eqb${i}`);
    const updaterData = await import("../data/updaterData");
    const pageSpy = vi
      .spyOn(updaterData, "getQueuedUpdatesPage")
      .mockImplementation(async (_redis, range) =>
        queue
          .filter(
            () =>
              sharedScore >= range.minScore && sharedScore <= range.maxScore,
          )
          .slice(range.offset, range.offset + range.count)
          .map((member) => ({ member, score: sharedScore })),
      );
    let processed = 0;
    hoisted.queueUpdate.mockImplementation(
      async (_redis: unknown, postId: string) => {
        const index = queue.indexOf(postId);
        if (index >= 0) queue.splice(index, 1);
        processed += 1;
        if (processed === 60) now = startedAt + 25_000;
      },
    );
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      removedByCategory: undefined,
    }));

    try {
      await onPostsUpdaterJob();
    } finally {
      pageSpy.mockRestore();
      clock.mockRestore();
    }

    expect(hoisted.applyTextFallback).toHaveBeenCalledTimes(60);
    expect(queue).toHaveLength(90);
    expect(infoSpy.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringMatching(
        /scheduler_post_updates_deferred.*"reason":"budget_exhausted".*"attempted":60/,
      ),
    );
  });

  it("starts no maintenance step without the batch reserve left (#398)", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    const startedAt = Date.now();
    let now = startedAt;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.context.subredditName = "CorporateGifts";
    // An earlier step leaves 1 ms before the deadline.
    hoisted.resolveAppAccountHealthGate.mockImplementationOnce(async () => {
      now = startedAt + 20_000 - 1;
      return { healthy: true };
    });
    try {
      await onPostsUpdaterJob();
    } finally {
      clock.mockRestore();
    }

    expect(hoisted.processPostKindMigrationBatch).not.toHaveBeenCalled();
    expect(infoSpy.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringMatching(
        /scheduler_maintenance_step_skipped.*"workflow":"post_kind_migration".*"reason":"budget_exhausted"/,
      ),
    );
  });

  it("gives the post-kind batch a per-record check against the run's deadline (#398)", async () => {
    const startedAt = Date.now();
    let now = startedAt;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.context.subredditName = "CorporateGifts";
    let canStartRecord: (() => boolean) | undefined;
    hoisted.processPostKindMigrationBatch.mockImplementationOnce(
      async (_reddit: unknown, _redis: unknown, _size: unknown, check) => {
        canStartRecord = check as () => boolean;
        return {};
      },
    );
    try {
      await onPostsUpdaterJob();
      expect(canStartRecord?.()).toBe(true);
      now = startedAt + 20_000;
      expect(canStartRecord?.()).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("reads no queue page after the run's deadline and logs the deferral (#398)", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    const startedAt = Date.now();
    let now = startedAt;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.getQueuedUpdates.mockResolvedValue(["t3_waiting"]);
    hoisted.resolveAppAccountHealthGate.mockImplementationOnce(async () => {
      now = startedAt + 20_000;
      return { healthy: true };
    });
    const updaterData = await import("../data/updaterData");
    const read = vi.spyOn(updaterData, "getQueuedUpdatesPage");
    try {
      await onPostsUpdaterJob();
    } finally {
      clock.mockRestore();
    }

    expect(read).not.toHaveBeenCalled();
    expect(infoSpy.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringMatching(
        /scheduler_post_updates_deferred.*"reason":"budget_exhausted".*"attempted":0/,
      ),
    );
  });

  it("reaches every queued post when read posts leave the queue mid-run (#398)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    hoisted.context.subredditName = "CorporateGifts";
    const queue = Array.from({ length: 120 }, (_, i) => `t3_p${i}`);
    // All paused. Before the third read, another run removes ten posts this
    // run already read, ahead of the unread ones.
    let reads = 0;
    hoisted.getQueuedUpdates.mockImplementation(async () => {
      reads += 1;
      if (reads === 3) queue.splice(0, 10);
      return [...queue];
    });
    hoisted.redis.get.mockImplementation(async (key: string) =>
      key === blacklistLastKnownKey
        ? "[]"
        : key === goalHealthThrottleKey
          ? JSON.stringify({ checkedAt: Date.now() })
          : key.startsWith("subscriber_goal_update_recheck_v1:")
            ? String(Date.now() + 60_000)
            : undefined,
    );

    await onPostsUpdaterJob();

    // Every post was reached: each one's recheck gate was read. The skips
    // are reported in one summary line (#361 item 12).
    const reached = new Set(
      hoisted.redis.get.mock.calls
        .map(([key]) => String(key))
        .filter((key) => key.startsWith("subscriber_goal_update_recheck_v1:")),
    );
    expect(reached.size).toBe(120);
    const summaries = vi
      .mocked(console.info)
      .mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes("recheck_not_due"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatch(/"skipped":120/);
  });

  it("starts no subreddit lookup once the first page read reaches the deadline (#398)", async () => {
    const infoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    const deadlineMs = Date.now() + 1_000;
    let now = deadlineMs - 1;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    hoisted.getQueuedUpdates.mockImplementation(async () => {
      now = deadlineMs;
      return ["t3_waiting"];
    });
    const { updateQueuedPosts } = await import("./postsUpdaterQueuedPosts");
    try {
      await updateQueuedPosts({} as never, null, deadlineMs);
    } finally {
      clock.mockRestore();
    }

    expect(hoisted.reddit.getCurrentSubreddit).not.toHaveBeenCalled();
    expect(infoSpy.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringMatching(
        /scheduler_post_updates_deferred.*"attempted":0.*"deferred":1/,
      ),
    );
  });

  describe("run summary outcomes (sweep 06A)", () => {
    const capture = () => {
      const lines: string[] = [];
      for (const level of ["info", "warn", "error", "log"] as const)
        vi.spyOn(console, level).mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
      return lines;
    };
    const events = (lines: string[], event: string) =>
      lines
        .filter((line) => line.includes(`"event":"${event}"`))
        .map(
          (line) =>
            JSON.parse(line.replace("[diagnostic] ", "")) as Record<
              string,
              unknown
            >,
        );
    const lastSummary = (lines: string[]) =>
      events(lines, "cron_run_summary").at(-1) ?? {};

    it("names the recovery or health status when a gate closes, and keeps maintenance running (R-W8-02, D12)", async () => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
        status: "missing",
      });
      const lines = capture();
      await onPostsUpdaterJob();
      expect(lastSummary(lines)).toMatchObject({
        a_recovery_gate: expect.stringMatching(
          /^skipped\(gate_closed:recovery_missing\)/,
        ),
        a_health_gate: expect.stringMatching(
          /^skipped\(recovery_gate_closed\)/,
        ),
        a_permission_gated_jobs: expect.stringMatching(
          /^skipped\(permission_work_paused\)/,
        ),
      });

      hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
        status: "healthy",
      });
      hoisted.resolveAppAccountHealthGate.mockResolvedValue({
        status: "unknown",
        healthy: false,
      });
      await onPostsUpdaterJob();
      expect(lastSummary(lines)).toMatchObject({
        a_recovery_gate: expect.stringMatching(
          /^acted\(open:recovery_healthy\)/,
        ),
        a_health_gate: expect.stringMatching(
          /^skipped\(gate_closed:health_unknown\)/,
        ),
        a_permission_gated_jobs: expect.stringMatching(
          /^skipped\(permission_work_paused\)/,
        ),
      });
      expect(hoisted.dispatchScheduledJobs).not.toHaveBeenCalled();
      expect(hoisted.processPostKindMigrationBatch).toHaveBeenCalledTimes(2);
    });

    it("opens the permission gate only on a verified healthy result (08B guard)", async () => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.resolveAppAccountRecoveryGate.mockResolvedValue({
        status: "healthy",
      });
      hoisted.resolveAppAccountHealthGate.mockResolvedValue({
        status: "healthy",
        healthy: true,
      });
      const lines = capture();
      await onPostsUpdaterJob();
      expect(lastSummary(lines)).toMatchObject({
        a_health_gate: expect.stringMatching(/^acted\(open:healthy\)/),
      });
      expect(hoisted.dispatchScheduledJobs).toHaveBeenCalledOnce();

      hoisted.resolveAppAccountHealthGate.mockResolvedValue({
        status: "unknown",
        healthy: false,
      });
      await onPostsUpdaterJob();
      expect(lastSummary(lines)).toMatchObject({
        a_health_gate: expect.stringMatching(
          /^skipped\(gate_closed:health_unknown\)/,
        ),
      });
      expect(hoisted.dispatchScheduledJobs).toHaveBeenCalledOnce();
    });

    it("leaves later work its budget between stalled startup refresh attempts", async () => {
      vi.useFakeTimers();
      try {
        wireFakeRedis();
        const lines = capture();
        hoisted.reddit.getWikiPage.mockImplementation(
          () => new Promise(() => {}),
        );
        hoisted.reddit.getSubredditStyles.mockImplementation(
          () => new Promise(() => {}),
        );
        for (let tick = 0; tick < 5; tick++) {
          const start = Date.now();
          const pending = onPostsUpdaterJob();
          await vi.advanceTimersByTimeAsync(6000);
          await pending;
          const summary = lastSummary(lines);
          const attempts = tick < 4 ? 1 : 2;
          expect(hoisted.reddit.getWikiPage).toHaveBeenCalledTimes(attempts);
          expect(hoisted.reddit.getSubredditStyles).toHaveBeenCalledTimes(
            attempts,
          );
          expect(hoisted.reddit.getCurrentSubreddit).toHaveBeenCalledTimes(
            tick + 1,
          );
          for (const name of ["blacklist_refresh", "icon_refresh"]) {
            expect(summary["a_" + name]).toContain(
              tick === 0 || tick === 4
                ? "failed(x" + attempts
                : "skipped(recent_failure)",
            );
          }
          vi.setSystemTime(start + 60000);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("counts repeated blacklist failures and refreshes after cooldown", async () => {
      const fake = wireFakeRedis();
      hoisted.reddit.getWikiPage
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockResolvedValue({ content: '[{"name":"ExampleSub"}]' });
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      onTestFinished(() => {
        clock.mockRestore();
      });
      const lines = capture();
      await onPostsUpdaterJob();
      now += 240000;
      await onPostsUpdaterJob();
      now += 240000;
      expect(lastSummary(lines).a_blacklist_refresh).toMatch(
        /^failed\(x2 first recorded/,
      );
      expect(hoisted.reddit.getSubredditStyles).toHaveBeenCalled();
      await onPostsUpdaterJob();
      now += 240000;
      expect(lastSummary(lines).a_blacklist_refresh).toMatch(
        /^acted\(updated\)/,
      );
      expect(await fake.get(blacklistLastKnownKey)).toBe('["examplesub"]');
      await onPostsUpdaterJob();
      now += 240000;
      expect(lastSummary(lines).idle).toContain("blacklist_refresh");
      expect(hoisted.reddit.getWikiPage).toHaveBeenCalledTimes(3);
    });

    it("reports icon refresh failures on each attempt and recovers", async () => {
      wireFakeRedis();
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.reddit.getSubredditStyles
        .mockRejectedValueOnce(new Error("styles unavailable"))
        .mockRejectedValueOnce(new Error("styles unavailable"));
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      onTestFinished(() => {
        clock.mockRestore();
      });
      const lines = capture();
      await onPostsUpdaterJob();
      now += 240000;
      await onPostsUpdaterJob();
      now += 240000;
      expect(
        events(lines, "cron_action_failed").filter(
          (event) => event.phase === "icon_refresh",
        ),
      ).toHaveLength(2);
      expect(lastSummary(lines).a_icon_refresh).toMatch(/^failed\(/);
      await onPostsUpdaterJob();
      now += 240000;
      expect(lastSummary(lines).a_icon_refresh).toMatch(/^acted\(updated\)/);
      expect(hoisted.reddit.getSubredditStyles).toHaveBeenCalledWith("t5_test");
    });

    it("reports each due worker's result and counts a retrying worker as a failure on every run (R-S9-08)", async () => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.dispatchScheduledJobs.mockResolvedValue(
        new Map([
          ["app_repair", "complete"],
          ["source_post_deletion", "retry"],
        ]),
      );
      const lines = capture();
      await onPostsUpdaterJob();
      await onPostsUpdaterJob();
      const failed = events(lines, "cron_action_failed").filter(
        (event) => event.phase === "permission_gated_jobs",
      );
      expect(failed).toHaveLength(2);
      expect(failed[0]?.reason).toBe("source_post_deletion:retry");
      // The per-worker list stays beside the failure count.
      expect(lastSummary(lines).a_permission_gated_jobs).toMatch(
        /^failed\(.*; app_repair:complete,source_post_deletion:retry\)/,
      );

      hoisted.dispatchScheduledJobs.mockResolvedValue(
        new Map([["app_repair", "complete"]]),
      );
      await onPostsUpdaterJob();
      expect(lastSummary(lines).a_permission_gated_jobs).toMatch(
        /^acted\(app_repair:complete\)/,
      );
      hoisted.dispatchScheduledJobs.mockResolvedValue(
        new Map([["app_repair", "not_due"]]),
      );
      await onPostsUpdaterJob();
      expect(lastSummary(lines).a_permission_gated_jobs).toBeUndefined();
      expect(lastSummary(lines).idle).toContain("permission_gated_jobs");
    });

    it("counts a caught deletion-intent failure while the scheduled worker continues", async () => {
      hoisted.context.subredditName = "CorporateGifts";
      const reason = "source_post_deletion:intent_unreadable:t5_sub:t3_post";
      hoisted.dispatchScheduledJobs.mockImplementation(
        async (_reddit, _redis, _settings, _deadline, _subreddit, fail) => {
          fail(reason);
          return new Map([["source_post_deletion", "complete"]]);
        },
      );
      const lines = capture();
      await onPostsUpdaterJob();

      expect(events(lines, "cron_action_failed")).toContainEqual(
        expect.objectContaining({ phase: "permission_gated_jobs", reason }),
      );
      expect(lastSummary(lines).a_permission_gated_jobs).toMatch(
        /^failed\(.*; source_post_deletion:complete\)/,
      );
    });

    it("reports the hub's ingestion outcome, counting a failed ingestion (R-W8-04)", async () => {
      hoisted.context.subredditName = "SubGoal";
      hoisted.processCrosspostDispatchQueue.mockResolvedValueOnce({
        ...emptyCrosspostSummary,
        status: "failed",
        errorMessage: "wiki unavailable",
      });
      const lines = capture();
      await onPostsUpdaterJob();
      expect(
        events(lines, "cron_action_failed").find(
          (event) => event.phase === "crosspost_dispatch",
        )?.reason,
      ).toBe("crosspost_dispatch:ingestion_failed");

      hoisted.processCrosspostDispatchQueue.mockResolvedValueOnce({
        ...emptyCrosspostSummary,
        crosspostsCreated: 1,
      });
      await onPostsUpdaterJob();
      expect(lastSummary(lines).a_crosspost_dispatch).toMatch(
        /^acted\(success,created=1\)/,
      );
      await onPostsUpdaterJob();
      expect(lastSummary(lines).a_crosspost_dispatch).toBeUndefined();
      expect(lastSummary(lines).idle).toContain("crosspost_dispatch");
    });

    it("counts an archived post on every run but logs it once (R-W5-18)", async () => {
      hoisted.context.subredditName = "CorporateGifts";
      hoisted.getQueuedUpdates.mockResolvedValue(["t3_archived"]);
      hoisted.reddit.getPostById.mockResolvedValue({
        id: "t3_archived",
        archived: true,
        locked: false,
      });
      hoisted.getPostOperationalState
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue({
          postId: "t3_archived",
          archived: true,
          locked: false,
        });
      const lines = capture();
      await onPostsUpdaterJob();
      await onPostsUpdaterJob();
      expect(events(lines, "subscriber_goal_post_archived")).toHaveLength(1);
      expect(lastSummary(lines).a_queued_post_updates).toMatch(
        /^acted\(attempted=1,archived=1\)/,
      );
      expect(hoisted.applyTextFallback).not.toHaveBeenCalled();
    });

    it("gives milestone recovery, community activity and maintenance a typed outcome (sweep 06A)", async () => {
      hoisted.context.subredditName = "CorporateGifts";
      const lines = capture();
      await onPostsUpdaterJob();
      const summary = lastSummary(lines);
      expect(summary.a_milestone_recovery).toMatch(
        /^skipped\(delivery_disabled\)/,
      );
      expect(summary.a_community_activity).toMatch(/^acted\(subscribers=10\)/);
      // One maintenance step isn't mocked here and fails; the per-step
      // detail still shows beside the failure.
      expect(summary.a_maintenance_migrations).toMatch(/(^acted\(|; )ran=\d/);

      hoisted.reddit.getCurrentSubreddit.mockRejectedValue(
        new Error("reddit unavailable"),
      );
      await onPostsUpdaterJob();
      expect(lastSummary(lines).a_community_activity).toMatch(
        /^failed\(.*; skipped:subreddit_unavailable\)/,
      );
      expect(lastSummary(lines).a_maintenance_migrations).toMatch(
        /after_subscribe_migration:subreddit_unavailable/,
      );
    });

    it("shows in the next summary whether the previous run finished (R-W8-01)", async () => {
      hoisted.context.subredditName = "CorporateGifts";
      const marks = new Map<string, string>();
      hoisted.redis.hGet.mockImplementation(
        async (key: string, field: string) =>
          key === "cron_run_marks_v1:posts_updater"
            ? marks.get(field)
            : undefined,
      );
      hoisted.redis.hSet.mockImplementation(
        async (key: string, fields: Record<string, string>) => {
          if (key === "cron_run_marks_v1:posts_updater")
            for (const [field, value] of Object.entries(fields))
              marks.set(field, value);
          return 1;
        },
      );
      // Mark writes are WATCH/MULTI transactions that queue until EXEC.
      const redis = hoisted.redis as typeof hoisted.redis & {
        watch?: unknown;
      };
      redis.watch = vi.fn(async () => {
        const queued: Array<() => void> = [];
        return {
          multi: vi.fn(),
          hSet: vi.fn(async (_key: string, fields: Record<string, string>) => {
            queued.push(() => {
              for (const [field, value] of Object.entries(fields))
                marks.set(field, value);
            });
          }),
          expire: vi.fn(async () => {
            queued.push(() => {});
          }),
          exec: vi.fn(async () => queued.map((write) => write())),
          discard: vi.fn(),
          unwatch: vi.fn(),
        };
      });
      onTestFinished(() => {
        delete redis.watch;
      });
      const lines = capture();
      await onPostsUpdaterJob();
      expect(lastSummary(lines).previousRun).toBe("none");
      await onPostsUpdaterJob();
      expect(lastSummary(lines).previousRun).toBe("finished");
      expect(marks.get("finishedStartedMs")).toBe(marks.get("startedMs"));
    });

    it("prints no start line; the summary shows the run", async () => {
      const lines = capture();
      await onPostsUpdaterJob();
      expect(lines.some((line) => line.startsWith("postsUpdaterJob ran"))).toBe(
        false,
      );
      const summary = lastSummary(lines);
      expect(summary.event).toBe("cron_run_summary");
      expect(summary.a_milestone_recovery).toMatch(
        /^skipped\(delivery_disabled\)/,
      );
    });

    it("drains due legacy erasure retries during maintenance_migrations (#514)", async () => {
      const {
        legacyErasureRetryBackoffMs,
        pendingLegacyErasureDueKey,
        pendingLegacyErasureStateKey,
        queuePendingLegacyErasure,
      } = await import("../data/subscriberLegacyErasureRetry");
      const { postRecentSubscriberSuffix, subscriberGoalsKey } =
        await import("../data/subGoalStorage");
      const { recentSubscriberPostsByUsernameKey } =
        await import("../data/recentSubscribers");

      const fake = new FakeRedisImpl();
      const pastQueuedAt = Date.now() - legacyErasureRetryBackoffMs[0] - 1_000;
      await fake.hSet(subscriberGoalsKey, {
        [`t3_legacy_sched${postRecentSubscriberSuffix}`]: "LegacyUser",
      });
      await fake.hSet(recentSubscriberPostsByUsernameKey, {
        legacyuser: JSON.stringify(["t3_legacy_sched"]),
      });
      await expect(
        queuePendingLegacyErasure(
          fake as never,
          "t2_legacy1",
          "erase_user_data",
          pastQueuedAt,
        ),
      ).resolves.toBe(true);

      hoisted.redis.get.mockImplementation((key: string) => fake.get(key));
      hoisted.redis.set.mockImplementation(
        (
          key: string,
          value: string,
          opts?: Parameters<FakeRedisImpl["set"]>[2],
        ) => fake.set(key, value, opts),
      );
      hoisted.redis.del.mockImplementation((...keys: string[]) =>
        fake.del(...keys),
      );
      hoisted.redis.hGet.mockImplementation((key: string, field: string) =>
        fake.hGet(key, field),
      );
      hoisted.redis.hSet.mockImplementation(
        (key: string, values: Record<string, string>) => fake.hSet(key, values),
      );
      hoisted.redis.hGetAll.mockImplementation((key: string) =>
        fake.hGetAll(key),
      );
      hoisted.redis.zRange.mockImplementation(
        (
          key: string,
          start: number,
          stop: number,
          opts?: Parameters<FakeRedisImpl["zRange"]>[3],
        ) => fake.zRange(key, start, stop, opts),
      );
      hoisted.redis.expire.mockImplementation((key: string, seconds: number) =>
        fake.expire(key, seconds),
      );
      const redisRecord = hoisted.redis as Record<string, unknown>;
      redisRecord.hDel = vi.fn((key: string, fields: string[]) =>
        fake.hDel(key, fields),
      );
      redisRecord.zAdd = vi.fn(
        (key: string, ...members: Parameters<FakeRedisImpl["zAdd"]>[1][]) =>
          fake.zAdd(key, ...members),
      );
      redisRecord.zRem = vi.fn((key: string, members: string[]) =>
        fake.zRem(key, members),
      );
      redisRecord.watch = vi.fn((...keys: string[]) => fake.watch(...keys));
      onTestFinished(() => {
        delete redisRecord.hDel;
        delete redisRecord.zAdd;
        delete redisRecord.zRem;
        delete redisRecord.watch;
      });
      hoisted.reddit.getUserById.mockResolvedValue({
        id: "t2_legacy1",
        username: "LegacyUser",
      });

      const lines = capture();
      await onPostsUpdaterJob();

      expect(
        lines.filter((line) => line.includes("legacy_erasure")),
      ).toContainEqual(
        expect.stringContaining("legacy_erasure_retry_completed"),
      );
      expect(
        await fake.hGet(
          subscriberGoalsKey,
          `t3_legacy_sched${postRecentSubscriberSuffix}`,
        ),
      ).toBe("");
      expect(
        await fake.hGet(pendingLegacyErasureStateKey, "t2_legacy1"),
      ).toBeUndefined();
      expect(
        await fake.zScore(pendingLegacyErasureDueKey, "t2_legacy1"),
      ).toBeUndefined();
      expect(
        lines.some((line) => line.includes('"legacy_erasure_retry_completed"')),
      ).toBe(true);
    });

    it("prunes expired finished source-deletion intents during maintenance_migrations (#515)", async () => {
      const { sourcePostDeletionIntentsKey } =
        await import("../data/sourcePostDeletion");
      const { sourcePostDeletionRetentionMs } =
        await import("../data/sourcePostDeletionPrune");

      const fake = new FakeRedisImpl();
      const nowMs = Date.now();
      const expiredAt = nowMs - sourcePostDeletionRetentionMs - 60_000;
      await fake.hSet(sourcePostDeletionIntentsKey, {
        expired_done: JSON.stringify({
          id: "expired_done",
          postId: "t3_old1",
          subredditId: "t5_sub",
          subredditName: "CorporateGifts",
          status: "dispatched",
          createdAtMs: expiredAt,
          updatedAtMs: expiredAt,
          dispatchedAtMs: expiredAt,
          nextAttemptMs: expiredAt,
          attemptCount: 1,
          deleteAttemptCount: 1,
          lastError: null,
        }),
        recent_done: JSON.stringify({
          id: "recent_done",
          postId: "t3_recent1",
          subredditId: "t5_sub",
          subredditName: "CorporateGifts",
          status: "dispatched",
          createdAtMs: nowMs - 1_000,
          updatedAtMs: nowMs - 1_000,
          dispatchedAtMs: nowMs - 1_000,
          nextAttemptMs: nowMs - 1_000,
          attemptCount: 1,
          deleteAttemptCount: 1,
          lastError: null,
        }),
      });

      hoisted.redis.get.mockImplementation((key: string) => fake.get(key));
      hoisted.redis.set.mockImplementation(
        (
          key: string,
          value: string,
          opts?: Parameters<FakeRedisImpl["set"]>[2],
        ) => fake.set(key, value, opts),
      );
      hoisted.redis.del.mockImplementation((...keys: string[]) =>
        fake.del(...keys),
      );
      hoisted.redis.hGet.mockImplementation((key: string, field: string) =>
        fake.hGet(key, field),
      );
      hoisted.redis.hSet.mockImplementation(
        (key: string, values: Record<string, string>) => fake.hSet(key, values),
      );
      hoisted.redis.hGetAll.mockImplementation((key: string) =>
        fake.hGetAll(key),
      );
      hoisted.redis.zRange.mockImplementation(
        (
          key: string,
          start: number,
          stop: number,
          opts?: Parameters<FakeRedisImpl["zRange"]>[3],
        ) => fake.zRange(key, start, stop, opts),
      );
      hoisted.redis.expire.mockImplementation((key: string, seconds: number) =>
        fake.expire(key, seconds),
      );
      const redisRecord = hoisted.redis as Record<string, unknown>;
      redisRecord.hDel = vi.fn((key: string, fields: string[]) =>
        fake.hDel(key, fields),
      );
      redisRecord.hScan = vi.fn(
        (key: string, cursor: number, pattern?: string, count?: number) =>
          fake.hScan(key, cursor, pattern, count),
      );
      redisRecord.zScore = vi.fn((key: string, member: string) =>
        fake.zScore(key, member),
      );
      redisRecord.expireTime = vi.fn((key: string) => fake.expireTime(key));
      redisRecord.watch = vi.fn((...keys: string[]) => fake.watch(...keys));
      onTestFinished(() => {
        delete redisRecord.hDel;
        delete redisRecord.hScan;
        delete redisRecord.zScore;
        delete redisRecord.expireTime;
        delete redisRecord.watch;
      });

      const lines = capture();
      await onPostsUpdaterJob();

      expect(
        await fake.hGet(sourcePostDeletionIntentsKey, "expired_done"),
      ).toBeUndefined();
      expect(
        await fake.hGet(sourcePostDeletionIntentsKey, "recent_done"),
      ).toBeDefined();
      expect(
        lines.some((line) =>
          line.includes('"source_post_deletion_intents_pruned"'),
        ),
      ).toBe(true);
    });

    it("passes the scheduler deadline into source_deletion_prune so page 2 defers at the 25s run budget (#515)", async () => {
      const { sourcePostDeletionIntentsKey } =
        await import("../data/sourcePostDeletion");
      const {
        sourcePostDeletionPruneCursorKey,
        sourcePostDeletionRetentionMs,
      } = await import("../data/sourcePostDeletionPrune");

      const fake = new FakeRedisImpl();
      const baseNow = 1_800_000_000_000;
      const expiredAt = baseNow - sourcePostDeletionRetentionMs - 60_000;
      const raw1 = JSON.stringify({
        id: "p1",
        postId: "t3_p1",
        subredditId: "t5_sub",
        subredditName: "CorporateGifts",
        status: "dispatched",
        createdAtMs: expiredAt,
        updatedAtMs: expiredAt,
        dispatchedAtMs: expiredAt,
        nextAttemptMs: expiredAt,
        attemptCount: 1,
        deleteAttemptCount: 1,
        lastError: null,
      });
      const raw2 = JSON.stringify({
        id: "p2",
        postId: "t3_p2",
        subredditId: "t5_sub",
        subredditName: "CorporateGifts",
        status: "dispatched",
        createdAtMs: expiredAt,
        updatedAtMs: expiredAt,
        dispatchedAtMs: expiredAt,
        nextAttemptMs: expiredAt,
        attemptCount: 1,
        deleteAttemptCount: 1,
        lastError: null,
      });
      await fake.hSet(sourcePostDeletionIntentsKey, { p1: raw1, p2: raw2 });

      hoisted.redis.get.mockImplementation((key: string) => fake.get(key));
      hoisted.redis.set.mockImplementation(
        (
          key: string,
          value: string,
          opts?: Parameters<FakeRedisImpl["set"]>[2],
        ) => fake.set(key, value, opts),
      );
      hoisted.redis.del.mockImplementation((...keys: string[]) =>
        fake.del(...keys),
      );
      hoisted.redis.hGet.mockImplementation((key: string, field: string) =>
        fake.hGet(key, field),
      );
      hoisted.redis.hSet.mockImplementation(
        (key: string, values: Record<string, string>) => fake.hSet(key, values),
      );
      hoisted.redis.hGetAll.mockImplementation((key: string) =>
        fake.hGetAll(key),
      );
      hoisted.redis.zRange.mockImplementation(
        (
          key: string,
          start: number,
          stop: number,
          opts?: Parameters<FakeRedisImpl["zRange"]>[3],
        ) => fake.zRange(key, start, stop, opts),
      );
      hoisted.redis.expire.mockImplementation((key: string, seconds: number) =>
        fake.expire(key, seconds),
      );
      let currentNow = baseNow;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
      const redisRecord = hoisted.redis as Record<string, unknown>;
      redisRecord.hDel = vi.fn((key: string, fields: string[]) =>
        fake.hDel(key, fields),
      );
      redisRecord.hScan = vi.fn(async (key: string, cursor: number) => {
        if (key === sourcePostDeletionIntentsKey && cursor === 0) {
          // Advance clock past the scheduler's 20s deadline (baseNow + 20_000),
          // while staying BEFORE prune's own 10s default (+7s elapsed from baseNow + 14_000).
          currentNow = baseNow + 21_000;
          return { cursor: 10, fieldValues: [{ field: "p1", value: raw1 }] };
        }
        return { cursor: 0, fieldValues: [{ field: "p2", value: raw2 }] };
      });
      redisRecord.zScore = vi.fn((key: string, member: string) =>
        fake.zScore(key, member),
      );
      redisRecord.expireTime = vi.fn((key: string) => fake.expireTime(key));
      redisRecord.watch = vi.fn((...keys: string[]) => fake.watch(...keys));
      // Jump to baseNow + 14_000 once legacy_erasure_retry peeks so
      // source_deletion_prune starts at baseNow + 14_000 (within 15s reserve)
      // and then hits baseNow + 21_000 (+7s < 10s default, > 20s scheduler).
      const origZRange = hoisted.redis.zRange.getMockImplementation()!;
      hoisted.redis.zRange.mockImplementation(
        (
          key: string,
          start: number,
          stop: number,
          opts?: Parameters<FakeRedisImpl["zRange"]>[3],
        ) => {
          if (key === "subscriber_legacy_erasure_retry_due_v1") {
            currentNow = baseNow + 14_000;
          }
          return origZRange(key, start, stop, opts);
        },
      );
      onTestFinished(() => {
        nowSpy.mockRestore();
        delete redisRecord.hDel;
        delete redisRecord.hScan;
        delete redisRecord.zScore;
        delete redisRecord.expireTime;
        delete redisRecord.watch;
      });

      capture();
      await onPostsUpdaterJob();

      // Page 1 was pruned, page 2 was deferred by the scheduler's 25s deadline.
      expect(
        await fake.hGet(sourcePostDeletionIntentsKey, "p1"),
      ).toBeUndefined();
      expect(await fake.hGet(sourcePostDeletionIntentsKey, "p2")).toBeDefined();
      expect(await fake.get(sourcePostDeletionPruneCursorKey)).toBe("10");
    });
  });
});
