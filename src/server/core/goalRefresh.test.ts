import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  activeFaultWorld,
  createFaultWorld,
  type FaultWorld,
} from "../testing/faultHarness";
import { subscriberGoalPostRegistryKey } from "../data/subscriberGoalPostRegistry";
import {
  CommunityGoalMutationInProgressError,
  communityGoalMutationLockKey,
} from "./communityGoalMutation";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import { getCanonicalGoalPointer } from "../data/highlightManagement";
import { jobRunnerBudgetMs } from "../jobs/runner";
import { blacklistLastKnownKey } from "../utils/subredditBlacklist";
import { onboardingSubscriberGoalStateKey } from "./onboardingState";
import { retireSubscriberGoalPost } from "./postRetirement";
import { postKindSuffix } from "../data/subGoalData";
import {
  subscribeOnlyPostKind,
  ctaOnlyPostKind,
  subscriberGoalPostKind,
} from "../../shared/postKind";
import { getAppSettings } from "../settings";
import { saveCanonicalGoalPointer } from "../data/highlightManagement";
import {
  registerNewSubGoalPost,
  subscriberGoalsKey,
  postAutoCreateNextGoalSuffix,
  postCompletedTimeSuffix,
  postGoalSuffix,
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalSuccessorsKey,
  getSubGoalData,
} from "../data/subGoalData";
import {
  createSubscriberGoal,
  SubscriberGoalCreationInProgressError,
} from "./createSubscriberGoal";
import { runGoalRefresh } from "./goalRefresh";
import type { RedisClient, RedditClient } from "../types";
vi.mock("@devvit/web/server", async () =>
  (await import("../testing/faultHarness")).devvitServerMock(),
);
vi.mock("@devvit/notifications", () => ({ notifications: {} }));
import { goalRefreshKey, copyRefreshJoin } from "../data/goalRefresh";
import {
  postRecentSubscriberSuffix,
  recentSubscriberPostsByUsernameKey,
} from "../data/subGoalData";
import { onboardingSubscriberGoalLockKey } from "./onboardingState";
let world: FaultWorld;
let enabled: boolean;
let redis: RedisClient;
const week = 604800000;
const now = Date.UTC(2026, 11, 27);
const tick = () =>
  runGoalRefresh({
    redis,
    reddit: world.reddit as unknown as RedditClient,
    enabled: async () => enabled,
    deadlineMs: Date.now() + 28000,
  });
