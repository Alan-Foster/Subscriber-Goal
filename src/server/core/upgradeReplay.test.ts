/**
 * Phase 5 upgrade and replay tests.
 *
 * Each test seeds Redis with records in the shapes older versions left
 * behind (missing post-kind/height fields, the v1 highlight baseline,
 * pre-marker and pre-flair creation records, an overdue successor with no
 * queue entry), then runs the real upgrade handler and recovery workers twice
 * and checks that goals survive, overdue work resumes, and nothing is posted
 * twice.
 *
 * Tests marked `it.fails` reproduce a known bug; the comment above each names
 * its GitHub issue. Remove the marker once the bug is fixed.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  activeFaultWorld,
  createFaultWorld,
  Gate,
  type FakePost,
  type FaultWorld,
} from "../testing/faultHarness";

vi.mock("@devvit/web/server", async () =>
  (await import("../testing/faultHarness")).devvitServerMock(),
);
vi.mock("@devvit/notifications", () => ({ notifications: {} }));

const stubs = vi.hoisted(() => ({
  health: vi.fn(),
  notifyExhausted: vi.fn(async () => {}),
}));

vi.mock("./appAccountHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./appAccountHealth")>()),
  checkAppAccountHealth: stubs.health,
  rememberAppInstaller: vi.fn(async () => {}),
}));
vi.mock("./appAccountRecovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./appAccountRecovery")>()),
  recordLifecycleAndScheduleRecovery: vi.fn(async () => {}),
}));
vi.mock("./subscriberGoalPostFlair", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subscriberGoalPostFlair")>()),
  ensureSubscriberGoalPostFlair: vi.fn(async () => ({ id: "flair_goal" })),
  backfillSubscriberGoalPostFlair: vi.fn(async () => ({
    applied: 0,
    failed: [],
  })),
}));
vi.mock("./milestoneNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./milestoneNotifications")>()),
  maybeScheduleMilestoneNotification: vi.fn(async () => {}),
}));
vi.mock("../utils/highlightFailureNotifications", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../utils/highlightFailureNotifications")
  >()),
  notifyHighlightFailure: vi.fn(async () => {}),
  notifyHighlightFailureIncident: vi.fn(async () => {}),
  clearHighlightFailureIncident: vi.fn(async () => {}),
}));
vi.mock("./automaticGoalRetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./automaticGoalRetry")>()),
  notifyAutomaticGoalExhausted: stubs.notifyExhausted,
}));
vi.mock("../utils/subredditBlacklist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/subredditBlacklist")>()),
  isSubredditBlacklisted: vi.fn(async () => false),
  getSubredditBlacklistStatus: vi.fn(async () => "allowed"),
}));
vi.mock("../utils/actorAuthorization", () => ({
  getCurrentActorAuthority: vi.fn(async () => ({ status: "authorized" })),
}));

import { context } from "@devvit/web/server";
import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";
import { isSubredditId } from "../types";
import { onAppChanged } from "../triggers/appChanged";
import { onPostsUpdaterJob } from "../triggers/scheduler";
import { updateQueuedPosts } from "../triggers/postsUpdaterQueuedPosts";
import { queueUpdate, updatesKey } from "../data/updaterData";
import { isSubscriberGoalPostRetired } from "./postRetirement";
import {
  createSourcePostDeletionJob,
  queueConfirmedSourceDeletionCleanup,
} from "./sourcePostDeletion";
import { dispatchDueJobs } from "../jobs/runner";
import { dispatchScheduledJobs } from "../jobs/scheduled";
import {
  getSourcePostDeletionIntent,
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentId,
  sourcePostDeletionIntentsKey,
} from "../data/sourcePostDeletion";
import { recentSubscriberOrderPostsByUserIdKey } from "../data/recentSubscriberOrderIndex";
import { serializeRecentSubscriberOrder } from "../data/recentSubscriberOrder";
import { postRecentSubscriberOrderSuffix } from "../data/subGoalStorage";
import { runAutoGoalSuccessorQueue } from "../jobs/automaticGoalRetry";
import { dueJobsKey } from "../jobs/queue";
import {
  missingLifecycleRepairDelayMs,
  processDueAppRepair,
} from "./appRepair";
import { appRepairStateKey, isLaterAppVersion } from "../data/highlightRepair";
import { processDueAutoCreateNextGoals } from "./autoCreateNextGoal";
import { createSubscriberGoal } from "./createSubscriberGoal";
import {
  autoCreateNextGoalDelayMs,
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalSuccessorsKey,
  postAfterSubscribeActionSuffix,
  postAfterSubscribeButtonTextSuffix,
  postAfterSubscribeColorThemeSuffix,
  postAfterSubscribePresetSuffix,
  postAfterSubscribeUrlSuffix,
  postCompletedTimeSuffix,
  postHeightSuffix,
  postKindSuffix,
  registerNewSubGoalPost,
  scheduleAutoCreateNextGoal,
  subscriberGoalsKey,
} from "../data/subGoalData";
import {
  postKindMigrationQueueKey,
  postKindMigrationStateKey,
  processPostKindMigrationBatch,
  initializePostKindMigration,
} from "../data/postKindMigration";
import { getRegisteredSubscriberGoalPosts } from "../data/subscriberGoalPostRegistry";
import {
  getCanonicalGoalPointer,
  highlightManagementStateKey,
} from "../data/highlightManagement";
import { subscriberGoalPostKind } from "../../shared/postKind";
import { dispatchOnboardingJob } from "../jobs/onboarding";
import { reconcileOnboardingForLifecycle } from "./onboardingLifecycle";
import * as onboardingCreation from "./onboardingGoalCreation";
import {
  processDueOnboardingSubscriberGoal,
  saveOnboardingState,
} from "./onboardingSubscriberGoal";
import {
  migrateOnboardingWarning,
  onboardingReminderStateKey,
  onboardingSubscriberGoalLockKey,
  onboardingSubscriberGoalLockTtlMs,
  onboardingSubscriberGoalStateKey,
  onboardingSubscriberGoalVersion,
  readOnboardingWarningFields,
} from "./onboardingState";
import { withRedisLock } from "../utils/redisOwnedLock";

const legacyHighlightManagementStateKey =
  "subscriber_goal_highlight_management_v1_state";

const appSettings = {
  promoSubreddit: "SubscriberGoal",
  crosspostAuthoritySubreddit: "SubscriberGoal",
} as never;

const healthy = {
  status: "healthy",
  healthy: true,
  appUsername: "subscriber-goal",
  permissions: ["all"],
  notification: "not_needed",
};

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const minute = 60_000;
const day = 24 * 60 * minute;

let world: FaultWorld;

function goalPosts(): FakePost[] {
  return [...world.redditImpl.posts.values()].filter(
    (post) => post.postData.postKind === subscriberGoalPostKind,
  );
}

/**
 * A classic goal as an older version stored it: no post-kind or height
 * fields, no after-subscribe action, and no postKind in post data.
 */
