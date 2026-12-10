import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedditClient, RedisClient } from "../types";
import type { ServerAppSettings } from "../settings";
import { FakeRedisImpl } from "../testing/faultHarness";
import { dispatchDueJobs } from "../jobs/runner";
import {
  createSourcePostDeletionJob,
  prepareSourcePostDeletionIntent,
  recordSourceDeleteAcknowledged,
  recordSourceDeleteAttempt,
} from "./sourcePostDeletion";
import {
  getSourcePostDeletionIntent,
  saveSourcePostDeletionIntent,
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentsKey,
  type SourcePostDeletionIntent,
} from "../data/sourcePostDeletion";

class TestRedis extends FakeRedisImpl {
  // The cases use synthetic timestamps close to the Unix epoch.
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
const notFound = () => Object.assign(new Error("gone"), { status: 404 });

async function runDue(
  reddit: unknown,
  redis: TestRedis,
  nowMs: number,
): Promise<void> {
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

async function seedAttempt(
  redis: TestRedis,
  { acknowledged }: { acknowledged: boolean },
): Promise<SourcePostDeletionIntent> {
  const client = redis as unknown as RedisClient;
  const prepared = await prepareSourcePostDeletionIntent(client, {
    ...input,
    nowMs: 1_000,
  });
  let intent = await recordSourceDeleteAttempt(client, prepared, {
    nowMs: 1_000,
  });
  if (acknowledged) {
    intent = await recordSourceDeleteAcknowledged(client, intent, 1_000);
  }
  // Due now, as the next real scheduler tick would see it.
  await redis.zAdd(sourcePostDeletionDueKey, {
    member: intent.id,
    score: 1_000,
  });
  return intent;
}

const stored = (redis: TestRedis, id: string) =>
  getSourcePostDeletionIntent(redis as unknown as RedisClient, id);

const warnings = (spy: { mock: { calls: unknown[][] } }): string[] =>
  spy.mock.calls.map((call) => String(call[0]));

describe("source deletion needs an acknowledged delete before a 404 counts (#379)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the attempt pending through the acknowledgement write", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: true });