async function seed(age = week + 1) {
  const source = world.redditImpl.addPost({
    title: "First goal",
    createdAt: new Date(now - age),
    postData: { postKind: subscriberGoalPostKind },
  });
  const remove = vi.fn(async () => {
    source.removedByCategory = "deleted";
    await source.unhighlight();
  });
  Object.assign(source, {
    locked: false,
    authorId: "t2_app",
    delete: remove,
    removed: false,
    spam: false,
  });
  await source.highlight();
  await registerNewSubGoalPost(
    world.reddit as never,
    redis,
    getAppSettings(),
    source as never,
    2000,
    false,
    "Test Team",
    undefined,
    true,
    "en",
    "Help us grow",
  );
  await saveCanonicalGoalPointer(redis, {
    canonicalPostId: source.id,
    reconciledAt: now,
  });
  return { source, remove };
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  enabled = true;
  world = createFaultWorld({ numberOfSubscribers: 1974 });
  activeFaultWorld.current = world;
  redis = world.redis as unknown as RedisClient;
});
afterEach(() => {
  vi.useRealTimers();
  delete activeFaultWorld.current;
});
it.each([
  [week, 1974],
  [week - 1, 1974],
  [week + 1, 1975],
  [week + 1, 2000],
  [week + 1, 0],
])("protects age %i and count %i", async (age, count) => {
  const { remove } = await seed(age);
  world.redditImpl.subreddit.numberOfSubscribers = count;
  await tick();
  expect(remove).not.toHaveBeenCalled();
});
it("does not delete a flaired source without flair permission", async () => {
  const { source, remove } = await seed();
  Object.assign(source, {
    flair: { templateId: "template", text: "Subscriber Goal" },
  });
  world.redditImpl.moderators = [
    { id: "t2_app", username: "subscriber-goal", permissions: ["posts"] },
  ];
  await tick();
  expect(remove).not.toHaveBeenCalled();
});
it("rechecks age on enable and replaces one manual goal across duplicate deliveries", async () => {
  const { source, remove } = await seed();
  enabled = false;
  await tick();
  expect(remove).not.toHaveBeenCalled();
  enabled = true;
  await Promise.all([tick(), tick()]);
  await tick();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(world.redditImpl.posts.size).toBe(2);
  const clone = [...world.redditImpl.posts.values()].find(
    (p) => p.id !== source.id,
  )!;
  expect(clone.title).toBe(source.title);
  expect(await clone.isHighlighted()).toBe(true);
  expect(await getSubGoalData(redis, clone.id)).toMatchObject({
    goal: 2000,
    headerText: "Help us grow",
    subredditDisplayName: "Test Team",
  });
  expect(world.redditImpl.wikiUpdates).toEqual([]);
  expect(world.redditImpl.modmailNotifications).toEqual([]);
  expect(
    await redis.hGet(autoCreateNextGoalSuccessorsKey, source.id),
  ).toBeUndefined();
});
it.each([
  { locked: true },
  { spam: true },
  { removed: true },
  { removedByCategory: "automod_filtered" },
  { authorId: "t2_someone" },
])("protects %o", async (state) => {
  const { source, remove } = await seed();
  Object.assign(source, state);
  await tick();
  expect(remove).not.toHaveBeenCalled();
});
it("leaves completed and queued goals intact", async () => {
  const { source, remove } = await seed();
  await redis.hSet(subscriberGoalsKey, {
    [source.id + postCompletedTimeSuffix]: String(now),
  });
  await tick();
  await redis.hSet(subscriberGoalsKey, {
    [source.id + postCompletedTimeSuffix]: "0",
  });
  await redis.zAdd(autoCreateNextGoalQueueKey, {
    member: source.id,
    score: now + 10000,
  });
  await tick();
  expect(remove).not.toHaveBeenCalled();
  expect(await redis.zScore(autoCreateNextGoalQueueKey, source.id)).toBe(
    now + 10000,
  );
});
it("does not repeat an ambiguous delete and resumes on confirmation after disable", async () => {
  const { source, remove } = await seed();
  remove.mockRejectedValueOnce(
    new Error(
      "2 UNKNOWN: grpc invocation failed with status 2; 504 Gateway Timeout",
    ),
  );
  await expect(tick()).rejects.toThrow("deletion unconfirmed");
  vi.advanceTimersByTime(60000);
  await expect(tick()).rejects.toThrow("deletion unconfirmed");
  expect(remove).toHaveBeenCalledTimes(1);
  expect(world.redditImpl.posts.size).toBe(1);
  source.removedByCategory = "deleted";
  await source.unhighlight();
  enabled = false;
  vi.advanceTimersByTime(600000);
  await tick();
  expect(world.redditImpl.posts.size).toBe(2);
  expect(remove).toHaveBeenCalledTimes(1);
});
it("deduplicates permission incidents and never deletes without posts permission", async () => {
  const { remove } = await seed();
  world.redditImpl.moderators = [
    { id: "t2_app", username: "subscriber-goal", permissions: ["mail"] },
  ];
  await tick();
  await tick();
  expect(remove).not.toHaveBeenCalled();
  expect(world.redditImpl.modmailNotifications).toHaveLength(1);
});
it("keeps a lost submission response on the same operation", async () => {
  const { remove } = await seed();
  world.plan.add({
    target: "reddit",
    method: "submitCustomPost",
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  expect(world.redditImpl.posts.size).toBe(2);
  vi.advanceTimersByTime(600000);
  await tick();
  expect(world.redditImpl.posts.size).toBe(2);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
});
it("blocks deletion for an onboarding lock, a failed settings read or lost snapshot", async () => {
  const { remove } = await seed();
  await redis.set(onboardingSubscriberGoalLockKey, "busy");
  await tick();
  await redis.del(onboardingSubscriberGoalLockKey);
  await expect(
    runGoalRefresh({
      reddit: world.reddit as never,
      redis,
      enabled: async () => {
        throw new Error("settings unavailable");
      },
      deadlineMs: Date.now() + 20000,
    }),
  ).rejects.toThrow("settings unavailable");
  world.plan.add({
    target: "redis",
    method: "hSet",
    match: ([key]) => key === goalRefreshKey,
  });
  await expect(tick()).rejects.toThrow();
  expect(remove).not.toHaveBeenCalled();
});
it("stops after bounded verification attempts without replaying deletion", async () => {
  const { remove } = await seed();
  remove.mockRejectedValueOnce(new Error("timeout"));
  for (let i = 0; i < 12; i++) {
    await expect(tick()).rejects.toThrow();
    vi.advanceTimersByTime(3600001);
  }
  expect(await tick()).toEqual({
    status: "skipped",
    reason: "repair_required",
  });
  expect(remove).toHaveBeenCalledTimes(1);
});
it("preserves a secondary goal and indexes the copied join", async () => {
  const other = world.redditImpl.addPost({
    createdAt: new Date(now - 2 * week),
    postData: { postKind: subscriberGoalPostKind },
  });
  await registerNewSubGoalPost(
    world.reddit as never,
    redis,
    getAppSettings(),
    other as never,
    3000,
    false,
    "Older",
  );
  const { source } = await seed();
  await redis.hSet(subscriberGoalsKey, {
    [source.id + postRecentSubscriberSuffix]: "Example",
  });
  await redis.hSet(recentSubscriberPostsByUsernameKey, {
    example: JSON.stringify([source.id]),
  });
  await tick();
  expect(
    await redis.hGet(autoCreateNextGoalSuccessorsKey, other.id),
  ).toBeUndefined();
  const clone = [...world.redditImpl.posts.values()].at(-1)!;
  expect(clone.id).not.toBe(source.id);
  expect(
    await redis.hGet(subscriberGoalsKey, clone.id + postRecentSubscriberSuffix),
  ).toBe("Example");
  expect(
    await redis.hGet(recentSubscriberPostsByUsernameKey, "example"),
  ).toContain(clone.id);
});
it("never restores a username erased before transfer", async () => {
  const { source } = await seed();
  await redis.hSet(subscriberGoalsKey, {
    [source.id + postRecentSubscriberSuffix]: "",
  });
  await copyRefreshJoin(redis, source.id, "t3_clone");
  expect(
    await redis.hGet(
      subscriberGoalsKey,
      "t3_clone" + postRecentSubscriberSuffix,
    ),
  ).toBeUndefined();
});
it("recovers a marker after creation evidence expires without another submission", async () => {
  const { source } = await seed();
  world.plan.add({
    target: "reddit",
    method: "submitCustomPost",
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  await redis.del("subscriber_goal_creation_v1:refresh-v1:" + source.id);
  vi.advanceTimersByTime(86400001);
  await tick();
  expect(world.redditImpl.posts.size).toBe(2);
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
});
it("rechecks the toggle before deletion when an eligible post becomes disabled", async () => {
  const { remove } = await seed();
  let reads = 0;
  await runGoalRefresh({
    redis,
    reddit: world.reddit as never,
    enabled: async () => ++reads === 1,
    deadlineMs: now + 20000,
  });
  expect(reads).toBe(2);
  expect(remove).not.toHaveBeenCalled();
});
it("defers an unverified app identity and a failed post lookup", async () => {
  const { remove } = await seed();
  world.plan.add({ target: "reddit", method: "getPostById" });
  await expect(tick()).rejects.toThrow();
  world.plan.add({ target: "reddit", method: "getAppUser" });
  await expect(tick()).rejects.toThrow();
  expect(remove).not.toHaveBeenCalled();
});
it("protects a goal with 99975 of 100000 subscribers", async () => {
  const { source, remove } = await seed();
  await redis.hSet(subscriberGoalsKey, {
    [source.id + postGoalSuffix]: "100000",
  });
  world.redditImpl.subreddit.numberOfSubscribers = 99975;
  await tick();
  expect(remove).not.toHaveBeenCalled();
  world.redditImpl.subreddit.numberOfSubscribers = 99974;
  await tick();
  expect(remove).toHaveBeenCalledTimes(1);
});
it("defers on malformed recovery data without a destructive call", async () => {
  const { source, remove } = await seed();
  await redis.hSet(goalRefreshKey, {
    source: source.id,
    phase: "attempted",
    snapshot: "{",
  });
  await expect(tick()).rejects.toThrow();
  expect(remove).not.toHaveBeenCalled();
});
it("backs off after a timeout and logs the original failure", async () => {
  const { remove } = await seed();
  const warn = vi.spyOn(console, "warn");
  try {
    remove.mockRejectedValueOnce(new Error("timeout"));
    await expect(tick()).rejects.toThrow();
    expect(warn.mock.calls.flat().join(" ")).toContain(
      "goal_refresh_delete_unconfirmed",
    );
    expect(await tick()).toMatchObject({ reason: "retry_pending" });
    expect(remove).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});
it("skips an exhausted request budget before any Reddit call", async () => {
  const { remove } = await seed();
  const result = await runGoalRefresh({
    redis,
    reddit: world.reddit as never,
    enabled: async () => true,
    deadlineMs: now + 100,
  });
  expect(result).toMatchObject({ reason: "budget" });
  expect(remove).not.toHaveBeenCalled();
});
it("keeps the replacement after a lost pin acknowledgement and retries only verification", async () => {
  const { remove } = await seed();
  world.plan.add({
    target: "redis",
    method: "hSet",
    match: ([key, fields]) =>
      key === goalRefreshKey &&
      !!(fields as Record<string, string>).replacement,
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  const replacement = await redis.hGet(goalRefreshKey, "replacement");
  expect(replacement).toBeTruthy();
  const clone = world.redditImpl.posts.get(replacement!)!;
  await clone.unhighlight();
  vi.advanceTimersByTime(120000);
  await tick();
  expect(await clone.isHighlighted()).toBe(true);
  expect(world.redditImpl.posts.size).toBe(2);
  expect(remove).toHaveBeenCalledTimes(1);
});
it("repeats from the new publication time in a small community without sharing settings", async () => {
  world.redditImpl.subreddit.numberOfSubscribers = 300;
  await seed();
  await tick();
  const clone = [...world.redditImpl.posts.values()].at(-1)!;
  const remove = vi.fn(async () => {
    clone.removedByCategory = "deleted";
    await clone.unhighlight();
  });
  Object.assign(clone, {
    authorId: "t2_app",
    locked: false,
    removed: false,
    spam: false,
    delete: remove,
  });
  vi.advanceTimersByTime(week);
  await tick();
  expect(remove).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  await tick();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(world.redditImpl.posts.size).toBe(3);
});
it("defers temporary permission lookup failures without an incident", async () => {
  const { remove } = await seed();
  world.redditImpl.moderators = [
    { id: "t2_app", username: "subscriber-goal", permissions: ["posts"] },
  ];
  const user = await world.redditImpl.getAppUser();
  vi.spyOn(user, "getModPermissionsForSubreddit").mockRejectedValueOnce(
    new Error("429 Too Many Requests"),
  );
  vi.spyOn(world.redditImpl, "getAppUser").mockResolvedValue(user);
  await tick();
  expect(remove).not.toHaveBeenCalled();
  expect(world.redditImpl.modmailNotifications).toHaveLength(0);
});
it("blocks an ambiguous or hidden marker until the listing confirms the original clone", async () => {
  await seed();
  world.plan.add({
    target: "reddit",
    method: "submitCustomPost",
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  const clone = [...world.redditImpl.posts.values()].at(-1)!;
  world.redditImpl.hiddenFromListing.add(clone.id);
  vi.advanceTimersByTime(600000);
  await expect(tick()).rejects.toThrow();
  expect(world.redditImpl.posts.size).toBe(2);
  world.redditImpl.hiddenFromListing.clear();
  vi.advanceTimersByTime(600000);
  await tick();
  expect(await clone.isHighlighted()).toBe(true);
  expect(world.redditImpl.posts.size).toBe(2);
});
it("protects the original on a stale pointer, active moderator removal or invalid clone settings", async () => {
  const { source, remove } = await seed();
  const newer = world.redditImpl.addPost({
    postData: { postKind: subscriberGoalPostKind },
  });
  await registerNewSubGoalPost(
    world.reddit as never,
    redis,
    getAppSettings(),
    newer as never,
    2500,
    false,
    "New",
  );
  await tick();
  expect(remove).not.toHaveBeenCalled();
  source.removedByCategory = "moderator";
  await tick();
  expect(remove).not.toHaveBeenCalled();
});
it("retires only the verified source and drops its recovery evidence", async () => {
  const { source } = await seed();
  const result = await tick();
  expect(result.status).toBe("acted");
  expect(
    await redis.zScore(subscriberGoalPostRegistryKey, source.id),
  ).toBeUndefined();
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
  expect(
    await redis.hGet(
      "subscriber_goal_creation_v1:refresh-v1:" + source.id,
      "status",
    ),
  ).toBeUndefined();
});
it("stops on a failed Redis read before deletion and recovers on the next tick", async () => {
  const { remove } = await seed();
  world.plan.add({
    target: "redis",
    method: "hLen",
    match: ([key]) => key === goalRefreshKey,
  });
  const log = vi.spyOn(console, "error");
  try {
    await expect(tick()).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(" ")).toContain(
      "goal_refresh_dispatch_failed",
    );
    await tick();
    expect(remove).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
  }
});
it("keeps the source when the community lease is held by another worker", async () => {
  const { remove } = await seed();
  await redis.set(communityGoalMutationLockKey, "other");
  expect(await tick()).toMatchObject({ reason: "busy" });
  expect(await redis.get(communityGoalMutationLockKey)).toBe("other");
  expect(remove).not.toHaveBeenCalled();
});
it("isolates a recovered snapshot from another subreddit", async () => {
  const { source, remove } = await seed();
  remove.mockRejectedValueOnce(new Error("timeout"));
  await expect(tick()).rejects.toThrow();
  source.removedByCategory = "deleted";
  world.redditImpl.subreddit.id = "t5_other";
  vi.advanceTimersByTime(120000);
  await expect(tick()).rejects.toThrow("subreddit changed");
  expect(world.redditImpl.posts.size).toBe(1);
});
it("keeps a missing source without acknowledgement pending", async () => {
  const { source, remove } = await seed();
  remove.mockImplementationOnce(async () => {
    world.redditImpl.posts.delete(source.id);
    throw new Error("timeout");
  });
  await expect(tick()).rejects.toThrow("unconfirmed");
  expect(world.redditImpl.posts.size).toBe(0);
  expect(await redis.hGet(goalRefreshKey, "phase")).toBe("attempted");
});
it("keeps restricted and adult community goals local without crossposting", async () => {
  world.redditImpl.subreddit.type = "restricted";
  world.redditImpl.subreddit.nsfw = true;
  await seed();
  expect(await tick()).toMatchObject({ status: "acted" });
  expect(world.redditImpl.wikiUpdates).toEqual([]);
});
it("leaves Tiny and Action Button posts untouched", async () => {
  const { source, remove } = await seed();
  for (const kind of [subscribeOnlyPostKind, ctaOnlyPostKind]) {
    await redis.hSet(subscriberGoalsKey, {
      [source.id + postKindSuffix]: kind,
      [source.id + postGoalSuffix]: "0",
    });
    await tick();
  }
  expect(remove).not.toHaveBeenCalled();
});
it("resumes marker search beyond the first listing page", async () => {
  await seed();
  world.plan.add({
    target: "reddit",
    method: "submitCustomPost",
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  const clone = [...world.redditImpl.posts.values()].at(-1)!;
  for (let n = 0; n < 101; n++)
    world.redditImpl.addPost({
      createdAt: new Date(now + 1000 + n),
      authorName: "different",
    });
  for (let n = 0; n < 5 && !(await clone.isHighlighted()); n++) {
    vi.advanceTimersByTime(3600000);
    try {
      await tick();
    } catch {
      expect(world.redditImpl.posts.size).toBe(103);
    }
  }
  expect(await clone.isHighlighted()).toBe(true);
  expect(world.redditImpl.posts.size).toBe(103);
});
it("leaves the source registered while a deletion is uncertain", async () => {
  const { remove, source } = await seed();
  remove.mockRejectedValueOnce(new Error("timeout"));
  await expect(tick()).rejects.toThrow();
  await retireSubscriberGoalPost(redis, source.id, "missing");
  expect(
    await redis.zScore(subscriberGoalPostRegistryKey, source.id),
  ).toBeDefined();
});
it("keeps the first completion deadline when the goal is reached during replacement", async () => {
  const { source, remove } = await seed();
  remove.mockImplementationOnce(async () => {
    source.removedByCategory = "deleted";
    await source.unhighlight();
    world.redditImpl.subreddit.numberOfSubscribers = 2000;
  });
  await tick();
  const clone = [...world.redditImpl.posts.values()].at(-1)!;
  expect(await redis.zScore(autoCreateNextGoalQueueKey, clone.id)).toBe(
    now + 86400000,
  );
  expect(
    await redis.zScore(autoCreateNextGoalQueueKey, source.id),
  ).toBeUndefined();
  vi.advanceTimersByTime(50000);
  await tick();
  expect(await redis.zScore(autoCreateNextGoalQueueKey, clone.id)).toBe(
    now + 86400000,
  );
});
it("retries a failed submission reservation without losing the deleted goal", async () => {
  const { source, remove } = await seed();
  const op = "subscriber_goal_creation_v1:refresh-v1:" + source.id;
  for (const method of ["hSet", "tx.hSet"]) {
    world.plan.add({
      target: "redis",
      method,
      match: ([key, fields]) =>
        key === op &&
        (fields as Record<string, string>).status === "submitting",
    });
  }
  await expect(tick()).rejects.toThrow();
  expect(world.redditImpl.posts.size).toBe(1);
  expect(await redis.hGet(goalRefreshKey, "marker")).toBeUndefined();
  vi.advanceTimersByTime(120000);
  await tick();
  expect(world.redditImpl.posts.size).toBe(2);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
});

it("preserves recovery attempts when the scheduler cannot fit creation", async () => {
  const { remove } = await seed();
  world.plan.add({
    target: "redis",
    method: "hSet",
    match: ([key, fields]) =>
      key === goalRefreshKey &&
      (fields as Record<string, string>).phase === "confirmed",
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  vi.advanceTimersByTime(120000);
  const result = await runGoalRefresh({
    redis,
    reddit: world.reddit as never,
    enabled: async () => false,
    deadlineMs: Date.now() + 7000,
  });
  expect(result).toMatchObject({ status: "skipped", reason: "budget" });
  expect(await redis.hGet(goalRefreshKey, "attempts")).toBe("1");
  await tick();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(world.redditImpl.posts.size).toBe(2);
});

it("rejects the wrong replacement marker before moving joins or highlighting", async () => {
  const { source } = await seed();
  world.plan.add({
    target: "redis",
    method: "hSet",
    match: ([key, fields]) =>
      key === goalRefreshKey &&
      !!(fields as Record<string, string>).replacement,
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  const clone = [...world.redditImpl.posts.values()].at(-1)!;
  await clone.unhighlight();
  const marker = clone.postData.submissionMarker;
  clone.postData.submissionMarker = "different";
  vi.advanceTimersByTime(120000);
  await expect(tick()).rejects.toThrow("marker");
  expect(await clone.isHighlighted()).toBe(false);
  expect(await redis.hGet(goalRefreshKey, "source")).toBe(source.id);
  clone.postData.submissionMarker = marker;
  vi.advanceTimersByTime(240000);
  await tick();
  expect(await clone.isHighlighted()).toBe(true);
  expect(world.redditImpl.posts.size).toBe(2);
});

it("resumes verified cleanup without touching a replacement moderated later", async () => {
  const { source, remove } = await seed();
  world.plan.add({
    target: "redis",
    method: "del",
    match: (args) => args.includes(goalRefreshKey),
  });
  await expect(tick()).rejects.toThrow();
  expect(await redis.hGet(goalRefreshKey, "phase")).toBe("verified");
  const clone = [...world.redditImpl.posts.values()].at(-1)!;
  clone.removedByCategory = "moderator";
  await clone.unhighlight();
  vi.advanceTimersByTime(120000);
  await tick();
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
  expect(await clone.isHighlighted()).toBe(false);
  expect(
    await redis.zScore(subscriberGoalPostRegistryKey, source.id),
  ).toBeUndefined();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(world.redditImpl.posts.size).toBe(2);
});

it("keeps a changed text-only flair intact at the final eligibility check", async () => {
  const { source, remove } = await seed();
  let reads = 0;
  const run = () =>
    runGoalRefresh({
      redis,
      reddit: world.reddit as unknown as RedditClient,
      enabled: async () => {
        if (++reads === 2)
          Object.assign(source, { flair: { text: "New flair" } });
        return true;
      },
      deadlineMs: Date.now() + 28000,
    });
  await run();
  expect(remove).not.toHaveBeenCalled();
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
  Object.assign(source, { flair: undefined });
  await tick();
  expect(remove).toHaveBeenCalledOnce();
});

it("ignores a deleted marker for another post after an uncertain delete", async () => {
  const { source, remove } = await seed();
  remove.mockRejectedValueOnce(new Error("timeout"));
  await expect(tick()).rejects.toThrow("deletion unconfirmed");
  const other = world.redditImpl.addPost({ removedByCategory: "deleted" });
  vi.spyOn(world.redditImpl, "getPostById").mockResolvedValueOnce(other);
  vi.advanceTimersByTime(60000);
  await expect(tick()).rejects.toThrow("deletion unconfirmed");
  expect(await redis.hGet(goalRefreshKey, "phase")).toBe("attempted");
  expect(world.redditImpl.posts.size).toBe(2);
  expect(remove).toHaveBeenCalledOnce();
  expect(source.removedByCategory).toBeUndefined();
});

it.each(["marker", "copied", "started"])(
  "protects the source and marks exhausted when only %s remains from a prior handoff (#590 F1)",
  async (field) => {
    const { remove } = await seed();
    await redis.hSet(goalRefreshKey, { [field]: "prior" });
    await expect(tick()).rejects.toThrow("Incomplete Refresh record");
    expect(await redis.hGet(goalRefreshKey, "exhausted")).toBe("yes");
    expect(await tick()).toEqual({
      status: "skipped",
      reason: "repair_required",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await redis.hGet(goalRefreshKey, field)).toBe("prior");
    expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
  },
);

it("detects a partial handoff without source even when Refresh is disabled or the canonical goal is not due (#590 F1)", async () => {
  await seed(week - 10_000);
  enabled = false;
  await redis.hSet(goalRefreshKey, { marker: "prior" });
  await expect(tick()).rejects.toThrow("Incomplete Refresh record");
  expect(await redis.hGet(goalRefreshKey, "exhausted")).toBe("yes");
  expect(await tick()).toEqual({
    status: "skipped",
    reason: "repair_required",
  });
});

it("honors reconciliationNextAt after prior retries so scan 6 adopts a delayed clone before exhaustion (#590 F2)", async () => {
  const { source, remove } = await seed();
  remove.mockRejectedValueOnce(new Error("timeout"));
  // Burn 3 deletion-confirmation retries before deletion confirms.
  for (let i = 0; i < 3; i++) {
    await expect(tick()).rejects.toThrow("deletion unconfirmed");
    const next = Number(await redis.hGet(goalRefreshKey, "next"));
    vi.advanceTimersByTime(Math.max(0, next - Date.now()) + 1);
  }
  source.removedByCategory = "deleted";
  await source.unhighlight();

  // Lose submitCustomPost response and hide the created post until scan 6 (minute 231).
  world.plan.add({
    target: "reddit",
    method: "submitCustomPost",
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  const clone = [...world.redditImpl.posts.values()].find(
    (p) => p.id !== source.id,
  )!;
  expect(clone).toBeDefined();
  world.redditImpl.hiddenFromListing.add(clone.id);

  // Advance strictly by Refresh's stored `next` across scans 1..5.
  for (let scan = 1; scan <= 5; scan++) {
    const opKey = "subscriber_goal_creation_v1:refresh-v1:" + source.id;
    const recNext = Number(await redis.hGet(opKey, "reconciliationNextAt"));
    const refreshNext = Number(await redis.hGet(goalRefreshKey, "next"));
    expect(refreshNext).toBeGreaterThanOrEqual(recNext);
    vi.advanceTimersByTime(Math.max(0, refreshNext - Date.now()) + 1);
    await expect(tick()).rejects.toThrow();
  }

  // Make the clone visible right before scan 6; Refresh must still have retry
  // budget remaining and adopt it cleanly without a second submission.
  world.redditImpl.hiddenFromListing.clear();
  const finalNext = Number(await redis.hGet(goalRefreshKey, "next"));
  vi.advanceTimersByTime(Math.max(0, finalNext - Date.now()) + 1);
  expect(await tick()).toMatchObject({ status: "acted" });
  expect(world.redditImpl.posts.size).toBe(2);
  expect(await clone.isHighlighted()).toBe(true);
});

it("logs repeat count, firstSeenAt, phase, and replacement on retries and exhaustion (#590 F3)", async () => {
  const { source, remove } = await seed();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    remove.mockRejectedValueOnce(new Error("timeout"));
    for (let i = 0; i < 12; i++) {
      await expect(tick()).rejects.toThrow("deletion unconfirmed");
      vi.advanceTimersByTime(3600001);
    }
    const retryLogs = warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("goal_refresh_retry_scheduled"));
    expect(retryLogs.length).toBe(11);
    const firstRetry = JSON.parse(
      retryLogs[0]!.replace(/^\[diagnostic\]\s*/, ""),
    ) as Record<string, unknown>;
    const secondRetry = JSON.parse(
      retryLogs[1]!.replace(/^\[diagnostic\]\s*/, ""),
    ) as Record<string, unknown>;
    expect(firstRetry).toMatchObject({
      postId: source.id,
      phase: "attempted",
      attempts: 1,
    });
    expect(typeof firstRetry.firstSeenAt).toBe("string");
    expect(secondRetry).toMatchObject({
      postId: source.id,
      phase: "attempted",
      attempts: 2,
      firstSeenAt: firstRetry.firstSeenAt,
    });

    const exhaustedLogs = error.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("goal_refresh_exhausted"));
    expect(exhaustedLogs).toHaveLength(1);
    const exhausted = JSON.parse(
      exhaustedLogs[0]!.replace(/^\[diagnostic\]\s*/, ""),
    ) as Record<string, unknown>;
    expect(exhausted).toMatchObject({
      postId: source.id,
      phase: "attempted",
      attempts: 12,
      firstSeenAt: firstRetry.firstSeenAt,
    });
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
});

it("rejects missing or mismatched author in finish() and accepts case-insensitive match (#590 F4)", async () => {
  await seed();
  world.plan.add({
    target: "redis",
    method: "hSet",
    match: ([key, fields]) =>
      key === goalRefreshKey &&
      !!(fields as Record<string, string>).replacement,
    mode: "commit-then-throw",
  });
  await expect(tick()).rejects.toThrow();
  const replacement = (await redis.hGet(goalRefreshKey, "replacement"))!;
  const clone = world.redditImpl.posts.get(replacement)!;

  // 1. Both post.authorName and getAppUser() undefined must NOT pass.
  const origAuthor = clone.authorName;
  (clone as { authorName: string | undefined }).authorName = undefined;
  const appSpy = vi
    .spyOn(world.redditImpl, "getAppUser")
    .mockResolvedValueOnce(undefined as never);
  vi.advanceTimersByTime(120000);
  await expect(tick()).rejects.toThrow("Unverified Refresh replacement");
  appSpy.mockRestore();

  // 2. Mismatched author must NOT pass.
  clone.authorName = "different-user";
  vi.advanceTimersByTime(240000);
  await expect(tick()).rejects.toThrow("Unverified Refresh replacement");

  // 3. Case-insensitive matching app username succeeds.
  clone.authorName = origAuthor.toUpperCase();
  vi.advanceTimersByTime(480000);
  expect(await tick()).toMatchObject({ status: "acted" });
});

it("handles undefined getPostById cleanly during deletion confirmation without TypeError (#590 F6)", async () => {
  const { remove } = await seed();
  remove.mockRejectedValueOnce(new Error("timeout"));
  await expect(tick()).rejects.toThrow("deletion unconfirmed");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    vi.spyOn(world.redditImpl, "getPostById").mockResolvedValueOnce(
      undefined as never,
    );
    vi.advanceTimersByTime(60000);
    await expect(tick()).rejects.toThrow("deletion unconfirmed");
    const lookupLogs = warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("goal_refresh_source_lookup"));
    expect(
      lookupLogs.some((line) => line.includes('"lookupOutcome":"empty"')),
    ).toBe(true);
    expect(lookupLogs.some((line) => line.includes("TypeError"))).toBe(false);
    expect(world.redditImpl.posts.size).toBe(1);
  } finally {
    warn.mockRestore();
  }
});

it("fences automatic_successor and onboarding creation while Refresh is active, and lifts fence when exhausted (#590 F5)", async () => {
  const { source } = await seed();
  await redis.hSet(goalRefreshKey, { source: source.id, phase: "attempted" });
  const baseOptions = {
    title: "Competing goal",
    goal: 3000,
    subredditDisplayName: "TestSub",
    crosspost: false,
    colorTheme: "blue" as const,
    postHeight: "regular" as const,
    language: "en" as const,
    autoCreateNextGoal: true,
    operationId: "competing-op",
  };
  for (const reconciliationContext of [
    "automatic_successor",
    "onboarding",
  ] as const) {
    await expect(
      createSubscriberGoal({
        reddit: world.reddit as never,
        redis,
        appSettings: getAppSettings(),
        options: { ...baseOptions, reconciliationContext },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationInProgressError);
  }

  // Once exhausted, the fence no longer blocks Onboarding / AutoGoal.
  await redis.hSet(goalRefreshKey, { exhausted: "yes" });
  const created = await createSubscriberGoal({
    reddit: world.reddit as never,
    redis,
    appSettings: getAppSettings(),
    options: { ...baseOptions, reconciliationContext: "onboarding" },
  });
  expect(created.outcome).toBe("created");
});

it("preserves autoCreateNextGoal=false on refreshed clones and does not cancel unrelated AutoGoal timers (#590 F5)", async () => {
  const { source } = await seed();
  await redis.hSet(subscriberGoalsKey, {
    [source.id + postAutoCreateNextGoalSuffix]: "false",
  });
  await tick();
  const clone = [...world.redditImpl.posts.values()].find(
    (p) => p.id !== source.id,
  )!;
  expect(
    await redis.hGet(
      subscriberGoalsKey,
      clone.id + postAutoCreateNextGoalSuffix,
    ),
  ).toBe("false");

  // Direct createSubscriberGoal in Refresh mode must not bulk-cancel unrelated
  // queued AutoGoal timers even if cancelPendingAutoCreateGoals is passed.
  await redis.zAdd(autoCreateNextGoalQueueKey, {
    member: "t3_unrelated",
    score: now + 50_000,
  });
  const opSource = "t3_unrelated_src";
  await redis.hSet(goalRefreshKey, {
    source: opSource,
    phase: "confirmed",
  });
  const created = await createSubscriberGoal({
    reddit: world.reddit as never,
    redis,
    appSettings: getAppSettings(),
    options: {
      title: "Refresh direct",
      goal: 2000,
      subredditDisplayName: "TestSub",
      crosspost: false,
      colorTheme: "blue",
      postHeight: "regular",
      language: "en",
      autoCreateNextGoal: false,
      cancelPendingAutoCreateGoals: true,
      operationId: "refresh-v1:" + opSource,
      refresh: { sourceId: opSource, flairId: undefined, auto: "false" },
    },
  });
  expect(created.outcome).toBe("created");
  expect(await redis.zScore(autoCreateNextGoalQueueKey, "t3_unrelated")).toBe(
    now + 50_000,
  );
});

it.each([
  ["attempts", "NaN"],
  ["attempts", "-1"],
  ["next", "Infinity"],
])(
  "stops corrupted retry metadata %s=%s before resuming",
  async (field, value) => {
    const { source, remove } = await seed();
    remove.mockRejectedValueOnce(new Error("timeout"));
    await expect(tick()).rejects.toThrow("deletion unconfirmed");
    await redis.hSet(goalRefreshKey, { [field]: value });
    source.removedByCategory = "deleted";
    vi.advanceTimersByTime(60000);
    await expect(tick()).rejects.toThrow("Invalid Refresh retry");
    expect(await tick()).toMatchObject({ reason: "repair_required" });
    expect(await redis.hGet(goalRefreshKey, "source")).toBe(source.id);
    expect(world.redditImpl.posts.size).toBe(1);
    expect(remove).toHaveBeenCalledOnce();
  },
);

it("recovers with one fresh submission after a rejected submitCustomPost and 6 clean not-found scans (#590 R1)", async () => {
  const { source, remove } = await seed();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const submitSpy = vi.spyOn(world.reddit, "submitCustomPost");
  submitSpy.mockRejectedValueOnce(new Error("429 Too Many Requests"));

  await expect(tick()).rejects.toThrow("may already be live");
  expect(remove).toHaveBeenCalledOnce();
  expect(submitSpy).toHaveBeenCalledTimes(1);

  // Advance strictly by persisted `next` across all 6 clean reconciliation scans.
  for (let scan = 1; scan <= 6; scan++) {
    const nextAt = Number(await redis.hGet(goalRefreshKey, "next"));
    expect(nextAt).toBeGreaterThan(Date.now());
    vi.setSystemTime(nextAt + 1);
    await expect(tick()).rejects.toThrow("may already be live");
  }

  // After scan 6 confirms nothing was created, Refresh resets for 1 fresh submission.
  expect(await redis.hGet(goalRefreshKey, "exhausted")).toBeUndefined();
  expect(await redis.hGet(goalRefreshKey, "submissionRetries")).toBe("1");
  expect(await redis.hGet(goalRefreshKey, "marker")).toBeUndefined();
  expect(
    warn.mock.calls.some(([line]) =>
      String(line).includes("goal_refresh_submission_retry_reset"),
    ),
  ).toBe(true);

  const retryAt = Number(await redis.hGet(goalRefreshKey, "next"));
  vi.setSystemTime(retryAt + 1);
  const outcome = await tick();
  expect(outcome.status).toBe("acted");
  expect(submitSpy).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenCalledOnce();
  const livePosts = [...world.redditImpl.posts.values()].filter(
    (post) => post.removedByCategory !== "deleted",
  );
  expect(livePosts).toHaveLength(1);
  expect(livePosts[0]!.id).not.toBe(source.id);
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
});

it("does not resubmit when scan 6 is incomplete and exhausts safely (#590 R1)", async () => {
  await seed();
  const submitSpy = vi.spyOn(world.reddit, "submitCustomPost");
  submitSpy.mockRejectedValueOnce(new Error("503 Service Unavailable"));
  await expect(tick()).rejects.toThrow("may already be live");

  for (let scan = 1; scan <= 5; scan++) {
    const nextAt = Number(await redis.hGet(goalRefreshKey, "next"));
    vi.setSystemTime(nextAt + 1);
    await expect(tick()).rejects.toThrow("may already be live");
  }

  // Make scan 6 fail to read the listing so not-found is NOT confirmed.
  vi.spyOn(world.reddit, "getNewPosts").mockImplementationOnce(() => {
    throw new Error("network error on final scan");
  });
  const scan6At = Number(await redis.hGet(goalRefreshKey, "next"));
  vi.setSystemTime(scan6At + 1);
  await expect(tick()).rejects.toThrow("may already be live");

  expect(await redis.hGet(goalRefreshKey, "exhausted")).toBe("yes");
  expect(await redis.hGet(goalRefreshKey, "submissionRetries")).toBeUndefined();
  expect(submitSpy).toHaveBeenCalledTimes(1);
});

it("defers competing highlight repair while Refresh recovery is active, then replaces the deleted goal (#590 F1/R2)", async () => {
  // Older live goal registered alongside the newer canonical goal.
  const older = world.redditImpl.addPost({
    title: "Older goal",
    createdAt: new Date(now - week * 3),
    postData: { postKind: subscriberGoalPostKind },
  });
  Object.assign(older, {
    locked: false,
    authorId: "t2_app",
    removed: false,
    spam: false,
  });
  await registerNewSubGoalPost(
    world.reddit as never,
    redis,
    getAppSettings(),
    older as never,
    1500,
    false,
    "Test Team",
    undefined,
    true,
    "en",
  );

  const { source, remove } = await seed();
  // Let delete + confirmation succeed, then fail replace() once.
  const origGetCurrentSubreddit = world.redditImpl.getCurrentSubreddit.bind(
    world.redditImpl,
  );
  let failedOnce = false;
  vi.spyOn(world.reddit, "getCurrentSubreddit").mockImplementation(async () => {
    if (remove.mock.calls.length > 0 && !failedOnce) {
      failedOnce = true;
      throw new Error("transient subreddit outage");
    }
    return origGetCurrentSubreddit();
  });

  await expect(tick()).rejects.toThrow("transient subreddit outage");
  expect(remove).toHaveBeenCalledOnce();
  expect(await redis.hGet(goalRefreshKey, "phase")).toBe("confirmed");

  // Competing app repair must defer rather than pinning `older` and moving the pointer.
  await expect(
    ensureExistingSubscriberGoalHighlighted({
      reddit: world.reddit as unknown as RedditClient,
      redis,
      reconciliationContext: "repair",
    }),
  ).rejects.toBeInstanceOf(CommunityGoalMutationInProgressError);
  expect((await getCanonicalGoalPointer(redis))?.canonicalPostId).toBe(
    source.id,
  );

  // Next retry recovers and creates exactly one replacement.
  const nextAt = Number(await redis.hGet(goalRefreshKey, "next"));
  vi.setSystemTime(nextAt + 1);
  const outcome = await tick();
  expect(outcome.status).toBe("acted");
  const replacements = [...world.redditImpl.posts.values()].filter(
    (post) => post.id !== older.id && post.id !== source.id,
  );
  expect(replacements).toHaveLength(1);
});

it("refuses to submit a replacement if a moderator moved the canonical pointer to a new goal (#590 F5)", async () => {
  const { remove } = await seed();
  const origGetCurrentSubreddit = world.redditImpl.getCurrentSubreddit.bind(
    world.redditImpl,
  );
  let failedOnce = false;
  vi.spyOn(world.reddit, "getCurrentSubreddit").mockImplementation(async () => {
    if (remove.mock.calls.length > 0 && !failedOnce) {
      failedOnce = true;
      throw new Error("transient outage");
    }
    return origGetCurrentSubreddit();
  });
  await expect(tick()).rejects.toThrow("transient outage");
  expect(remove).toHaveBeenCalledOnce();

  // Moderator creates a new goal during recovery and updates the canonical pointer.
  await saveCanonicalGoalPointer(redis, {
    canonicalPostId: "t3_modgoal",
    reconciledAt: Date.now(),
  });
  const submitSpy = vi.spyOn(world.reddit, "submitCustomPost");
  const nextAt = Number(await redis.hGet(goalRefreshKey, "next"));
  vi.setSystemTime(nextAt + 1);
  await expect(tick()).rejects.toThrow("A different goal became active");
  expect(submitSpy).not.toHaveBeenCalled();
});

it("keeps the source live when the 20-second budget has already spent 5.9s before delete (#590 F2/R3)", async () => {
  const { source, remove } = await seed();
  const outcome = await runGoalRefresh({
    redis,
    reddit: world.reddit as unknown as RedditClient,
    enabled: async () => true,
    deadlineMs: Date.now() + jobRunnerBudgetMs - 5900,
  });
  expect(outcome).toEqual({ status: "skipped", reason: "budget" });
  expect(remove).not.toHaveBeenCalled();
  expect(source.removedByCategory).toBeUndefined();
});

it("logs counted budget deferral warnings without spending attempts across short ticks and finishes on a full tick (#590 F2/R4)", async () => {
  const { source, remove } = await seed();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const origGetCurrentSubreddit = world.redditImpl.getCurrentSubreddit.bind(
    world.redditImpl,
  );
  let failedOnce = false;
  vi.spyOn(world.reddit, "getCurrentSubreddit").mockImplementation(async () => {
    if (remove.mock.calls.length > 0 && !failedOnce) {
      failedOnce = true;
      throw new Error("transient failure after delete");
    }
    return origGetCurrentSubreddit();
  });
  await expect(tick()).rejects.toThrow("transient failure after delete");
  expect(remove).toHaveBeenCalledOnce();
  expect(await redis.hGet(goalRefreshKey, "attempts")).toBe("1");

  const retryAt = Number(await redis.hGet(goalRefreshKey, "next"));
  vi.setSystemTime(retryAt + 1);

  // Tick 1: 7s remaining (< 12s creation reserve)
  const short1 = await runGoalRefresh({
    redis,
    reddit: world.reddit as unknown as RedditClient,
    enabled: async () => true,
    deadlineMs: Date.now() + 7000,
  });
  expect(short1).toEqual({ status: "skipped", reason: "budget" });

  // Tick 2: 2s remaining (< 4s early check)
  vi.advanceTimersByTime(60000);
  const short2 = await runGoalRefresh({
    redis,
    reddit: world.reddit as unknown as RedditClient,
    enabled: async () => true,
    deadlineMs: Date.now() + 2000,
  });
  expect(short2).toEqual({ status: "skipped", reason: "budget" });

  // Tick 3: starts with 12.5s left, but pre-submit checks burn 1s so creation defers on budget
  vi.advanceTimersByTime(60000);
  const deadline3 = Date.now() + 12500;
  vi.spyOn(world.reddit, "getCurrentSubreddit").mockImplementationOnce(
    async () => {
      vi.advanceTimersByTime(1000);
      return origGetCurrentSubreddit();
    },
  );
  const short3 = await runGoalRefresh({
    redis,
    reddit: world.reddit as unknown as RedditClient,
    enabled: async () => true,
    deadlineMs: deadline3,
  });
  expect(short3).toEqual({ status: "skipped", reason: "budget" });

  // Attempts stayed at 1 across all three budget deferrals; deferrals counted to 3 with warnings.
  expect(await redis.hGet(goalRefreshKey, "attempts")).toBe("1");
  expect(await redis.hGet(goalRefreshKey, "budgetDeferrals")).toBe("3");
  const deferralLogs = warn.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes("goal_refresh_budget_deferred"))
    .map((line) => JSON.parse(line.replace(/^\[diagnostic\]\s*/, "")));
  expect(deferralLogs).toHaveLength(3);
  expect(deferralLogs.map((entry) => entry.deferrals)).toEqual([1, 2, 3]);
  expect(deferralLogs[0].firstSeenAt).toBe(deferralLogs[2].firstSeenAt);

  // Full tick finishes replacement cleanly.
  vi.advanceTimersByTime(60000);
  const finalOutcome = await tick();
  expect(finalOutcome.status).toBe("acted");
  expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
  expect(world.redditImpl.posts.size).toBe(2);
  expect(source.removedByCategory).toBe("deleted");
});

it("marks a malformed source ID exhausted so it does not silently fence AutoGoal and Onboarding (#590 F3)", async () => {
  await seed();
  await redis.hSet(goalRefreshKey, {
    source: "garbage",
    phase: "attempted",
  });
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);

  await expect(tick()).rejects.toThrow("Invalid Refresh source");
  expect(await redis.hGet(goalRefreshKey, "exhausted")).toBe("yes");
  expect(await redis.hGet(goalRefreshKey, "source")).toBe("garbage");
  expect(
    errorSpy.mock.calls.some(
      ([line]) =>
        String(line).includes("goal_refresh_invalid_state") &&
        String(line).includes("invalid_source"),
    ),
  ).toBe(true);

  expect(await tick()).toEqual({
    status: "skipped",
    reason: "repair_required",
  });

  // Once marked exhausted, automatic_successor and onboarding are no longer fenced.
  const created = await createSubscriberGoal({
    reddit: world.reddit as never,
    redis,
    appSettings: getAppSettings(),
    options: {
      title: "Unfenced AutoGoal",
      goal: 3000,
      subredditDisplayName: "TestSub",
      crosspost: false,
      colorTheme: "red",
      postHeight: "regular",
      language: "en",
      autoCreateNextGoal: true,
      reconciliationContext: "automatic_successor",
    },
  });
  expect(created.outcome).toBe("created");
});

it("carries over non-default colorTheme, flair, headerText, and afterSubscribeAction on replacement (#590 F5/R6)", async () => {
  const source = world.redditImpl.addPost({
    title: "Styled goal",
    createdAt: new Date(now - (week + 1)),
    postData: { postKind: subscriberGoalPostKind },
  });
  const remove = vi.fn(async () => {
    source.removedByCategory = "deleted";
    await source.unhighlight();
  });
  Object.assign(source, {
    locked: false,
    authorId: "t2_app",
    delete: remove,
    removed: false,
    spam: false,
    flair: { templateId: "flair-abc-123", text: "Goal" },
  });
  await source.highlight();
  const customAction = {
    type: "link" as const,
    buttonText: "Check our wiki",
    url: "https://www.reddit.com/r/testsub/wiki/index",
    colorTheme: "green" as const,
  };
  await registerNewSubGoalPost(
    world.reddit as never,
    redis,
    getAppSettings(),
    source as never,
    2000,
    false,
    "Styled Team",
    "blue",
    false,
    "en",
    "Custom Header",
    "short",
    customAction,
    "wiki",
  );
  await redis.hSet(subscriberGoalsKey, {
    [source.id + postAutoCreateNextGoalSuffix]: "false",
  });
  await saveCanonicalGoalPointer(redis, {
    canonicalPostId: source.id,
    reconciledAt: now,
  });

  const submitSpy = vi.spyOn(world.reddit, "submitCustomPost");
  const outcome = await tick();
  expect(outcome.status).toBe("acted");
  const clone = [...world.redditImpl.posts.values()].find(
    (post) => post.id !== source.id,
  )!;
  const cloneData = await getSubGoalData(redis, clone.id);
  expect(cloneData.colorTheme).toBe("blue");
  expect(cloneData.postHeight).toBe("short");
  expect(cloneData.headerText).toBe("Custom Header");
  expect(
    await redis.hGet(
      subscriberGoalsKey,
      clone.id + postAutoCreateNextGoalSuffix,
    ),
  ).toBe("false");
  expect(cloneData.afterSubscribeAction).toMatchObject(customAction);
  expect(cloneData.afterSubscribePreset).toBe("wiki");
  expect(submitSpy).toHaveBeenCalledWith(
    expect.objectContaining({ flairId: "flair-abc-123" }),
  );
});

it("protects the source when an existing successor, active onboarding, blacklist, or lost lease applies (#590 R6)", async () => {
  // 1. Existing successor mapping
  const s1 = await seed();
  await redis.hSet(autoCreateNextGoalSuccessorsKey, {
    [s1.source.id]: "t3_next",
  });
  expect(await tick()).toEqual({
    status: "skipped",
    reason: "protected_or_unverified",
  });
  expect(s1.remove).not.toHaveBeenCalled();
  await redis.hDel(autoCreateNextGoalSuccessorsKey, [s1.source.id]);

  // 2. Active onboarding state
  await redis.hSet(onboardingSubscriberGoalStateKey, {
    status: "pending",
    source: "install",
    attempts: "0",
    nextRunAt: String(now + 60_000),
    createdAt: String(now),
    updatedAt: String(now),
  });
  expect(await tick()).toEqual({
    status: "skipped",
    reason: "protected_or_unverified",
  });
  expect(s1.remove).not.toHaveBeenCalled();
  await redis.del(onboardingSubscriberGoalStateKey);

  // 3. Blacklisted subreddit
  await redis.set(blacklistLastKnownKey, JSON.stringify(["testsub"]));
  expect(await tick()).toEqual({
    status: "skipped",
    reason: "protected_or_unverified",
  });
  expect(s1.remove).not.toHaveBeenCalled();
  await redis.del(blacklistLastKnownKey);

  // 4. Lost community mutation lease right before deletion
  const origIsHighlighted = s1.source.isHighlighted.bind(s1.source);
  let highlightCalls = 0;
  vi.spyOn(s1.source, "isHighlighted").mockImplementation(async () => {
    highlightCalls += 1;
    // On the final stillCurrent check right before deletion, another worker takes the lease.
    if (highlightCalls >= 2) {
      await redis.set(communityGoalMutationLockKey, "other-worker-token");
    }
    return origIsHighlighted();
  });
  expect(await tick()).toEqual({ status: "skipped", reason: "lost_lease" });
  expect(s1.remove).not.toHaveBeenCalled();
});
