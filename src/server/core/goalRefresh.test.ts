import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  activeFaultWorld,
  createFaultWorld,
  type FaultWorld,
} from "../testing/faultHarness";
import { subscriberGoalPostRegistryKey } from "../data/subscriberGoalPostRegistry";
import { communityGoalMutationLockKey } from "./communityGoalMutation";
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
  postCompletedTimeSuffix,
  postGoalSuffix,
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalSuccessorsKey,
  getSubGoalData,
} from "../data/subGoalData";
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
    method: "hGet",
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
  "protects the source when only %s remains from a prior handoff",
  async (field) => {
    const { remove } = await seed();
    await redis.hSet(goalRefreshKey, { [field]: "prior" });
    await expect(tick()).rejects.toThrow("Incomplete Refresh record");
    expect(remove).not.toHaveBeenCalled();
    expect(await redis.hGet(goalRefreshKey, field)).toBe("prior");
    expect(await redis.hGet(goalRefreshKey, "source")).toBeUndefined();
  },
);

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