    expect(intent).toMatchObject({
      status: "verify_source",
      deleteAttemptCount: 1,
      deleteAcknowledgedAtMs: 1_000,
    });
    expect(await redis.zScore(sourcePostDeletionDueKey, intent.id)).toBe(1_000);
  });

  it("defers an unacknowledged attempt whose post reads as missing", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: false });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = {
      getPostById: vi.fn(async () => {
        throw notFound();
      }),
      updateWikiPage: vi.fn(async () => undefined),
    };

    await runDue(reddit, redis, 62_000);

    expect(reddit.getPostById).toHaveBeenCalledOnce();
    expect(reddit.updateWikiPage).not.toHaveBeenCalled();
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "verify_source",
      attemptCount: 1,
      lastError: "source_missing_unacknowledged",
    });
    const line = warnings(warn).find((entry) =>
      entry.includes('"source_post_deletion_retry_scheduled"'),
    );
    expect(line).toContain('"reason":"source_missing_unacknowledged"');
    expect(line).toContain('"lookupOutcome":"missing"');
  });

  it("defers again on the next run and counts the repeat", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: false });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = {
      getPostById: vi.fn(async () => {
        throw notFound();
      }),
      updateWikiPage: vi.fn(async () => undefined),
    };

    await runDue(reddit, redis, 62_000);
    const first = await stored(redis, intent.id);
    await runDue(reddit, redis, first!.nextAttemptMs);

    expect(reddit.getPostById).toHaveBeenCalledTimes(2);
    expect(reddit.updateWikiPage).not.toHaveBeenCalled();
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "verify_source",
      attemptCount: 2,
    });
  });

  it("ends in terminal_failed with the exhausted warning at the retry cap", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: false });
    await saveSourcePostDeletionIntent(redis as unknown as RedisClient, {
      ...intent,
      attemptCount: 19,
      nextAttemptMs: 1_000,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = {
      getPostById: vi.fn(async () => {
        throw notFound();
      }),
      updateWikiPage: vi.fn(async () => undefined),
    };

    await runDue(reddit, redis, 62_000);

    expect(reddit.updateWikiPage).not.toHaveBeenCalled();
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "terminal_failed",
      attemptCount: 20,
    });
    expect(
      warnings(warn).some(
        (entry) =>
          entry.includes('"source_post_deletion_attempts_exhausted"') &&
          entry.includes('"reason":"source_missing_unacknowledged"'),
      ),
    ).toBe(true);
  });

  it("dispatches an acknowledged delete whose post reads as missing", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: true });
    const reddit = {
      getPostById: vi.fn(async () => {
        throw notFound();
      }),
      updateWikiPage: vi.fn(async () => undefined),
    };

    await runDue(reddit, redis, 62_000);

    expect(reddit.updateWikiPage).toHaveBeenCalledOnce();
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "dispatched",
      deleteAttemptCount: 1,
    });
  });

  it("dispatches an unacknowledged attempt once Reddit reports the post deleted", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: false });
    const reddit = {
      getPostById: vi.fn(async () => ({ removedByCategory: "deleted" })),
      updateWikiPage: vi.fn(async () => undefined),
    };

    await runDue(reddit, redis, 62_000);

    expect(reddit.updateWikiPage).toHaveBeenCalledOnce();
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "dispatched",
    });
  });

  it("dispatches an acknowledged delete once when two runs overlap", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: true });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reddit = {
      getPostById: vi.fn(async () => {
        throw notFound();
      }),
      updateWikiPage: vi.fn(async () => undefined),
    };

    await Promise.all([
      runDue(reddit, redis, 62_000),
      runDue(reddit, redis, 62_000),
    ]);

    expect(reddit.updateWikiPage).toHaveBeenCalledOnce();
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "dispatched",
    });
  });

  it("keeps an acknowledged delete queued when dispatch fails, then dispatches on retry", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: true });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const reddit = {
      getPostById: vi.fn(async () => {
        throw notFound();
      }),
      updateWikiPage: vi
        .fn(async () => undefined)
        .mockRejectedValueOnce(new Error("wiki unavailable")),
    };

    await runDue(reddit, redis, 62_000);
    const pending = await stored(redis, intent.id);
    expect(pending).toMatchObject({ status: "dispatch_pending" });

    await runDue(reddit, redis, pending!.nextAttemptMs);

    expect(reddit.getPostById).toHaveBeenCalledOnce();
    expect(reddit.updateWikiPage).toHaveBeenCalledTimes(2);
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "dispatched",
    });
  });
  it.each([
    ["null", null],
    ["a string", "1000"],
    ["an object", { atMs: 1_000 }],
  ])(
    "defers a 404 when the stored acknowledgement is %s",
    async (_label, malformed: unknown) => {
      const redis = new TestRedis();
      const intent = await seedAttempt(redis, { acknowledged: false });
      // Written raw, as a corrupt or foreign record would be.
      await redis.hSet(sourcePostDeletionIntentsKey, {
        [intent.id]: JSON.stringify({
          ...intent,
          deleteAcknowledgedAtMs: malformed,
        }),
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
      const reddit = {
        getPostById: vi.fn(async () => {
          throw notFound();
        }),
        updateWikiPage: vi.fn(async () => undefined),
      };

      await runDue(reddit, redis, 62_000);

      expect(reddit.updateWikiPage).not.toHaveBeenCalled();
      await expect(stored(redis, intent.id)).resolves.toMatchObject({
        status: "verify_source",
        attemptCount: 1,
      });
      const line = warnings(warn).find((entry) =>
        entry.includes('"source_post_deletion_retry_scheduled"'),
      );
      expect(line).toContain('"reason":"source_missing_unacknowledged"');
      expect(line).toContain('"acknowledgement":"invalid"');
    },
  );

  it("never reads a failed retry write as a missing post", async () => {
    const redis = new TestRedis();
    const intent = await seedAttempt(redis, { acknowledged: true });
    // The post is live; the retry write then fails with an error shaped like
    // a not-found answer. Only the Reddit lookup may be classified.
    const hSet = redis.hSet.bind(redis);
    let failed = false;
    vi.spyOn(redis, "hSet").mockImplementation(async (key, fields) => {
      if (key === sourcePostDeletionIntentsKey && !failed) {
        failed = true;
        throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
      }
      return hSet(key, fields);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reddit = {
      getPostById: vi.fn(async () => ({ id: input.postId })),
      updateWikiPage: vi.fn(async () => undefined),
    };

    await runDue(reddit, redis, 62_000);

    expect(failed).toBe(true);
    expect(reddit.updateWikiPage).not.toHaveBeenCalled();
    await expect(stored(redis, intent.id)).resolves.toMatchObject({
      status: "verify_source",
    });
  });
});