async function seedLegacyGoal(
  options: {
    completedAt?: number;
    createdAt?: number;
    archived?: boolean;
  } = {},
): Promise<FakePost> {
  const post = world.redditImpl.addPost({
    title: "legacy goal",
    createdAt: new Date(options.createdAt ?? T0 - 30 * day),
    postData: {},
    ...(options.archived ? { archived: true } : {}),
  });
  await registerNewSubGoalPost(
    world.reddit as never,
    world.redis as never,
    appSettings,
    post as never,
    7_500,
    false,
    "testsub",
  );
  await world.redisImpl.hDel(subscriberGoalsKey, [
    `${post.id}${postKindSuffix}`,
    `${post.id}${postHeightSuffix}`,
    `${post.id}${postAfterSubscribeActionSuffix}`,
    `${post.id}${postAfterSubscribeButtonTextSuffix}`,
    `${post.id}${postAfterSubscribeUrlSuffix}`,
    `${post.id}${postAfterSubscribeColorThemeSuffix}`,
    `${post.id}${postAfterSubscribePresetSuffix}`,
  ]);
  if (options.completedAt !== undefined) {
    await world.redisImpl.hSet(subscriberGoalsKey, {
      [`${post.id}${postCompletedTimeSuffix}`]: String(options.completedAt),
    });
  }
  return post;
}

async function upgrade(atMs: number) {
  vi.setSystemTime(atMs);
  await onAppChanged({ lifecycleSource: "upgrade" });
}

