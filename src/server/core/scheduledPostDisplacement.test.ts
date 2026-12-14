import { FakeRedisImpl, Gate } from "../testing/faultHarness";
import { appRepairStateKey } from "../data/highlightRepair";
import { diagnosticLines } from "../testing/diagnosticLines";
import { dispatchDueJobs } from "../jobs/runner";
import { dueJobsKey } from "../jobs/queue";
import { displacementPendingKey } from "../data/scheduledPostDisplacementQueue";
import type { ModAction } from "@devvit/reddit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
} from "../../shared/postKind";
import { getSubGoalData } from "../data/subGoalData";
import type { RedditClient, RedisClient } from "../types";
import { retiredSubscriberGoalKeyPrefix } from "./postRetirement";
import { communityGoalMutationLockKey } from "./communityGoalMutation";
import {
  createScheduledPostDisplacementJob,
  recordScheduledPostDisplacementCheck,
  scheduledPostDisplacementKey,
} from "./scheduledPostDisplacement";

vi.mock("../data/subGoalData", () => ({ getSubGoalData: vi.fn() }));

const unpinnedAt = Date.parse("2026-11-18T12:00:00Z");
const atMinute = (minutes: number) => unpinnedAt + minutes * 60_000;
const postId = "t3_goal";
const subredditId = "t5_example";
const goal = { postKind: subscriberGoalPostKind, goal: 200, completedTime: 0 };

function logEntry(
  minute: number,
  type: ModAction["type"] = "submit_scheduled_post",
) {
  return {
    type,
    id: `action_${minute}`,
    createdAt: new Date(atMinute(minute)),
  };
}

function fixture(entries = [logEntry(0)]) {
  const checks = new Map<string, string>([[postId, String(unpinnedAt)]]);
  const redis = new FakeRedisImpl();
  redis.hashes.set(scheduledPostDisplacementKey, checks);
  const saveLock = redis.set.bind(redis);
  vi.spyOn(redis, "set").mockImplementation((key, value, options) =>
    saveLock(
      key,
      value,
      options?.nx === undefined ? undefined : { nx: options.nx },
    ),
  );
  const deleteCheck = vi.spyOn(redis, "hDel");
  const keep = [{ postId: "t3_sticky" }, { postId: "t3_announcement" }];
  const highlights = [...keep];
  const post = {
    id: postId,
    subredditId,
    authorId: "t2_app",
    removed: false,
    highlight: vi.fn(async () => {
      highlights.push({ postId });
    }),
    unhighlight: vi.fn(),
  };
  const subreddit = {
    id: subredditId,
    name: "ExampleSub",
    numberOfSubscribers: 100,
    getHighlightedPosts: vi.fn(async () => highlights),
    reorderHighlightedPosts: vi.fn(),
  };
  const getLog = vi.fn().mockResolvedValue(entries);
  const reddit = {
    getModerationLog: vi.fn(() => ({ get: getLog })),
    getPostById: vi.fn(async () => post),
    getAppUser: vi.fn().mockResolvedValue({ id: "t2_app" }),
    sendModMail: vi.fn(),
  };
  const client = redis as unknown as RedisClient;
  const job = createScheduledPostDisplacementJob(
    reddit as unknown as RedditClient,
    client,
    subreddit as unknown as Parameters<
      typeof createScheduledPostDisplacementJob
    >[2],
  );
  const run = (minute: number) =>
    dispatchDueJobs(client, [job], { now: () => atMinute(minute) });
  return {
    checks,
    values: redis.strings,
    redis,
    client,
    job,
    deleteCheck,
    reddit,
    getLog,
    post,
    subreddit,
    highlights,
    keep,
    run,
  };
}

