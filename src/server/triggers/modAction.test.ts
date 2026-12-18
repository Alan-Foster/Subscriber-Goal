import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import { diagnosticLines } from "../testing/diagnosticLines";
import { onModAction } from "./modAction";
import { scheduledPostDisplacementKey } from "../data/scheduledPostDisplacementQueue";
import { appAccountRecoveryStateKey } from "../core/appAccountRecovery";
import { getPostUpdateRecheckKey } from "../utils/postStatus";

const hoisted = vi.hoisted(() => {
  const context: { subredditName?: string; subredditId?: string } = {
    subredditName: "ExampleSub",
    subredditId: "t5_example",
  };
  const store: { redis?: FakeRedisImpl } = {};
  return {
    context,
    store,
    reddit: {
      getAppUser: vi.fn(),
      getCurrentSubreddit: vi.fn(),
      getModerators: vi.fn(),
      getPostById: vi.fn(),
      submitPost: vi.fn(),
      sendPrivateMessage: vi.fn(),
      updateWikiPage: vi.fn(),
      modMail: {
        createModInboxConversation: vi.fn(),
      },
    },
    scheduler: {
      runJob: vi.fn(),
      cancelJob: vi.fn(),
      listJobs: vi.fn(),
    },
  };
});

vi.mock("@devvit/web/server", () => ({
  context: hoisted.context,
  reddit: hoisted.reddit,
  scheduler: hoisted.scheduler,
  get redis() {
    return hoisted.store.redis;
  },
}));

let redis: FakeRedisImpl;

beforeEach(() => {
  redis = new FakeRedisImpl();
  hoisted.store.redis = redis;
  hoisted.context.subredditName = "ExampleSub";
  hoisted.context.subredditId = "t5_example";
  vi.clearAllMocks();
  hoisted.reddit.getAppUser.mockResolvedValue({
    id: "t2_app",
    username: "subscriber-goal",
  });
  hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
    id: "t5_example",
    name: "ExampleSub",
    language: "en",
  });
  hoisted.reddit.updateWikiPage.mockResolvedValue(undefined);
  hoisted.scheduler.runJob.mockResolvedValue("job_1");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("onModAction", () => {
  it("logs mod_action_validation_failed and skips when targetPost is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await onModAction({
      action: "unsticky",
      moderator: { name: "human_mod" },
    });

    expect(diagnosticLines(warn, "mod_action_validation_failed")).toHaveLength(
      1,
    );
    expect(hoisted.reddit.getAppUser).not.toHaveBeenCalled();
    expect(await redis.hGetAll(scheduledPostDisplacementKey)).toEqual({});
  });

  it("logs mod_action_context_missing and makes no writes when getAppUser returns undefined", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    hoisted.reddit.getAppUser.mockResolvedValueOnce(undefined);

    await onModAction({
      action: "unsticky",
      moderator: { name: "human_mod" },
      targetPost: { id: "t3_goal1", authorId: "t2_app" },
    });

    expect(diagnosticLines(warn, "mod_action_context_missing")).toHaveLength(1);
    expect(await redis.hGetAll(scheduledPostDisplacementKey)).toEqual({});
  });

  it("records a displacement check for a human unsticky and logs a skip when moderator is missing", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    // Missing moderator logs scheduled_post_displacement_check_skipped and queues nothing.
    await onModAction({
      action: "unsticky",
      targetPost: { id: "t3_goal_nomod", authorId: "t2_app" },
      actionedAt: "2026-12-01T12:00:00.000Z",
    });

    const skips = diagnosticLines(
      info,
      "scheduled_post_displacement_check_skipped",
    );
    expect(skips).toHaveLength(1);
    expect(skips[0]?.reason).toBe("moderator_missing");
    expect(
      await redis.hGet(scheduledPostDisplacementKey, "t3_goal_nomod"),
    ).toBeUndefined();

    // Human moderator queues the displacement check in Redis.
    await onModAction({
      action: "unsticky",
      moderator: { name: "human_mod" },
      targetPost: { id: "t3_goal_human", authorId: "t2_app" },
      actionedAt: "2026-12-01T12:05:00.000Z",
    });

    const stored = await redis.hGet(
      scheduledPostDisplacementKey,
      "t3_goal_human",
    );
    expect(stored).toBeDefined();
    expect(Number(stored)).toBe(Date.parse("2026-12-01T12:05:00.000Z"));
  });

  it("ignores self-unsticky by the app account and unsticky on another author's post", async () => {
    await onModAction({
      action: "unsticky",
      moderator: { name: "subscriber-goal" },
      targetPost: { id: "t3_self", authorId: "t2_app" },
    });
    await onModAction({
      action: "unsticky",
      moderator: { name: "human_mod" },
      targetPost: { id: "t3_other", authorId: "t2_someone_else" },
    });

    expect(await redis.hGetAll(scheduledPostDisplacementKey)).toEqual({});
  });

  it("resumes a paused goal update on approvelink for an app post and leaves non-app posts paused", async () => {
    const appPostId = "t3_app_paused";
    const otherPostId = "t3_other_paused";
    await redis.set(
      getPostUpdateRecheckKey(appPostId),
      String(Date.now() + 60_000),
    );
    await redis.set(
      `post_update_failures_v1:${appPostId}`,
      JSON.stringify({ count: 2, firstFailedMs: Date.now() - 60_000 }),
    );
    await redis.set(
      getPostUpdateRecheckKey(otherPostId),
      String(Date.now() + 60_000),
    );

    await onModAction({
      action: "approvelink",
      moderator: { name: "human_mod" },
      targetPost: { id: otherPostId, authorId: "t2_someone_else" },
    });
    expect(await redis.get(getPostUpdateRecheckKey(otherPostId))).toBeDefined();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    await onModAction({
      action: "approvelink",
      moderator: { name: "human_mod" },
      targetPost: { id: appPostId, authorId: "t2_app" },
    });
    expect(await redis.get(getPostUpdateRecheckKey(appPostId))).toBeUndefined();
    expect(
      diagnosticLines(info, "subscriber_goal_update_resumed"),
    ).toHaveLength(1);
    expect(hoisted.reddit.updateWikiPage).toHaveBeenCalledTimes(1);

    // If Redis fails while clearing the recheck, approvelink logs the warning and still dispatches.
    vi.spyOn(redis, "del").mockRejectedValueOnce(new Error("redis_del_failed"));
    await onModAction({
      action: "approvelink",
      moderator: { name: "human_mod" },
      targetPost: { id: "t3_app_err", authorId: "t2_app" },
    });
    expect(
      diagnosticLines(warn, "subscriber_goal_update_recheck_clear_failed"),
    ).toHaveLength(1);
    expect(hoisted.reddit.updateWikiPage).toHaveBeenCalledTimes(2);
  });

  it("routes app-account removemoderator into recovery and propagates Redis errors", async () => {
    await onModAction({
      action: "removemoderator",
      moderator: { name: "human_mod" },
      targetUser: { name: "u/subscriber-goal" },
      actionedAt: "2026-12-01T12:10:00.000Z",
    });

    const recoveryState = await redis.hGetAll(appAccountRecoveryStateKey);
    expect(recoveryState.reason).toBe("removal");
    expect(hoisted.scheduler.runJob).toHaveBeenCalled();

    // Redis lookup failure on health action must reject rather than silently swallow.
    vi.spyOn(redis, "hGet").mockRejectedValueOnce(new Error("redis_down"));
    await expect(
      onModAction({
        action: "removemoderator",
        moderator: { name: "human_mod" },
        targetUser: { name: "subscriber-goal" },
      }),
    ).rejects.toThrow("redis_down");
  });
});