async function schedulerWork(atMs: number) {
  vi.setSystemTime(atMs);
  await processPostKindMigrationBatch(
    world.reddit as never,
    world.redis as never,
  );
  await processDueAppRepair({
    reddit: world.reddit as never,
    redis: world.redis as never,
    nowMs: atMs,
  });
  await runAutoGoalSuccessorQueue({
    reddit: world.reddit as never,
    redis: world.redis as never,
    appSettings,
    nowMs: atMs,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  world = createFaultWorld();
  activeFaultWorld.current = world;
  stubs.health.mockReset();
  stubs.health.mockResolvedValue(healthy);
  stubs.notifyExhausted.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  delete activeFaultWorld.current;
});

describe("legacy backfills through the posts updater", () => {
  it("indexes a legacy order by subscriber ID (#382)", async () => {
    vi.setSystemTime(T0);
    await world.redisImpl.hSet(subscriberGoalsKey, {
      ["t3_legacy" + postRecentSubscriberOrderSuffix]:
        serializeRecentSubscriberOrder({
          timestamp: T0 - minute,
          operationId: "old-order",
          erasureGeneration: "",
          userId: "t2_legacy",
        }),
    });

    await onPostsUpdaterJob();
    expect(
      await world.redisImpl.hGet(
        recentSubscriberOrderPostsByUserIdKey,
        "t2_legacy",
      ),
    ).toBe(JSON.stringify(["t3_legacy"]));
    vi.setSystemTime(T0 + minute);
    await onPostsUpdaterJob();
    expect(
      await world.redisImpl.hGet(
        recentSubscriberOrderPostsByUserIdKey,
        "t2_legacy",
      ),
    ).toBe(JSON.stringify(["t3_legacy"]));
  });

  it("registers a goal that predates the post registry (#357)", async () => {
    vi.setSystemTime(T0);
    const postId = "t3_legacy";
    const watch = world.redisImpl.watch.bind(world.redisImpl);
    const spy = vi
      .spyOn(world.redisImpl, "watch")
      .mockImplementation(async (...keys) => {
        const transaction = await watch(...keys);
        // The fault world's basic transaction double omits additive WATCH.
        return { ...transaction, watch: async () => {} };
      });
    onTestFinished(() => spy.mockRestore());
    await world.redisImpl.hSet(subscriberGoalsKey, { t3_legacy_goal: "1000" });

    await onPostsUpdaterJob();
    await expect(
      getRegisteredSubscriberGoalPosts(world.redis as never),
    ).resolves.toContain(postId);
    vi.setSystemTime(T0 + minute);
    await onPostsUpdaterJob();
    await expect(
      getRegisteredSubscriberGoalPosts(world.redis as never),
    ).resolves.toEqual([postId]);
  });
});

describe("confirmed source deletion with an unreadable intent (09A)", () => {
  it.each([false, true])(
    "retires a confirmed deleted goal and replays cleanup safely (wiki response lost=%s)",
    async (responseLost) => {
      vi.setSystemTime(T0);
      const post = await seedLegacyGoal();
      const deleteSource = vi.fn();
      Object.assign(post, {
        removedByCategory: "deleted",
        delete: deleteSource,
      });
      const redis = world.redis as never;
      const reddit = world.reddit as never;
      const subreddit = await world.reddit.getCurrentSubreddit();
      if (!isSubredditId(subreddit.id))
        throw new Error("Invalid test subreddit ID.");
      const intentId = sourcePostDeletionIntentId(subreddit.id, post.id);
      await queueUpdate(redis, post.id, new Date(T0 - minute));
      await world.redisImpl.hSet(sourcePostDeletionIntentsKey, {
        [intentId]: JSON.stringify({
          status: "verify_source",
          deleteAttemptCount: 1,
        }),
      });
      await world.redisImpl.zAdd(sourcePostDeletionDueKey, {
        member: intentId,
        score: T0,
      });
      if (responseLost) {
        world.plan.add({
          target: "reddit",
          method: "updateWikiPage",
          match: ([options]) =>
            (options as { content?: string }).content === post.id,
          mode: "commit-then-throw",
        });
      }

      await updateQueuedPosts(appSettings, null, T0 + 25_000);

      expect(deleteSource).not.toHaveBeenCalled();
      await expect(isSubscriberGoalPostRetired(redis, post.id)).resolves.toBe(
        true,
      );
      await expect(
        world.redisImpl.zScore(updatesKey, post.id),
      ).resolves.toBeUndefined();
      await expect(
        getSourcePostDeletionIntent(redis, intentId),
      ).resolves.toMatchObject({
        status: responseLost ? "dispatch_pending" : "dispatched",
        confirmedBy: "reddit_deleted",
      });
      if (responseLost) {
        await expect(
          world.redisImpl.zScore(sourcePostDeletionDueKey, intentId),
        ).resolves.toBe(T0);
      }

      vi.setSystemTime(T0 + minute);
      await dispatchDueJobs(redis, [
        createSourcePostDeletionJob(reddit, redis, appSettings),
      ]);
      await expect(
        getSourcePostDeletionIntent(redis, intentId),
      ).resolves.toMatchObject({
        status: "dispatched",
        confirmedBy: "reddit_deleted",
      });
      await expect(
        world.redisImpl.zScore(sourcePostDeletionDueKey, intentId),
      ).resolves.toBeUndefined();

      await queueConfirmedSourceDeletionCleanup(reddit, redis, appSettings, {
        postId: post.id,
        subredditId: subreddit.id,
        subredditName: subreddit.name,
      });
      expect(
        world.redditImpl.wikiUpdates.filter(
          ({ content }) => content === post.id,
        ),
      ).toHaveLength(responseLost ? 2 : 1);
      expect(deleteSource).not.toHaveBeenCalled();
    },
  );
});

describe("upgrading a community with an active legacy goal", () => {
  it("keeps the goal, migrates its metadata, and posts nothing, when run twice", async () => {
    vi.setSystemTime(T0);
    const legacy = await seedLegacyGoal();
    world.redditImpl.highlights = [{ postId: legacy.id }];
    await world.redisImpl.hSet(legacyHighlightManagementStateKey, {
      version: "highlight_management_v1",
      canonicalPostId: legacy.id,
      highlighted: "true",
      position: "0",
      highlightLabel: "",
      highlightedUntil: "",
      moderatorOverride: "none",
      reconciledAt: String(T0 - day),
    });

    await upgrade(T0);
    await upgrade(T0 + minute);
    for (let run = 0; run < 3; run += 1) {
      await schedulerWork(T0 + (run + 2) * 10 * minute);
    }

    expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(0);
    expect(
      await getRegisteredSubscriberGoalPosts(world.redis as never),
    ).toEqual([legacy.id]);
    expect(world.redditImpl.highlights.map((h) => h.postId)).toEqual([
      legacy.id,
    ]);
    expect(
      await world.redisImpl.hMGet(subscriberGoalsKey, [
        `${legacy.id}${postKindSuffix}`,
        `${legacy.id}${postHeightSuffix}`,
      ]),
    ).toEqual([subscriberGoalPostKind, "regular"]);
    expect(world.redditImpl.posts.get(legacy.id)!.postData.postKind).toBe(
      subscriberGoalPostKind,
    );
    expect(
      await world.redisImpl.hGet(postKindMigrationStateKey, "status"),
    ).toBe("complete");
    // The upgrade's highlight pass sees the legacy post as ambiguous before
    // post-kind migration, so it preserves the highlight without a pointer.
    expect(await getCanonicalGoalPointer(world.redis as never)).toBeUndefined();
    expect(await world.redisImpl.hGetAll(highlightManagementStateKey)).toEqual(
      {},
    );
    expect(
      await world.redisImpl.hGet(legacyHighlightManagementStateKey, "version"),
    ).toBe("highlight_management_v1");
    expect(world.plan.calls("reddit", "highlight")).toHaveLength(0);
  });
});

describe("upgrading a community with an overdue completed goal", () => {
  it("keeps a legacy queued successor at the original 24-hour deadline and creates it once", async () => {
    vi.setSystemTime(T0);
    const source = await seedLegacyGoal({ completedAt: T0 });
    const dueAt = T0 + autoCreateNextGoalDelayMs;
    await world.redisImpl.zAdd(autoCreateNextGoalQueueKey, {
      member: source.id,
      score: dueAt,
    });

    await upgrade(T0 + minute);
    await schedulerWork(dueAt - 1);
    expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(0);
    expect(
      await world.redisImpl.zScore(autoCreateNextGoalQueueKey, source.id),
    ).toBe(dueAt);
    expect(
      await world.redisImpl.zScore(dueJobsKey, "automatic_goal_retry"),
    ).toBe(dueAt);

    await schedulerWork(dueAt);
    expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(1);
    const [successor] = goalPosts().filter((post) => post.id !== source.id);
    expect(
      await world.redisImpl.hGet(autoCreateNextGoalSuccessorsKey, source.id),
    ).toBe(successor?.id);
    await upgrade(dueAt + minute);
    await schedulerWork(dueAt + 2 * minute);
    expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(1);
    expect(
      await world.redisImpl.zScore(autoCreateNextGoalQueueKey, source.id),
    ).toBeUndefined();
    expect(
      await world.redisImpl.zScore(dueJobsKey, "automatic_goal_retry"),
    ).toBeUndefined();
  });

  it("creates exactly one successor however often upgrade and recovery run", async () => {
    vi.setSystemTime(T0);
    // Completed three days ago by a version that had no successor queue.
    const legacy = await seedLegacyGoal({ completedAt: T0 - 3 * day });
    expect(
      await world.redisImpl.zScore(autoCreateNextGoalQueueKey, legacy.id),
    ).toBeUndefined();

    await upgrade(T0);
    await upgrade(T0 + minute);
    for (let run = 0; run < 3; run += 1) {
      await schedulerWork(T0 + (run + 2) * 10 * minute);
    }
    await upgrade(T0 + 2 * 60 * minute);

    expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(1);
    const successors = goalPosts().filter((post) => post.id !== legacy.id);
    expect(successors).toHaveLength(1);
    expect(
      await world.redisImpl.hGet(autoCreateNextGoalSuccessorsKey, legacy.id),
    ).toBe(successors[0]!.id);
    expect(
      await world.redisImpl.zScore(autoCreateNextGoalQueueKey, legacy.id),
    ).toBeUndefined();
  });
});

describe("replaying creation records written by older versions", () => {
  async function seedQueuedSource(): Promise<FakePost> {
    vi.setSystemTime(T0);
    const source = await seedLegacyGoal({ completedAt: T0 });
    await scheduleAutoCreateNextGoal(world.redis as never, source.id, T0);
    return source;
  }

  it("keeps a pre-marker ambiguous submission blocked and never resubmits", async () => {
    const source = await seedQueuedSource();
    // An older version recorded `submitting` with no submission marker.
    await world.redisImpl.hSet(
      `subscriber_goal_creation_v1:auto-next:${source.id}`,
      {
        status: "submitting",
        startedAt: String(T0 + autoCreateNextGoalDelayMs - 5 * minute),
        updatedAt: String(T0 + autoCreateNextGoalDelayMs - 5 * minute),
        subredditName: "testsub",
        subredditId: "t5_test",
      },
    );
    world.redditImpl.addPost({
      title: "the post the old version submitted",
      postData: { postKind: subscriberGoalPostKind },
    });

    for (let run = 0; run < 2; run += 1) {
      await processDueAutoCreateNextGoals({
        reddit: world.reddit as never,
        redis: world.redis as never,
        appSettings,
        nowMs: T0 + autoCreateNextGoalDelayMs + run * minute,
      });
    }

    expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(0);
    expect(goalPosts()).toHaveLength(1);
  });

  // #115 (B4) (legacy variant): a `complete` record written before flair
  // results were stored fails `recoverCompletedCreation` (line 222), so a
  // replay re-runs approve and highlighting on a finished goal.
  it("#115: replaying a pre-flair complete record does not repeat side effects", async () => {
    const source = await seedQueuedSource();
    const successor = world.redditImpl.addPost({
      title: "successor from older version",
      postData: { postKind: subscriberGoalPostKind },
    });
    await registerNewSubGoalPost(
      world.reddit as never,
      world.redis as never,
      appSettings,
      successor as never,
      10_000,
      false,
      "testsub",
    );
    // Older record: `stickyResult` with legacy status, and no flairResult.
    await world.redisImpl.hSet(
      `subscriber_goal_creation_v1:auto-next:${source.id}`,
      {
        status: "complete",
        postId: successor.id,
        crosspostDispatchResult: JSON.stringify({ status: "skipped" }),
        stickyResult: JSON.stringify({
          status: "pinned",
          verifiedStickied: true,
        }),
        completedAt: String(T0),
        updatedAt: String(T0),
      },
    );

    await createSubscriberGoal({
      reddit: world.reddit as never,
      redis: world.redis as never,
      appSettings,
      options: {
        title: "replay",
        goal: 10_000,
        subredditDisplayName: "testsub",
        crosspost: false,
        colorTheme: "red",
        postHeight: "regular",
        autoCreateNextGoal: true,
        language: "en",
        operationId: `auto-next:${source.id}`,
        automaticPermissionCheck: true,
      },
    });

    expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(0);
    expect(world.redditImpl.approvals).toEqual([]);
  });

  it("recovers a complete record that stored a legacy sticky result", async () => {
    const source = await seedQueuedSource();
    const successor = world.redditImpl.addPost({
      title: "successor",
      postData: { postKind: subscriberGoalPostKind },
    });
    await world.redisImpl.hSet(
      `subscriber_goal_creation_v1:auto-next:${source.id}`,
      {
        status: "complete",
        postId: successor.id,
        crosspostDispatchResult: JSON.stringify({ status: "skipped" }),
        stickyResult: JSON.stringify({
          status: "pinned",
          verifiedStickied: true,
        }),
        flairResult: JSON.stringify({ status: "applied", flairId: "f" }),
        completedAt: String(T0),
        updatedAt: String(T0),
      },
    );

    const replay = await createSubscriberGoal({
      reddit: world.reddit as never,
      redis: world.redis as never,
      appSettings,
      options: {
        title: "replay",
        goal: 10_000,
        subredditDisplayName: "testsub",
        crosspost: false,
        colorTheme: "red",
        postHeight: "regular",
        autoCreateNextGoal: true,
        language: "en",
        operationId: `auto-next:${source.id}`,
        automaticPermissionCheck: true,
      },
    });

    expect(replay.post.id).toBe(successor.id);
    expect(replay.highlightResult).toMatchObject({
      status: "highlighted",
      verifiedHighlighted: true,
      issues: [],
    });
    expect(world.redditImpl.approvals).toEqual([]);
  });
});

describe("migration queues", () => {
  // #113 (B12): a record that fails permanently is never removed from the
  // post-kind migration queue, and each batch reads the queue from the front,
  // so a full batch of permanent failures blocks every record behind it.
  it("#113: ten archived legacy posts do not block migration of the rest", async () => {
    vi.setSystemTime(T0);
    const archived: FakePost[] = [];
    for (let index = 0; index < 10; index += 1) {
      archived.push(
        await seedLegacyGoal({
          createdAt: T0 - 300 * day + index,
          archived: true,
        }),
      );
    }
    const healthyGoal = await seedLegacyGoal();
    await initializePostKindMigration(world.redis as never, [
      ...archived.map((post) => post.id),
      healthyGoal.id,
    ]);

    for (let run = 0; run < 20; run += 1) {
      vi.setSystemTime(T0 + run * minute);
      await processPostKindMigrationBatch(
        world.reddit as never,
        world.redis as never,
      );
    }

    expect(
      await world.redisImpl.hGet(
        subscriberGoalsKey,
        `${healthyGoal.id}${postKindSuffix}`,
      ),
    ).toBe(subscriberGoalPostKind);
    expect(
      await world.redisImpl.zScore(postKindMigrationQueueKey, healthyGoal.id),
    ).toBeUndefined();
  });
});

describe("#134 unified onboarding", () => {
  function runOnboarding(
    at: number,
    permissionWorkAllowed = true,
    deadlineMs?: number,
  ): Promise<unknown> {
    vi.setSystemTime(at);
    return dispatchOnboardingJob({
      reddit: world.reddit as never,
      redis: world.redis as never,
      appSettings,
      permissionWorkAllowed,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    });
  }

  const pairs = ["pending", "processing", "dispatching", "complete"].flatMap(
    (warning) =>
      ["awaiting_warning", "pending", "processing", "complete"].map((goal) => ({
        warning,
        goal,
      })),
  );
  it.each(pairs)(
    "replays migration for a $warning warning and $goal goal",
    async ({ warning, goal }) => {
      vi.setSystemTime(T0);
      const oldWarning = {
        version: "onboarding_reminder_v3",
        status: warning,
        armedAt: String(T0 - minute),
        nextRunAt: String(T0 + minute),
        lifecycleSource: "upgrade",
        reminderStaggerMinutes: "2",
        ...(warning === "complete"
          ? { result: "sent", sentAt: String(T0 - minute) }
          : {}),
      };
      const oldGoal = {
        version: "onboarding_subscriber_goal_v4",
        status: goal,
        armedAt: String(T0 - minute),
        nextRunAt: String(T0 + 3 * minute),
        lifecycleSource: "upgrade",
        creationStaggerMinutes: "3",
        operationId: "legacy-onboarding-operation",
      };
      await world.redisImpl.hSet(onboardingReminderStateKey, oldWarning);
      await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, oldGoal);
      const migrate = (): Promise<unknown> =>
        withRedisLock(
          world.redis as never,
          onboardingSubscriberGoalLockKey,
          onboardingSubscriberGoalLockTtlMs,
          () => migrateOnboardingWarning(world.redis as never, Date.now()),
        );
      await migrate();
      const migrated = await world.redisImpl.hGetAll(
        onboardingSubscriberGoalStateKey,
      );
      const savedWarning = await readOnboardingWarningFields(
        world.redis as never,
      );
      expect(savedWarning).toMatchObject({
        nextRunAt: oldWarning.nextRunAt,
        status: warning === "dispatching" ? "complete" : warning,
      });
      if (warning === "dispatching")
        expect(savedWarning.result).toBe("delivery_unknown");
      expect(migrated).toMatchObject({
        nextRunAt: oldGoal.nextRunAt,
        operationId: oldGoal.operationId,
        status:
          warning === "dispatching" && goal === "awaiting_warning"
            ? "complete"
            : goal,
      });
      vi.setSystemTime(T0 + day);
      await migrate();
      expect(
        await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
      ).toEqual(migrated);
      expect(await world.redisImpl.hGetAll(onboardingReminderStateKey)).toEqual(
        oldWarning,
      );
    },
  );

  it("sends one warning and creates one goal even when an upgrade races the warning", async () => {
    vi.setSystemTime(T0);
    await onAppChanged({ lifecycleSource: "install" });
    const warning = await readOnboardingWarningFields(world.redis as never);
    const warningAt = Number(warning.nextRunAt);
    await runOnboarding(warningAt - 1);
    expect(await world.redisImpl.zScore(dueJobsKey, "onboarding")).toBe(
      warningAt,
    );
    await runOnboarding(warningAt, true, warningAt);
    expect(world.redditImpl.modmailNotifications).toHaveLength(0);
    const gate = new Gate();
    world.plan.add({
      target: "reddit",
      method: "createModNotification",
      mode: "pause",
      gate,
    });
    const tick = runOnboarding(warningAt, false);
    await Promise.race([
      gate.reached,
      tick.then(() => {
        throw new Error("Onboarding finished without dispatching its warning");
      }),
    ]);
    try {
      await onAppChanged({ lifecycleSource: "upgrade" });
      await runOnboarding(warningAt);
      expect(world.plan.calls("reddit", "createModNotification")).toHaveLength(
        1,
      );
      expect(goalPosts()).toHaveLength(0);
    } finally {
      gate.release();
      await tick;
    }
    const goal = await world.redisImpl.hGetAll(
      onboardingSubscriberGoalStateKey,
    );
    expect(goal).toMatchObject({
      status: "pending",
      reminderSentAt: String(warningAt),
    });
    expect(world.redditImpl.modmailNotifications).toHaveLength(1);
    const creationAt = Number(goal.nextRunAt);
    await runOnboarding(creationAt - 1);
    await runOnboarding(creationAt, false);
    expect(goalPosts()).toHaveLength(0);
    expect(await world.redisImpl.zScore(dueJobsKey, "onboarding")).toBe(
      creationAt,
    );
    await runOnboarding(creationAt);
    await runOnboarding(creationAt + minute);
    expect(goalPosts()).toHaveLength(1);
    expect(world.redditImpl.modmailNotifications).toHaveLength(1);
    expect(
      await world.redisImpl.zScore(dueJobsKey, "onboarding"),
    ).toBeUndefined();
    expect(await world.redisImpl.hGetAll("onboarding_job_v1_state")).toEqual(
      {},
    );
    expect(await world.redisImpl.hGetAll(onboardingReminderStateKey)).toEqual(
      {},
    );
  });

  it("never resends a committed warning whose response was lost, but still creates the goal (R-W5-21)", async () => {
    vi.setSystemTime(T0);
    await onAppChanged({ lifecycleSource: "install" });
    const warning = await readOnboardingWarningFields(world.redis as never);
    const warningAt = Number(warning.nextRunAt);
    world.plan.add({
      target: "reddit",
      method: "createModNotification",
      mode: "commit-then-throw",
    });
    await runOnboarding(warningAt);
    expect(
      await readOnboardingWarningFields(world.redis as never),
    ).toMatchObject({ status: "complete", result: "delivery_unknown" });
    const scheduled = await world.redisImpl.hGetAll(
      onboardingSubscriberGoalStateKey,
    );
    expect(scheduled).toMatchObject({
      status: "pending",
      reminderSentAt: String(warningAt),
    });
    vi.setSystemTime(warningAt + minute);
    await expect(
      reconcileOnboardingForLifecycle(
        world.reddit as never,
        world.redis as never,
        { lifecycleSource: "upgrade", appSettings },
      ),
    ).resolves.toMatchObject({
      status: "unchanged",
      reason: "warning_delivery_unknown_preserved",
    });
    await runOnboarding(Number(scheduled.nextRunAt));
    await runOnboarding(Number(scheduled.nextRunAt) + minute);
    expect(world.plan.calls("reddit", "createModNotification")).toHaveLength(1);
    expect(world.redditImpl.modmailNotifications).toHaveLength(1);
    expect(goalPosts()).toHaveLength(1);
  });

  it("restores goal creation once for an install that ended as delivery_unknown, without a warning (R-W5-21)", async () => {
    vi.setSystemTime(T0);
    await onAppChanged({ lifecycleSource: "install" });
    const warning = await readOnboardingWarningFields(world.redis as never);
    const warningAt = Number(warning.nextRunAt);
    world.plan.add({
      target: "reddit",
      method: "createModNotification",
      mode: "commit-then-throw",
    });
    await runOnboarding(warningAt);
    // Put the goal back in the state the old code left: ended for good.
    await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, {
      status: "complete",
      resultStatus: "delivery_unknown",
      completedAt: String(warningAt),
      nextRunAt: "",
    });
    vi.setSystemTime(warningAt + day * 3);
    const upgrade = () =>
      reconcileOnboardingForLifecycle(
        world.reddit as never,
        world.redis as never,
        { lifecycleSource: "upgrade", appSettings },
      );
    await expect(upgrade()).resolves.toMatchObject({ status: "rearmed" });
    const restored = await world.redisImpl.hGetAll(
      onboardingSubscriberGoalStateKey,
    );
    expect(restored).toMatchObject({ status: "pending", resultStatus: "" });
    // Replay-safe: a second upgrade leaves the restored goal alone.
    await expect(upgrade()).resolves.toMatchObject({ status: "unchanged" });
    expect(
      await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
    ).toEqual(restored);
    await runOnboarding(Number(restored.nextRunAt));
    await runOnboarding(Number(restored.nextRunAt) + minute);
    expect(goalPosts()).toHaveLength(1);
    expect(world.plan.calls("reddit", "createModNotification")).toHaveLength(1);
  });

  it("hands an upgrade that meets a busy workflow lock to app repair, which restores the goal once the lock frees (#209)", async () => {
    vi.setSystemTime(T0);
    await onAppChanged({ lifecycleSource: "install" });
    const warningAt = Number(
      (await readOnboardingWarningFields(world.redis as never)).nextRunAt,
    );
    world.plan.add({
      target: "reddit",
      method: "createModNotification",
      mode: "commit-then-throw",
    });
    await runOnboarding(warningAt);
    await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, {
      status: "complete",
      resultStatus: "delivery_unknown",
      completedAt: String(warningAt),
      nextRunAt: "",
    });
    const upgradeAt = warningAt + day * 3;
    await world.redisImpl.set(onboardingSubscriberGoalLockKey, "other-run");

    await expect(upgrade(upgradeAt)).resolves.toBeUndefined();
    expect(
      await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
    ).toMatchObject({ status: "complete", resultStatus: "delivery_unknown" });
    expect(await world.redisImpl.hGetAll(appRepairStateKey)).toMatchObject({
      lifecycleOnboardingSource: "upgrade",
      lifecycleOnboardingReason: "onboarding_lock_busy",
    });

    // The lock is still held: app repair keeps the work due.
    await schedulerWork(upgradeAt + 2 * minute);
    expect(
      await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
    ).toMatchObject({ status: "complete" });
    expect(await world.redisImpl.get(onboardingSubscriberGoalLockKey)).toBe(
      "other-run",
    );

    await world.redisImpl.del(onboardingSubscriberGoalLockKey);
    await schedulerWork(upgradeAt + 8 * minute);
    const restored = await world.redisImpl.hGetAll(
      onboardingSubscriberGoalStateKey,
    );
    expect(restored).toMatchObject({ status: "pending", resultStatus: "" });
    expect(await world.redisImpl.hGetAll(appRepairStateKey)).toMatchObject({
      lifecycleOnboardingSource: "",
    });

    await schedulerWork(upgradeAt + 20 * minute);
    await runOnboarding(Number(restored.nextRunAt));
    await runOnboarding(Number(restored.nextRunAt) + minute);
    expect(goalPosts()).toHaveLength(1);
    expect(world.plan.calls("reddit", "createModNotification")).toHaveLength(1);
  });

  it("recovers an install whose arm write failed through the due worker, without a second trigger (R-W5-13)", async () => {
    vi.setSystemTime(T0);
    world.plan.add({
      target: "redis",
      method: "hSet",
      match: ([key]) => key === onboardingSubscriberGoalStateKey,
      times: 1,
    });

    await expect(
      onAppChanged({ lifecycleSource: "install" }),
    ).rejects.toThrow();
    // No onboarding state was recorded as complete by the failed trigger.
    expect(
      (await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey)).status,
    ).not.toBe("complete");
    expect(await world.redisImpl.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
      reason: "lifecycle_install",
    });

    // The trigger is not redelivered; the next posts-updater tick recovers.
    await runOnboarding(T0 + minute);
    const recovered = await world.redisImpl.hGetAll(
      onboardingSubscriberGoalStateKey,
    );
    expect(recovered).toMatchObject({ status: "awaiting_warning" });
    await runOnboarding(T0 + 2 * minute);
    expect(
      await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
    ).toMatchObject({ operationId: recovered.operationId });
  });

  it.each(["install", "upgrade"] as const)(
    "reports %s onboarding setup failure and leaves the due worker to recover",
    async (lifecycleSource) => {
      vi.setSystemTime(T0);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const error = new Error("13 INTERNAL: upstream unavailable");
        world.plan.add({
          target: "redis",
          method: "hSet",
          match: ([key]) => key === onboardingSubscriberGoalStateKey,
          error,
        });

        await expect(onAppChanged({ lifecycleSource })).rejects.toThrow(error);
        expect(await world.redisImpl.hGetAll(appRepairStateKey)).toMatchObject({
          status: "pending",
          reason: `lifecycle_${lifecycleSource}`,
        });
        expect(
          await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
        ).toEqual({});

        await runOnboarding(T0 + minute);
        const recovered = await world.redisImpl.hGetAll(
          onboardingSubscriberGoalStateKey,
        );
        expect(recovered).toMatchObject({ status: "awaiting_warning" });
        expect(recovered.operationId).toBeTruthy();
        const { nextRunAt } = await readOnboardingWarningFields(
          world.redis as never,
        );
        await runOnboarding(Number(nextRunAt));
        await runOnboarding(Number(nextRunAt) + minute);
        expect(world.redditImpl.modmailNotifications).toHaveLength(1);
        expect(
          await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
        ).toMatchObject({
          status: "pending",
          operationId: recovered.operationId,
        });
        expect(goalPosts()).toHaveLength(0);

        expect(
          warn.mock.calls
            .map(([line]) => String(line))
            .filter((line) => line.startsWith("[diagnostic] "))
            .map((line) => JSON.parse(line.slice("[diagnostic] ".length))),
        ).toContainEqual(
          expect.objectContaining({
            event: "app_changed_phase_failed",
            workflow: "app_changed",
            phase: "onboarding_reconciliation",
            lifecycleSource,
          }),
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each(["install", "upgrade"] as const)(
    "recovers %s setup when the trigger fails before writing the repair marker (#513, R-W5-13)",
    async (lifecycleSource) => {
      vi.setSystemTime(T0);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        world.plan.add({
          target: "redis",
          method: "watch",
          match: ([key]) => key === appRepairStateKey,
          times: 1,
        });

        await expect(onAppChanged({ lifecycleSource })).rejects.toThrow();
        // Neither the repair marker nor onboarding state was written.
        expect(await world.redisImpl.hGetAll(appRepairStateKey)).toEqual({});
        expect(
          await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
        ).toEqual({});

        // Tick 1: onboarding recovers immediately and app_repair schedules
        // itself after the grace delay without a second lifecycle trigger.
        await runOnboarding(T0 + minute);
        await expect(
          processDueAppRepair({
            reddit: world.reddit as never,
            redis: world.redis as never,
            nowMs: T0 + minute,
          }),
        ).resolves.toBe("not_due");
        expect(await world.redisImpl.hGetAll(appRepairStateKey)).toMatchObject({
          status: "pending",
          reason: "missing_lifecycle_repair_recovery",
        });
        const recovered = await world.redisImpl.hGetAll(
          onboardingSubscriberGoalStateKey,
        );
        expect(recovered).toMatchObject({ status: "awaiting_warning" });
        expect(recovered.operationId).toBeTruthy();

        // Tick 2 (after grace delay): app_repair completes, and replaying
        // recovery is idempotent.
        await expect(
          processDueAppRepair({
            reddit: world.reddit as never,
            redis: world.redis as never,
            nowMs: T0 + minute + missingLifecycleRepairDelayMs,
          }),
        ).resolves.toBe("complete");
        expect(await world.redisImpl.hGetAll(appRepairStateKey)).toMatchObject({
          status: "complete",
        });
        await expect(
          processDueAppRepair({
            reddit: world.reddit as never,
            redis: world.redis as never,
            nowMs: T0 + minute + missingLifecycleRepairDelayMs * 2,
          }),
        ).resolves.toBe("not_due");
        expect(
          await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
        ).toMatchObject({ operationId: recovered.operationId });
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );

  it("does not reopen settled or malformed onboarding state when recovering a missing repair marker (#513)", async () => {
    vi.setSystemTime(T0);
    // Settled complete onboarding state must stay complete.
    await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, {
      version: "onboarding_subscriber_goal_v4",
      status: "complete",
      resultStatus: "ineligible",
      operationId: "settled-op",
      armedAt: String(T0 - 10_000),
      completedAt: String(T0 - 5_000),
      lifecycleSource: "install",
      creationStaggerMinutes: "0",
    });

    await runOnboarding(T0 + minute);
    await processDueAppRepair({
      reddit: world.reddit as never,
      redis: world.redis as never,
      nowMs: T0 + minute,
    });
    await processDueAppRepair({
      reddit: world.reddit as never,
      redis: world.redis as never,
      nowMs: T0 + minute + missingLifecycleRepairDelayMs,
    });
    expect(
      await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
    ).toMatchObject({
      status: "complete",
      resultStatus: "ineligible",
      operationId: "settled-op",
    });

    // Malformed non-empty onboarding state must stay untouched.
    await world.redisImpl.del(onboardingSubscriberGoalStateKey);
    await world.redisImpl.del(appRepairStateKey);
    await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, {
      status: "pending",
      version: "corrupt_version",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runOnboarding(T0 + 5 * minute);
      await processDueAppRepair({
        reddit: world.reddit as never,
        redis: world.redis as never,
        nowMs: T0 + 5 * minute,
      });
      await processDueAppRepair({
        reddit: world.reddit as never,
        redis: world.redis as never,
        nowMs: T0 + 5 * minute + missingLifecycleRepairDelayMs,
      });
      expect(
        await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
      ).toEqual({
        status: "pending",
        version: "corrupt_version",
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("serializes concurrent onAppChanged and cron recovery into one onboarding operation and one repair record (#513)", async () => {
    vi.setSystemTime(T0);
    await Promise.all([
      onAppChanged({ lifecycleSource: "install" }),
      runOnboarding(T0),
      processDueAppRepair({
        reddit: world.reddit as never,
        redis: world.redis as never,
        nowMs: T0,
      }),
    ]);

    const onboarding = await world.redisImpl.hGetAll(
      onboardingSubscriberGoalStateKey,
    );
    expect(onboarding.operationId).toBeTruthy();
    expect(onboarding.status).toBe("awaiting_warning");
    expect(await world.redisImpl.hGetAll(appRepairStateKey)).toMatchObject({
      status: "pending",
    });
    expect(goalPosts()).toHaveLength(0);
  });

  describe("upgrade whose trigger fails on an existing install (#522, R-W5-13)", () => {
    const upgradeAt = T0 + 10 * day;

    afterEach(() => setAppVersion(undefined));

    function setAppVersion(version: string | undefined): void {
      (context as { appVersion: string | undefined }).appVersion = version;
    }

    /** One minute of the real due-job dispatch, including the version wiring. */
    async function tick(
      at: number,
      fail?: (reason: string) => void,
    ): Promise<void> {
      vi.setSystemTime(at);
      await dispatchScheduledJobs(
        world.reddit as never,
        world.redis as never,
        appSettings,
        at + 20_000,
        undefined,
        fail,
      );
    }

    /** A version 1 install that finished its repair and its onboarding. */
    async function settleInstall(): Promise<void> {
      vi.setSystemTime(T0);
      setAppVersion("1.0.0");
      await onAppChanged({ lifecycleSource: "install" });
      await tick(T0 + minute);
      await tick(T0 + 2 * minute);
      expect(await repairRecord()).toMatchObject({
        status: "complete",
        lifecycleAppVersion: "1.0.0",
      });
      await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, {
        status: "complete",
        resultStatus: "retry_exhausted",
        completedAt: String(T0 + 3 * minute),
        nextRunAt: "",
      });
      stubs.health.mockClear();
      vi.setSystemTime(upgradeAt);
      setAppVersion("2.0.0");
    }

    function repairRecord(): Promise<Record<string, string>> {
      return world.redisImpl.hGetAll(appRepairStateKey);
    }

    function failNextRepairWrite(): void {
      world.plan.add({
        target: "redis",
        method: "watch",
        match: ([key]) => key === appRepairStateKey,
        times: 1,
      });
    }

    function recoveryLogs(info: { mock: { calls: unknown[][] } }): string[] {
      return info.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes("app_repair_missed_upgrade_recovered"));
    }

    function muteConsole() {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      onTestFinished(() => {
        warn.mockRestore();
        info.mockRestore();
      });
      return { warn, info };
    }

    it("runs the missed upgrade repair once, without reopening settled onboarding", async () => {
      const { info } = muteConsole();
      await settleInstall();
      const settled = await world.redisImpl.hGetAll(
        onboardingSubscriberGoalStateKey,
      );
      failNextRepairWrite();
      await expect(
        onAppChanged({ lifecycleSource: "upgrade" }),
      ).rejects.toThrow();
      expect(await repairRecord()).toMatchObject({
        status: "complete",
        lifecycleAppVersion: "1.0.0",
      });

      await tick(upgradeAt + minute);
      expect(stubs.health).not.toHaveBeenCalled();
      expect(await repairRecord()).toMatchObject({
        status: "pending",
        reason: "missed_upgrade_repair_recovery",
        nextRunAt: String(upgradeAt + minute + missingLifecycleRepairDelayMs),
      });

      for (let run = 2; run <= 8; run += 1)
        await tick(upgradeAt + run * minute);
      expect(stubs.health).toHaveBeenCalledOnce();
      expect(await repairRecord()).toMatchObject({
        status: "complete",
        lifecycleAppVersion: "2.0.0",
      });
      expect(recoveryLogs(info)).toHaveLength(1);
      expect(
        await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
      ).toEqual(settled);
    });

    it("leaves an upgrade whose trigger saved its marker with one repair", async () => {
      const { info } = muteConsole();
      await settleInstall();
      await onAppChanged({ lifecycleSource: "upgrade" });
      expect(await repairRecord()).toMatchObject({
        status: "pending",
        reason: "lifecycle_upgrade",
        lifecycleAppVersion: "2.0.0",
      });

      for (let run = 1; run <= 8; run += 1)
        await tick(upgradeAt + run * minute);
      expect(stubs.health).toHaveBeenCalledOnce();
      expect(recoveryLogs(info)).toHaveLength(0);
    });

    it("recovers a record saved before versions were stored, once", async () => {
      const { info } = muteConsole();
      await settleInstall();
      await world.redisImpl.hDel(appRepairStateKey, ["lifecycleAppVersion"]);

      for (let run = 1; run <= 8; run += 1)
        await tick(upgradeAt + run * minute);
      expect(stubs.health).toHaveBeenCalledOnce();
      expect(recoveryLogs(info)).toHaveLength(1);
    });

    it("retries on the next run when the recovery's own write fails", async () => {
      const { info, warn } = muteConsole();
      await settleInstall();
      failNextRepairWrite();
      await tick(upgradeAt + minute);
      expect(await repairRecord()).toMatchObject({
        status: "complete",
        lifecycleAppVersion: "1.0.0",
      });
      expect(recoveryLogs(info)).toHaveLength(0);
      expect(
        warn.mock.calls.some(([line]) =>
          /job_runner_job_failed.*"phase":"index"/.test(String(line)),
        ),
      ).toBe(true);

      for (let run = 2; run <= 8; run += 1)
        await tick(upgradeAt + run * minute);
      expect(stubs.health).toHaveBeenCalledOnce();
      expect(recoveryLogs(info)).toHaveLength(1);
    });

    it("schedules one repair when two cron runs overlap", async () => {
      const { info } = muteConsole();
      await settleInstall();
      world.redisImpl.detectConflicts = true;
      await Promise.all([tick(upgradeAt + minute), tick(upgradeAt + minute)]);
      expect(recoveryLogs(info)).toHaveLength(1);

      for (let run = 2; run <= 8; run += 1)
        await tick(upgradeAt + run * minute);
      expect(stubs.health).toHaveBeenCalledOnce();
    });

    it("keeps the trigger's marker when it lands between the version check and the recovery write", async () => {
      const { info } = muteConsole();
      await settleInstall();
      const readField = world.redisImpl.hGet.bind(world.redisImpl);
      let interleaved = false;
      vi.spyOn(world.redisImpl, "hGet").mockImplementation(
        async (key, field) => {
          const value = await readField(key, field);
          if (
            !interleaved &&
            key === appRepairStateKey &&
            field === "lifecycleAppVersion"
          ) {
            interleaved = true;
            await onAppChanged({ lifecycleSource: "upgrade" });
          }
          return value;
        },
      );

      await tick(upgradeAt + minute);
      expect(interleaved).toBe(true);
      expect(await repairRecord()).toMatchObject({
        reason: "lifecycle_upgrade",
        lifecycleAppVersion: "2.0.0",
      });
      expect(recoveryLogs(info)).toHaveLength(0);
    });

    it("keeps a pending retry's attempts, target and earlier due time", async () => {
      muteConsole();
      await settleInstall();
      const dueAt = upgradeAt + minute + 30_000;
      await world.redisImpl.hSet(appRepairStateKey, {
        status: "pending",
        attempts: "3",
        nextRunAt: String(dueAt),
        targetPostId: "t3_target",
      });
      await tick(upgradeAt + minute);
      expect(await repairRecord()).toMatchObject({
        status: "pending",
        attempts: "3",
        nextRunAt: String(dueAt),
        targetPostId: "t3_target",
        lifecycleAppVersion: "2.0.0",
      });
    });

    it("doesn't repeat the repair when an older version still runs some cron jobs", async () => {
      const { info } = muteConsole();
      await settleInstall();
      resetDiagnosticOnceKeys();
      for (let run = 1; run <= 20; run += 1) {
        setAppVersion(run % 2 ? "2.0.0" : "1.0.0");
        await tick(upgradeAt + run * minute);
      }
      expect(stubs.health).toHaveBeenCalledOnce();
      expect(recoveryLogs(info)).toHaveLength(1);
      expect(await repairRecord()).toMatchObject({
        status: "complete",
        lifecycleAppVersion: "2.0.0",
      });
      expect(
        info.mock.calls.filter(([line]) =>
          String(line).includes('"reason":"older_app_version"'),
        ),
      ).toHaveLength(1);

      // The next real upgrade is still recovered.
      setAppVersion("2.0.1");
      for (let run = 21; run <= 25; run += 1)
        await tick(upgradeAt + run * minute);
      expect(stubs.health).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["1.10.0", "1.9.0", true],
      ["1.9.0", "1.10.0", false],
      ["1.2.3.1", "1.2.3", true],
      ["1.2.3", "1.2.3.1", false],
      ["1.2.3", "1.2.3", false],
      ["1.2.3", undefined, true],
      ["unknown", "1.2.3", true],
      ["unknown", "unknown", false],
    ])("treats %s as later than %s: %s", (running, saved, later) => {
      expect(isLaterAppVersion(running, saved)).toBe(later);
    });

    it("reports on every run, without scheduling a repair, when the app version is unavailable", async () => {
      const { warn } = muteConsole();
      const fail = vi.fn();
      await settleInstall();
      setAppVersion(undefined);
      resetDiagnosticOnceKeys();
      for (let run = 1; run <= 5; run += 1)
        await tick(upgradeAt + run * minute, fail);
      expect(fail.mock.calls).toEqual(
        Array(5).fill(["app_repair:app_version_unavailable"]),
      );
      expect(stubs.health).not.toHaveBeenCalled();
      expect(await repairRecord()).toMatchObject({ status: "complete" });
      expect(
        warn.mock.calls.filter(([line]) =>
          String(line).includes("app_repair_missed_upgrade_check_skipped"),
        ),
      ).toHaveLength(1);
    });
  });

  it("reports unreadable onboarding state on each tick without replacing it", async () => {
    const invalid = {
      version: "onboarding_subscriber_goal_v4",
      status: "processing",
      armedAt: String(T0),
      creationStaggerMinutes: "2",
      nextRunAt: String(T0),
      operationId: "",
      legacyAttempts: "3",
    };
    await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, invalid);
    const fail = vi.fn();
    for (const now of [T0, T0 + minute]) {
      vi.setSystemTime(now);
      await dispatchOnboardingJob({
        reddit: world.reddit as never,
        redis: world.redis as never,
        appSettings,
        permissionWorkAllowed: true,
        fail,
      });
      expect(
        await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
      ).toEqual(invalid);
    }
    expect(
      await world.redisImpl.zScore(dueJobsKey, "onboarding"),
    ).toBeUndefined();
    expect(goalPosts()).toHaveLength(0);
    expect(world.redditImpl.modmailNotifications).toHaveLength(0);
    expect(fail.mock.calls).toEqual([
      ["onboarding_subscriber_goal:state_unparseable"],
      ["onboarding_subscriber_goal:state_unparseable"],
    ]);
  });

  it.each([
    ["missing", "state_missing_on_reload"],
    ["malformed", "state_unparseable"],
    ["read_error", "state_read_failed"],
  ] as const)(
    "defers a due goal when the creation reload is %s",
    async (fault, reason) => {
      vi.setSystemTime(T0);
      const operationId = "original-onboarding";
      await saveOnboardingState(world.redis as never, {
        version: onboardingSubscriberGoalVersion,
        status: "pending",
        nextRunAt: T0,
        armedAt: T0 - minute,
        lifecycleSource: "install",
        creationStaggerMinutes: 0,
        operationId,
      });
      let interruptedState: Record<string, string> | undefined;
      const error = new Error("13 INTERNAL: upstream unavailable");
      const runCreation = onboardingCreation.runOnboardingCreation;
      const creation = vi
        .spyOn(onboardingCreation, "runOnboardingCreation")
        .mockImplementationOnce(async (work, progress) => {
          // The due check has loaded its snapshot. Change Redis before creation reloads it.
          if (fault === "missing")
            await world.redisImpl.del(onboardingSubscriberGoalStateKey);
          else
            await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, {
              version: "unrecognized",
            });
          interruptedState = await world.redisImpl.hGetAll(
            onboardingSubscriberGoalStateKey,
          );
          if (fault === "read_error") {
            world.plan.add({
              target: "redis",
              method: "hGetAll",
              match: ([key]) => key === onboardingSubscriberGoalStateKey,
              error,
            });
          }
          return runCreation(work, progress);
        });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(
          processDueOnboardingSubscriberGoal({
            reddit: world.reddit as never,
            redis: world.redis as never,
            appSettings,
            nowMs: T0,
          }),
        ).resolves.toMatchObject({
          status: "failed",
          stateFailureReason: reason,
        });
        expect(interruptedState).toBeDefined();
        expect(
          await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
        ).toEqual(interruptedState);
        expect(world.plan.calls("reddit", "submitCustomPost")).toHaveLength(0);
        const warnings = warn.mock.calls
          .map(([line]) => String(line))
          .filter((line) =>
            line.startsWith(
              '[diagnostic] {"event":"onboarding_goal_creation_deferred"',
            ),
          )
          .map((line) => JSON.parse(line.slice("[diagnostic] ".length)));
        expect(warnings).toEqual([
          expect.objectContaining({
            reason,
            operationId,
            ...(fault === "read_error" ? { errorMessage: error.message } : {}),
          }),
        ]);
      } finally {
        creation.mockRestore();
        warn.mockRestore();
      }
    },
  );

  it("reports a failed onboarding index read and replays the saved warning", async () => {
    vi.setSystemTime(T0);
    await onAppChanged({ lifecycleSource: "install" });
    const warning = await readOnboardingWarningFields(world.redis as never);
    const warningAt = Number(warning.nextRunAt);
    world.plan.add({
      target: "redis",
      method: "hGetAll",
      match: ([key]) => key === onboardingSubscriberGoalStateKey,
      error: new Error("13 INTERNAL: upstream unavailable"),
    });

    const fail = vi.fn();
    vi.setSystemTime(warningAt);
    await expect(
      dispatchOnboardingJob({
        reddit: world.reddit as never,
        redis: world.redis as never,
        appSettings,
        permissionWorkAllowed: true,
        fail,
      }),
    ).resolves.toEqual({ status: "skipped", reason: "index_failed" });
    expect(fail).toHaveBeenCalledExactlyOnceWith("onboarding:index");
    expect(await readOnboardingWarningFields(world.redis as never)).toEqual(
      warning,
    );
    expect(world.redditImpl.modmailNotifications).toHaveLength(0);

    await runOnboarding(warningAt + minute);
    await runOnboarding(warningAt + 2 * minute);
    expect(world.redditImpl.modmailNotifications).toHaveLength(1);
  });
  it("resumes a warning at the recorded retry deadline after a pre-dispatch failure", async () => {
    vi.setSystemTime(T0);
    await onAppChanged({ lifecycleSource: "install" });
    const warning = await readOnboardingWarningFields(world.redis as never);
    const warningAt = Number(warning.nextRunAt);
    world.plan.add({ target: "reddit", method: "getCurrentSubreddit" });

    await runOnboarding(warningAt);
    const retry = await readOnboardingWarningFields(world.redis as never);
    const retryAt = Number(retry.nextRunAt);
    expect(retry).toMatchObject({ status: "pending", result: "failed" });
    expect(retryAt).toBe(warningAt + 5 * minute);
    expect(await world.redisImpl.zScore(dueJobsKey, "onboarding")).toBe(
      retryAt,
    );
    await runOnboarding(retryAt - 1);
    expect(world.redditImpl.modmailNotifications).toHaveLength(0);

    await runOnboarding(retryAt);
    await runOnboarding(retryAt + minute);
    expect(world.redditImpl.modmailNotifications).toHaveLength(1);
    expect(
      await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
    ).toMatchObject({
      status: "pending",
      reminderSentAt: String(retryAt),
    });
  });

  it.each(["pending", "dispatching"] as const)(
    "upgrades a due legacy %s warning without shifting its deadline or repeating a dispatch",
    async (status) => {
      vi.setSystemTime(T0);
      const warningAt = T0 + minute;
      await world.redisImpl.hSet(onboardingSubscriberGoalStateKey, {
        version: "onboarding_subscriber_goal_v4",
        status: "awaiting_warning",
        lifecycleSource: "install",
        armedAt: String(T0),
        creationStaggerMinutes: "2",
        operationId: "original-onboarding-operation",
      });
      await world.redisImpl.hSet(onboardingReminderStateKey, {
        version: "onboarding_reminder_v3",
        status,
        lifecycleSource: "install",
        armedAt: String(T0),
        nextRunAt: String(warningAt),
        reminderStaggerMinutes: "1",
      });

      await onAppChanged({ lifecycleSource: "upgrade" });
      await runOnboarding(warningAt - 1);
      expect(world.redditImpl.modmailNotifications).toHaveLength(0);
      // A dispatching warning settles as unknown, so the next due run is the
      // goal's (R-W5-21), not a second warning.
      expect(await world.redisImpl.zScore(dueJobsKey, "onboarding")).toBe(
        status === "pending"
          ? warningAt
          : Number(
              (await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey))
                .nextRunAt,
            ),
      );
      expect(
        await readOnboardingWarningFields(world.redis as never),
      ).toMatchObject({
        nextRunAt: String(warningAt),
      });
      await runOnboarding(warningAt);
      await onAppChanged({ lifecycleSource: "upgrade" });
      await runOnboarding(warningAt + 1);

      expect(
        await world.redisImpl.hGetAll(onboardingSubscriberGoalStateKey),
      ).toMatchObject({
        operationId: "original-onboarding-operation",
        status: "pending",
        ...(status === "dispatching"
          ? { resultStatus: "" }
          : { reminderSentAt: String(warningAt) }),
      });
      expect(world.redditImpl.modmailNotifications).toHaveLength(
        status === "pending" ? 1 : 0,
      );
    },
  );
});