describe("scheduled post displacement", () => {
  beforeEach(() => {
    vi.mocked(getSubGoalData)
      .mockReset()
      .mockResolvedValue(goal as Awaited<ReturnType<typeof getSubGoalData>>);
  });

  it("resumes a paged legacy migration and retains both original deadlines", async () => {
    const { redis, checks, run, post, getLog } = fixture();
    const second = "t3_second";
    checks.set(second, String(unpinnedAt));
    const scan = vi
      .spyOn(redis, "hScan")
      .mockResolvedValueOnce({
        cursor: 7,
        fieldValues: [{ field: postId, value: String(unpinnedAt) }],
      })
      .mockResolvedValueOnce({
        cursor: 0,
        fieldValues: [{ field: second, value: String(unpinnedAt) }],
      });
    await run(13);
    await run(14);
    expect(scan).toHaveBeenNthCalledWith(
      1,
      scheduledPostDisplacementKey,
      0,
      undefined,
      25,
    );
    expect(scan).toHaveBeenNthCalledWith(
      2,
      scheduledPostDisplacementKey,
      7,
      undefined,
      25,
    );
    expect(await redis.zScore(dueJobsKey, "scheduled_post_displacement")).toBe(
      atMinute(15),
    );
    expect(await redis.zScore(displacementPendingKey, postId)).toBe(
      atMinute(15),
    );
    expect(await redis.zScore(displacementPendingKey, second)).toBe(
      atMinute(15),
    );
    expect(getLog).not.toHaveBeenCalled();
    expect(checks.get(postId)).toBe(String(unpinnedAt));

    await run(15);
    await run(16);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(getLog).toHaveBeenCalledTimes(2);
    expect(post.highlight).toHaveBeenCalledOnce();
    expect(
      await redis.zScore(dueJobsKey, "scheduled_post_displacement"),
    ).toBeUndefined();
    expect(
      await redis.hGetAll("scheduled_post_displacement_job_v1_state"),
    ).toEqual({});
  });

  it("consumes a due check once across overlapping runner ticks", async () => {
    const { run, getLog, post } = fixture();
    const gate = new Gate();
    getLog.mockImplementationOnce(async () => {
      gate.arrive();
      await gate.released;
      return [logEntry(0)];
    });
    const first = run(15);
    try {
      await Promise.race([
        gate.reached,
        first.then(() => {
          throw new Error("Check did not start");
        }),
      ]);
      await run(15);
      expect(getLog).toHaveBeenCalledOnce();
    } finally {
      gate.release();
      await first;
    }
    await run(16);
    expect(post.highlight).toHaveBeenCalledOnce();
    expect(getLog).toHaveBeenCalledOnce();
  });

  it("logs a busy community lease, keeps the check queued and runs it once the lease frees", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const { checks, values, run, getLog, post } = fixture();
    values.set(communityGoalMutationLockKey, { value: "manual-creation" });

    await run(15);
    expect(getLog).not.toHaveBeenCalled();
    expect(checks.get(postId)).toBe(String(unpinnedAt));
    expect(values.get(communityGoalMutationLockKey)?.value).toBe(
      "manual-creation",
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /community_lease_busy.*"label":"scheduled_post_displacement"/,
      ),
    );

    values.delete(communityGoalMutationLockKey);
    await run(16);
    await run(17);
    expect(getLog).toHaveBeenCalledOnce();
    expect(post.highlight).toHaveBeenCalledOnce();
    expect(checks.has(postId)).toBe(false);
  });

  it("retries an interrupted legacy scan without losing the unpin", async () => {
    const { redis, checks, run, getLog, post } = fixture();
    vi.spyOn(redis, "hScan").mockRejectedValueOnce(
      new Error("scan unavailable"),
    );
    expect((await run(14)).get("scheduled_post_displacement")).toBe("retry");
    expect(checks.get(postId)).toBe(String(unpinnedAt));
    expect(getLog).not.toHaveBeenCalled();
    await run(15);
    await run(16);
    expect(post.highlight).toHaveBeenCalledOnce();
    expect(checks.has(postId)).toBe(false);
  });

  it("keeps the next due check queued when a check spends the budget", async () => {
    const { checks, getLog, redis, client, job, run } = fixture();
    const second = "t3_second";
    checks.set(second, String(unpinnedAt));
    let now = atMinute(15);
    const deadlineMs = now + 1_000;
    getLog.mockImplementationOnce(async () => {
      now = deadlineMs;
      return [logEntry(0)];
    });
    await dispatchDueJobs(client, [job], { now: () => now, deadlineMs });
    expect(getLog).toHaveBeenCalledOnce();
    expect(checks.has(postId)).toBe(false);
    expect(checks.get(second)).toBe(String(unpinnedAt));
    expect(await redis.zScore(displacementPendingKey, second)).toBe(
      atMinute(15),
    );
    await run(16);
    expect(getLog).toHaveBeenCalledTimes(2);
    expect(checks.has(second)).toBe(false);
  });

  it.each([-15, 15])(
    "re-pins for a publication at minute %i after the unpin",
    async (minute) => {
      const { run, reddit, getLog, post, checks, highlights, keep, subreddit } =
        fixture([logEntry(minute)]);
      await run(14);
      expect(reddit.getModerationLog).not.toHaveBeenCalled();
      await run(15);
      await run(16);

      expect(reddit.getModerationLog).toHaveBeenCalledExactlyOnceWith({
        subredditName: "ExampleSub",
        type: "submit_scheduled_post",
        limit: 25,
        pageSize: 25,
      });
      expect(getLog).toHaveBeenCalledExactlyOnceWith(25);
      expect(post.highlight).toHaveBeenCalledOnce();
      expect(highlights).toEqual([...keep, { postId }]);
      expect(post.unhighlight).not.toHaveBeenCalled();
      expect(subreddit.reorderHighlightedPosts).not.toHaveBeenCalled();
      expect(reddit.sendModMail).not.toHaveBeenCalled();
      expect(checks.has(postId)).toBe(false);
    },
  );

  it.each([
    ["no scheduled submission", []],
    [
      "timestamps outside the unpin window",
      [logEntry(-16), logEntry(16), logEntry(45)],
    ],
    ["a new schedule", [logEntry(0, "create_scheduled_post")]],
  ] as const)("does nothing with %s", async (_case, entries) => {
    const { run, post, checks } = fixture([...entries]);
    await run(50);
    expect(post.highlight).not.toHaveBeenCalled();
    expect(checks.has(postId)).toBe(false);
  });

  it("uses the unpin time even when the scheduler runs late", async () => {
    const { run, post } = fixture([logEntry(45), logEntry(-12)]);
    await run(50);
    expect(post.highlight).toHaveBeenCalledOnce();
  });

  it.each([
    "full",
    "already highlighted",
    "completed",
    "retired",
    "removed",
    "deleted",
    "not classic",
  ])("does not write when the goal or list is %s", async (state) => {
    const { run, post, subreddit, reddit, checks, values } = fixture();
    switch (state) {
      case "full":
        subreddit.getHighlightedPosts.mockResolvedValue(
          Array.from({ length: 6 }, (_, index) => ({
            postId: `t3_post${index}`,
          })),
        );
        break;
      case "already highlighted":
        subreddit.getHighlightedPosts.mockResolvedValue([{ postId }]);
        break;
      case "completed":
        vi.mocked(getSubGoalData).mockResolvedValueOnce({
          ...goal,
          completedTime: atMinute(1),
        } as Awaited<ReturnType<typeof getSubGoalData>>);
        break;
      case "retired":
        values.set(`${retiredSubscriberGoalKeyPrefix}:${postId}`, {
          value: "retired",
        });
        break;
      case "removed":
        post.removed = true;
        break;
      case "deleted":
        reddit.getPostById.mockRejectedValueOnce(
          Object.assign(new Error("Not Found"), { status: 404 }),
        );
        break;
      case "not classic":
        vi.mocked(getSubGoalData).mockResolvedValueOnce({
          ...goal,
          postKind: subscribeOnlyPostKind,
        } as Awaited<ReturnType<typeof getSubGoalData>>);
        break;
    }
    await run(15);
    expect(post.highlight).not.toHaveBeenCalled();
    expect(checks.has(postId)).toBe(false);
  });

  it("keeps a check on log read failure and drops it an hour after it was due", async () => {
    const { run, getLog, post, checks, deleteCheck } = fixture();
    getLog.mockRejectedValue(new Error("moderation log unavailable"));
    await run(15);
    await run(74);
    expect(checks.has(postId)).toBe(true);
    await run(75);
    expect(checks.has(postId)).toBe(false);
    expect(deleteCheck).toHaveBeenCalledExactlyOnceWith(
      scheduledPostDisplacementKey,
      [postId],
    );
    expect(getLog).toHaveBeenCalledTimes(2);
    expect(post.highlight).not.toHaveBeenCalled();
  });

  it("leaves a newer unpin queued when it arrives during a log read", async () => {
    const { run, getLog, post, checks, client, redis } = fixture();
    getLog.mockImplementationOnce(async () => {
      await recordScheduledPostDisplacementCheck(
        client,
        postId,
        new Date(atMinute(15)).toISOString(),
      );
      return [logEntry(0)];
    });
    await run(15);
    expect(checks.get(postId)).toBe(String(atMinute(15)));
    expect(await redis.zScore(displacementPendingKey, postId)).toBe(
      atMinute(30),
    );
    expect(post.highlight).not.toHaveBeenCalled();
  });

  it("does not repeat a highlight attempt after a write error", async () => {
    const { run, getLog, post, checks } = fixture();
    post.highlight.mockRejectedValueOnce(new Error("highlight write failed"));
    await run(15);
    await run(16);
    expect(post.highlight).toHaveBeenCalledOnce();
    expect(getLog).toHaveBeenCalledOnce();
    expect(checks.has(postId)).toBe(false);
  });

  it.each([
    ["S6", Object.assign(new Error("Not Found"), { status: 404 })],
    [
      "S10",
      Object.assign(new Error(`5 NOT_FOUND: post ${postId} has been deleted`), {
        code: 5,
      }),
    ],
  ])(
    "logs a skipped re-pin with a reason on a %s miss, without retiring (D13, #347)",
    async (_shape, error) => {
      const { run, post, reddit, checks } = fixture();
      reddit.getPostById.mockRejectedValueOnce(error);
      const info = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      try {
        await run(15);
        expect(post.highlight).not.toHaveBeenCalled();
        expect(checks.has(postId)).toBe(false);
        expect(info).toHaveBeenCalledWith(
          expect.stringMatching(
            /scheduled_post_displacement_repin_skipped.*"reason":"post_unavailable"/,
          ),
        );
        expect(warn).not.toHaveBeenCalledWith(
          expect.stringContaining("scheduled_post_displacement_check_failed"),
        );
      } finally {
        info.mockRestore();
        warn.mockRestore();
      }
    },
  );

  describe("sweep 08A outcome lines (R-W6-07)", () => {
    const lines = diagnosticLines;
    let info: ReturnType<typeof vi.spyOn>;
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      info = vi.spyOn(console, "info").mockImplementation(() => undefined);
      warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      return () => {
        info.mockRestore();
        warn.mockRestore();
      };
    });

    it.each([
      ["full", "highlights_full"],
      ["already highlighted", "already_highlighted"],
      ["completed", "goal_completed"],
      ["reached", "goal_reached"],
      ["retired", "goal_retired"],
      ["removed", "post_temporarily_removed"],
      ["not classic", "not_subscriber_goal"],
      ["not the app's post", "not_app_post"],
    ])(
      "logs a skipped re-pin with a reason when the goal is %s",
      async (state, reason) => {
        const { run, post, subreddit, checks, values } = fixture();
        switch (state) {
          case "full":
            subreddit.getHighlightedPosts.mockResolvedValue(
              Array.from({ length: 6 }, (_, index) => ({
                postId: `t3_post${index}`,
              })),
            );
            break;
          case "already highlighted":
            subreddit.getHighlightedPosts.mockResolvedValue([{ postId }]);
            break;
          case "completed":
            vi.mocked(getSubGoalData).mockResolvedValueOnce({
              ...goal,
              completedTime: atMinute(1),
            } as Awaited<ReturnType<typeof getSubGoalData>>);
            break;
          case "reached":
            subreddit.numberOfSubscribers = goal.goal;
            break;
          case "retired":
            values.set(`${retiredSubscriberGoalKeyPrefix}:${postId}`, {
              value: "retired",
            });
            break;
          case "removed":
            post.removed = true;
            break;
          case "not classic":
            vi.mocked(getSubGoalData).mockResolvedValueOnce({
              ...goal,
              postKind: subscribeOnlyPostKind,
            } as Awaited<ReturnType<typeof getSubGoalData>>);
            break;
          case "not the app's post":
            post.authorId = "t2_someone";
            break;
        }
        await run(15);
        expect(post.highlight).not.toHaveBeenCalled();
        expect(checks.has(postId)).toBe(false);
        expect(
          lines(info, "scheduled_post_displacement_repin_skipped"),
        ).toEqual([expect.objectContaining({ postId, reason })]);
        expect(lines(info, "scheduled_post_displacement_repinned")).toEqual([]);
      },
    );

    it("logs a verified re-pin and no skip or unverified line", async () => {
      const { run, post } = fixture();
      await run(15);
      expect(post.highlight).toHaveBeenCalledOnce();
      expect(lines(info, "scheduled_post_displacement_repinned")).toEqual([
        expect.objectContaining({ postId, listedPosition: 3 }),
      ]);
      expect(lines(info, "scheduled_post_displacement_repin_skipped")).toEqual(
        [],
      );
      expect(
        lines(warn, "scheduled_post_displacement_repin_unverified"),
      ).toEqual([]);
    });

    it("hands an unverified re-pin to durable repair instead of reporting it", async () => {
      const { run, post, checks, redis } = fixture();
      post.highlight.mockResolvedValueOnce(undefined);
      await run(15);
      expect(post.highlight).toHaveBeenCalledOnce();
      // The check stays consumed, so the highlight write is never replayed.
      expect(checks.has(postId)).toBe(false);
      expect(await redis.hGetAll(appRepairStateKey)).toMatchObject({
        status: "pending",
        reason: "scheduled_post_displacement_repin_unverified",
        targetPostId: postId,
      });
      expect(
        lines(warn, "scheduled_post_displacement_repin_unverified"),
      ).toEqual([
        expect.objectContaining({
          postId,
          highlightCount: 2,
          repairRequested: true,
        }),
      ]);
      expect(lines(info, "scheduled_post_displacement_repinned")).toEqual([]);
    });

    it("requests no repair for a verified re-pin", async () => {
      const { run, redis } = fixture();
      await run(15);
      expect(await redis.hGetAll(appRepairStateKey)).toEqual({});
    });

    it("does not report a drop when a newer unpin replaced the expired check", async () => {
      const { run, checks, redis } = fixture();
      await run(14); // Indexes the original check, due at minute 15.
      const newer = String(atMinute(70));
      checks.set(postId, newer);
      // The job reads the old unpin; the drop then sees the newer one.
      const read = redis.hGet.bind(redis);
      let checkReads = 0;
      vi.spyOn(redis, "hGet").mockImplementation(async (key, field) =>
        key === scheduledPostDisplacementKey &&
        field === postId &&
        ++checkReads === 1
          ? String(unpinnedAt)
          : read(key, field),
      );
      await run(75);
      expect(checkReads).toBe(2);
      expect(checks.get(postId)).toBe(newer);
      expect(
        diagnosticLines(warn, "scheduled_post_displacement_check_dropped"),
      ).toEqual([]);
    });

    it("warns once when an unrun check expires, and not while it is still retryable", async () => {
      const { run, getLog, checks } = fixture();
      getLog.mockRejectedValue(new Error("moderation log unavailable"));
      await run(15);
      await run(74);
      expect(checks.has(postId)).toBe(true);
      expect(lines(warn, "scheduled_post_displacement_check_dropped")).toEqual(
        [],
      );
      await run(75);
      expect(checks.has(postId)).toBe(false);
      expect(lines(warn, "scheduled_post_displacement_check_dropped")).toEqual([
        expect.objectContaining({
          postId,
          reason: "expired",
          unpinnedAt,
          dueAt: atMinute(15),
        }),
      ]);
    });
  });
});
