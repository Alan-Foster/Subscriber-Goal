import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedditClient, RedisClient } from "../types";
import type { ServerAppSettings } from "../settings";
import { FakeRedisImpl } from "../testing/faultHarness";
import { dispatchDueJobs } from "../jobs/runner";
import {
  createSourcePostDeletionJob,
  dispatchConfirmedSourceDeletion,
  queueConfirmedSourceDeletionCleanup,
} from "./sourcePostDeletion";
import {
  getSourcePostDeletionIntent,
  saveSourcePostDeletionIntent,
  sourcePostDeletionIntentId,
  type SourcePostDeletionIntent,
} from "../data/sourcePostDeletion";

// #389: a dispatch_pending record written before #380 may rest on a bare 404.
// Nothing may dispatch it until positive deletion evidence is saved on it.

class TestRedis extends FakeRedisImpl {
  override set(key: string, value: string, options?: { nx?: boolean }) {
    return super.set(
      key,
      value,
      options?.nx === undefined ? undefined : { nx: options.nx },
    );
  }
}

const settings = { promoSubreddit: "SubGoal" } as ServerAppSettings;
const input = {
  postId: "t3_source" as const,
  subredditId: "t5_source" as const,
  subredditName: "ExampleSub",
};
const intentId = sourcePostDeletionIntentId(input.subredditId, input.postId);
const notFound = () => Object.assign(new Error("gone"), { status: 404 });

/** A dispatch_pending record in the shape the pre-#380 worker wrote. */
async function seedPending(
  redis: TestRedis,
  extra: Record<string, unknown> = {},
): Promise<SourcePostDeletionIntent> {
  return saveSourcePostDeletionIntent(redis as unknown as RedisClient, {
    id: intentId,
    ...input,
    status: "dispatch_pending",
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    nextAttemptMs: 1_000,
    attemptCount: 0,
    deleteAttemptCount: 1,
    lastError: null,
    ...extra,
  });
}

function fakeReddit(post: () => Promise<unknown>) {
  return {
    getPostById: vi.fn(post),
    updateWikiPage: vi.fn(async () => undefined),
  };
}
const livePost = async () => ({ removedByCategory: undefined });
const removedPost = async () => ({ removedByCategory: "moderator" });
const deletedPost = async () => ({ removedByCategory: "deleted" });

async function runDue(reddit: unknown, redis: TestRedis, nowMs: number) {
  await dispatchDueJobs(
    redis as unknown as RedisClient,
    [
      createSourcePostDeletionJob(
        reddit as RedditClient,
        redis as unknown as RedisClient,
        settings,
      ),
    ],
    { now: () => nowMs },
  );
}

const stored = (redis: TestRedis) =>
  getSourcePostDeletionIntent(redis as unknown as RedisClient, intentId);

const lines = (spy: { mock: { calls: unknown[][] } }): string[] =>
  spy.mock.calls.map((call) => String(call[0]));

describe("dispatch_pending needs saved deletion evidence (#389)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not dispatch a pre-#380 record whose post is live or only removed", async () => {
    for (const post of [livePost, removedPost]) {
      const redis = new TestRedis();
      await seedPending(redis);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const reddit = fakeReddit(post);

      await runDue(reddit, redis, 62_000);

      expect(reddit.getPostById).toHaveBeenCalledOnce();
      expect(reddit.updateWikiPage).not.toHaveBeenCalled();
      const intent = await stored(redis);
      expect(intent).toMatchObject({
        status: "dispatch_pending",
        attemptCount: 1,
        lastError: "source_still_live",
      });
      expect(intent?.confirmedBy).toBeUndefined();
      expect(
        lines(info).some((line) =>
          line.includes('"source_post_deletion_retry_scheduled"'),
        ),
      ).toBe(true);
      vi.restoreAllMocks();
    }
  });

  it("defers a pre-#380 record whose post reads as a bare 404", async () => {
    const redis = new TestRedis();
    await seedPending(redis);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = fakeReddit(async () => {
      throw notFound();
    });

    await runDue(reddit, redis, 62_000);

    expect(reddit.updateWikiPage).not.toHaveBeenCalled();
    await expect(stored(redis)).resolves.toMatchObject({
      status: "dispatch_pending",
      lastError: "source_missing_unacknowledged",
    });
  });

  it("treats a malformed confirmedBy as unverified", async () => {
    const redis = new TestRedis();
    await seedPending(redis, { confirmedBy: "guess" });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = fakeReddit(livePost);

    await runDue(reddit, redis, 62_000);

    expect(reddit.getPostById).toHaveBeenCalledOnce();
    expect(reddit.updateWikiPage).not.toHaveBeenCalled();
  });

  it("dispatches a pre-#380 record once Reddit marks the post deleted", async () => {
    const redis = new TestRedis();
    await seedPending(redis);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = fakeReddit(deletedPost);

    await runDue(reddit, redis, 62_000);

    expect(reddit.updateWikiPage).toHaveBeenCalledOnce();
    await expect(stored(redis)).resolves.toMatchObject({
      status: "dispatched",
      confirmedBy: "reddit_deleted",
    });
  });

  it("keeps a successful verification when the dispatch then fails", async () => {
    const redis = new TestRedis();
    await seedPending(redis);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = fakeReddit(deletedPost);
    reddit.updateWikiPage.mockRejectedValueOnce(new Error("wiki down"));

    await runDue(reddit, redis, 62_000);
    const afterFailure = await stored(redis);
    expect(afterFailure).toMatchObject({
      status: "dispatch_pending",
      confirmedBy: "reddit_deleted",
      attemptCount: 1,
    });

    await runDue(reddit, redis, afterFailure!.nextAttemptMs);

    expect(reddit.getPostById).toHaveBeenCalledOnce();
    expect(reddit.updateWikiPage).toHaveBeenCalledTimes(2);
    await expect(stored(redis)).resolves.toMatchObject({
      status: "dispatched",
    });
  });

  it("dispatches a record with saved evidence without another lookup", async () => {
    const redis = new TestRedis();
    await seedPending(redis, { confirmedBy: "acknowledged" });
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = fakeReddit(livePost);

    await runDue(reddit, redis, 62_000);

    expect(reddit.getPostById).not.toHaveBeenCalled();
    expect(reddit.updateWikiPage).toHaveBeenCalledOnce();
  });

  it("refuses to dispatch at the shared boundary without evidence", async () => {
    const redis = new TestRedis();
    const intent = await seedPending(redis);
    const reddit = fakeReddit(livePost);

    await expect(
      dispatchConfirmedSourceDeletion(
        reddit as unknown as RedditClient,
        redis as unknown as RedisClient,
        settings,
        intent,
      ),
    ).rejects.toThrow(/deletion evidence/);
    expect(reddit.updateWikiPage).not.toHaveBeenCalled();
    await expect(stored(redis)).resolves.toMatchObject({
      status: "dispatch_pending",
    });
  });

  it("lets the posts updater save its fresh evidence on a pending record", async () => {
    const redis = new TestRedis();
    await seedPending(redis);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = fakeReddit(livePost);

    await expect(
      queueConfirmedSourceDeletionCleanup(
        reddit as unknown as RedditClient,
        redis as unknown as RedisClient,
        settings,
        { ...input, nowMs: 2_000 },
      ),
    ).resolves.toBe("dispatched");

    expect(reddit.updateWikiPage).toHaveBeenCalledOnce();
    await expect(stored(redis)).resolves.toMatchObject({
      status: "dispatched",
      confirmedBy: "reddit_deleted",
    });
  });
});
