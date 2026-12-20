import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { internalRoutes } from "../../shared/routes";
import { captureUiRoutes } from "./internalUi.testHelpers";
import { registerDeleteGoalRoutes } from "./internalUi.deleteGoal";
import { communityGoalMutationLockKey } from "../core/communityGoalMutation";
import {
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentsKey,
} from "../data/sourcePostDeletion";

const communityUrl = "https://www.reddit.com/r/ExampleSub/";

const hoisted = vi.hoisted(() => ({
  redisValues: new Map<string, string>(),
  redisHashes: new Map<string, Map<string, string>>(),
  redisSortedSets: new Map<string, Map<string, number>>(),
  context: {
    postId: "t3_post",
    subredditName: "ExampleSub",
    userId: "t2_mod",
  },
  reddit: {
    getCurrentSubreddit: vi.fn(),
    getAppUser: vi.fn(),
    getPostById: vi.fn(),
    getPostData: vi.fn(),
    getCurrentUser: vi.fn(),
    getModerators: vi.fn(),
  },
  redis: {
    set: vi.fn(),
    get: vi.fn(),
    del: vi.fn(),
    hGetAll: vi.fn(),
    hGet: vi.fn(),
    hMGet: vi.fn(),
    hSet: vi.fn(),
    hDel: vi.fn(),
    hScan: vi.fn(),
    hLen: vi.fn(),
    zRem: vi.fn(),
    zAdd: vi.fn(),
    expire: vi.fn(),
    watch: vi.fn(),
  },
  getAppSettings: vi.fn(),
  getSubscriberGoalCandidatePostIds: vi.fn(),
  removeSubscriberGoalPost: vi.fn(),
  hasCrosspost: vi.fn(),
  dispatchPostAction: vi.fn(),
  cancelUpdates: vi.fn(),
  untrackPost: vi.fn(),
  deletePost: vi.fn(),
}));

vi.mock("@devvit/web/server", () => ({
  context: hoisted.context,
  reddit: hoisted.reddit,
  redis: hoisted.redis,
}));

vi.mock("../settings", () => ({
  getAppSettings: hoisted.getAppSettings,
}));

vi.mock("../data/subGoalData", () => ({
  autoCreateNextGoalSuccessorsKey: "auto_create_next_goal_v1_successors",
  autoCreateNextGoalQueueKey: "auto_create_next_goal_v1_queue",
  autoCreateNextGoalRetryAttemptsKey: "auto_create_next_goal_v1_retries",
  autoCreateNextGoalExhaustedKey: "auto_create_next_goal_v1_exhausted",
  subscriberGoalsKey: "subscriber_goals",
  subscriberGoalPostFieldSuffixes: ["_goal"],
  postRecentSubscriberSuffix: "_recent_subscriber",
  postRecentSubscriberOrderSuffix: "_recent_subscriber_order_v1",
  postKindSuffix: "_post_kind",
  postHeightSuffix: "_post_height",
  postCompletedTimeSuffix: "_completed_time",
  cancelAutoCreateNextGoal: vi.fn(),
}));

vi.mock("../data/updaterData", () => ({
  cancelUpdates: hoisted.cancelUpdates,
  untrackPost: hoisted.untrackPost,
}));

vi.mock("../data/crosspostData", () => ({
  dispatchPostAction: hoisted.dispatchPostAction,
  hasCrosspost: hoisted.hasCrosspost,
}));

vi.mock("../data/subscriberGoalPostRegistry", () => ({
  removeSubscriberGoalPost: hoisted.removeSubscriberGoalPost,
}));

vi.mock("../data/subscriberGoalCandidates", () => ({
  getSubscriberGoalCandidatePostIds: hoisted.getSubscriberGoalCandidatePostIds,
}));

function createRouteHarness() {
  return captureUiRoutes(registerDeleteGoalRoutes);
}

describe("internalUi deleteGoal routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
    });
    hoisted.reddit.getAppUser.mockResolvedValue({
      username: "subscriber-goal",
    });

    hoisted.redisValues.clear();
    hoisted.redisHashes.clear();
    hoisted.redisSortedSets.clear();
    hoisted.redis.set.mockImplementation(async (key, value, options) => {
      if (options?.nx && hoisted.redisValues.has(key)) return undefined;
      hoisted.redisValues.set(key, value);
      return "OK";
    });
    hoisted.redis.get.mockImplementation(async (key) =>
      hoisted.redisValues.get(key),
    );
    hoisted.redis.del.mockImplementation(async (key) => {
      const existed = hoisted.redisValues.delete(key);
      hoisted.redisHashes.delete(key);
      return existed ? 1 : 0;
    });
    hoisted.redis.hGetAll.mockImplementation(async (key) =>
      Object.fromEntries(hoisted.redisHashes.get(key) ?? []),
    );
    hoisted.redis.hGet.mockImplementation(async (key, field) =>
      hoisted.redisHashes.get(key)?.get(field),
    );
    hoisted.redis.hMGet.mockImplementation(async (key, fields) =>
      fields.map((field: string) => hoisted.redisHashes.get(key)?.get(field)),
    );
    hoisted.redis.hSet.mockImplementation(async (key, fields) => {
      const hash = hoisted.redisHashes.get(key) ?? new Map<string, string>();
      Object.entries(fields as Record<string, string>).forEach(
        ([field, value]) => hash.set(field, value),
      );
      hoisted.redisHashes.set(key, hash);
    });
    hoisted.redis.hDel.mockImplementation(async (key, fields) => {
      const hash = hoisted.redisHashes.get(key);
      for (const field of fields as string[]) hash?.delete(field);
    });
    hoisted.redis.hScan.mockResolvedValue({ cursor: 0, fieldValues: [] });
    hoisted.redis.hLen.mockResolvedValue(0);
    hoisted.redis.zRem.mockResolvedValue(undefined);
    hoisted.redis.zAdd.mockImplementation(async (key, entry) => {
      const sortedSet =
        hoisted.redisSortedSets.get(key) ?? new Map<string, number>();
      sortedSet.set(entry.member, entry.score);
      hoisted.redisSortedSets.set(key, sortedSet);
    });
    hoisted.redis.expire.mockResolvedValue(undefined);
    hoisted.redis.watch.mockImplementation(async () => {
      let queuedDelete: string | undefined;
      const queuedWrites: Array<() => Promise<unknown>> = [];
      let queuedCommand = false;
      const transaction = {
        multi: vi.fn(async () => undefined),
        del: vi.fn(async (key: string) => {
          queuedDelete = key;
          return transaction;
        }),
        set: vi.fn(
          async (
            key: string,
            value: string,
            options?: { nx?: boolean; expiration?: Date },
          ) => {
            queuedWrites.push(() => hoisted.redis.set(key, value, options));
            return transaction;
          },
        ),
        hSet: vi.fn(async (key: string, fields: Record<string, string>) => {
          queuedWrites.push(() => hoisted.redis.hSet(key, fields));
          return transaction;
        }),
        zAdd: vi.fn(
          async (key: string, entry: { member: string; score: number }) => {
            queuedWrites.push(() => hoisted.redis.zAdd(key, entry));
            return transaction;
          },
        ),
        expire: vi.fn(async () => {
          queuedCommand = true;
          return transaction;
        }),
        hDel: vi.fn(async () => {
          queuedCommand = true;
          return transaction;
        }),
        zRem: vi.fn(async () => {
          queuedCommand = true;
          return transaction;
        }),
        exec: vi.fn(async () => {
          if (queuedDelete) hoisted.redisValues.delete(queuedDelete);
          for (const write of queuedWrites) await write();
          return queuedDelete || queuedCommand || queuedWrites.length
            ? [1]
            : [];
        }),
        discard: vi.fn(async () => undefined),
        unwatch: vi.fn(async () => transaction),
      };
      return transaction;
    });
    hoisted.context.subredditName = "ExampleSub";
    hoisted.context.postId = "t3_post";
    hoisted.context.userId = "t2_mod";
    hoisted.reddit.getCurrentUser.mockResolvedValue({
      id: "t2_mod",
      username: "ExampleMod",
    });
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn(async () => [
        {
          id: "t2_mod",
          username: "ExampleMod",
          moderatorInfo: { modPermissions: ["all"] },
        },
      ]),
    });
    hoisted.deletePost.mockResolvedValue(undefined);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_post",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      delete: hoisted.deletePost,
    });
    hoisted.reddit.getPostData.mockResolvedValue(undefined);
    hoisted.dispatchPostAction.mockResolvedValue(undefined);
    hoisted.hasCrosspost.mockResolvedValue(true);
    hoisted.cancelUpdates.mockResolvedValue(undefined);
    hoisted.untrackPost.mockResolvedValue(undefined);
    hoisted.removeSubscriberGoalPost.mockResolvedValue(undefined);
    hoisted.getAppSettings.mockReturnValue({ promoSubreddit: "SubGoal" });
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue(["t3_post"]);
  });

  it("logs Delete a Goal metadata failures instead of leaking an UNKNOWN rejection", async () => {
    hoisted.context.subredditName = undefined as unknown as string;
    hoisted.reddit.getCurrentSubreddit.mockRejectedValue(
      new Error("reddit metadata unavailable"),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("Couldn’t delete this post"),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /"event":"delete_goal_failed".*"phase":"metadata_resolution".*"errorMessage":"reddit metadata unavailable".*"stack":/,
      ),
    );
    errorSpy.mockRestore();
  });

  it.each([
    ["post_lookup", "getPostById"],
    ["reddit_post_delete", "deletePost"],
  ] as const)(
    "logs the failed Delete a Goal %s phase",
    async (phase, mockName) => {
      const mocks = {
        getPostById: hoisted.reddit.getPostById,
        dispatchPostAction: hoisted.dispatchPostAction,
        deletePost: hoisted.deletePost,
        cancelUpdates: hoisted.cancelUpdates,
        untrackPost: hoisted.untrackPost,
        removeSubscriberGoalPost: hoisted.removeSubscriberGoalPost,
      };
      mocks[mockName].mockRejectedValueOnce(new Error(`${phase} unavailable`));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.deleteGoal)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`"phase":"${phase}"`),
      );
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("Reference: delete-goal-"),
      });
      errorSpy.mockRestore();
    },
  );

  it.each([
    ["a lost response", new Error("13 INTERNAL: upstream unavailable")],
    [
      "S10",
      Object.assign(new Error("5 NOT_FOUND: post t3_post has been deleted"), {
        code: 5,
      }),
    ],
  ])(
    "keeps the staged intent due for verification after %s on delete (guard, #347)",
    async (_label, error) => {
      hoisted.deletePost.mockRejectedValueOnce(error);
      vi.spyOn(console, "error").mockImplementation(() => {});
      const json = vi.fn();

      await createRouteHarness().get(internalRoutes.forms.deleteGoal)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );

      const intents = [
        ...(hoisted.redisHashes.get(sourcePostDeletionIntentsKey)?.values() ??
          []),
      ].map((raw) => JSON.parse(raw) as { postId: string; status: string });
      expect(intents).toEqual([
        expect.objectContaining({ postId: "t3_post", status: "verify_source" }),
      ]);
      expect(hoisted.redisSortedSets.get(sourcePostDeletionDueKey)?.size).toBe(
        1,
      );
      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
      expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
      expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
    },
  );

  it("keeps durable cleanup queued when source deletion succeeds but dispatch fails", async () => {
    hoisted.dispatchPostAction.mockRejectedValueOnce(
      new Error("wiki unavailable"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.deletePost).toHaveBeenCalledOnce();
    expect(hoisted.dispatchPostAction).toHaveBeenCalledOnce();
    expect(json).toHaveBeenCalledWith({
      showToast:
        "Post deleted. If it was crossposted, Subscriber Goal will try to remove the copy.",
      navigateTo: communityUrl,
    });
  });

  describe("delete acknowledgement (#379)", () => {
    const storedIntent = () =>
      [
        ...(hoisted.redisHashes.get(sourcePostDeletionIntentsKey)?.values() ??
          []),
      ].map((raw) => JSON.parse(raw) as Record<string, unknown>)[0];
    const submit = async () => {
      const json = vi.fn();
      await createRouteHarness().get(internalRoutes.forms.deleteGoal)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );
      return json;
    };

    it("records the acknowledgement after Reddit accepts the delete", async () => {
      await submit();

      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(storedIntent()).toMatchObject({
        status: "dispatched",
        deleteAcknowledgedAtMs: expect.any(Number),
      });
    });

    it("leaves an unacknowledged attempt when Reddit rejects the delete", async () => {
      hoisted.deletePost.mockRejectedValueOnce(new Error("delete rejected"));
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      await submit();

      const intent = storedIntent();
      expect(intent).toMatchObject({
        status: "verify_source",
        deleteAttemptCount: 1,
      });
      expect(intent).not.toHaveProperty("deleteAcknowledgedAtMs");
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    });

    it("keeps the acknowledgement when the confirmation write fails", async () => {
      const hSet = hoisted.redis.hSet.getMockImplementation();
      hoisted.redis.hSet.mockImplementation(async (key, fields) => {
        const raw = Object.values(fields as Record<string, string>)[0] ?? "";
        if (
          key === sourcePostDeletionIntentsKey &&
          raw.includes('"dispatch_pending"')
        ) {
          throw new Error("confirmation write failed");
        }
        return hSet?.(key, fields);
      });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await submit();

      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(storedIntent()).toMatchObject({
        status: "verify_source",
        deleteAcknowledgedAtMs: expect.any(Number),
      });
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    });

    // #389: a dispatch_pending record written before #380 carries no evidence.
    const seedLegacyPending = (overrides: Record<string, unknown> = {}) => {
      hoisted.redisHashes.set(
        sourcePostDeletionIntentsKey,
        new Map([
          [
            "t5_example:t3_post",
            JSON.stringify({
              id: "t5_example:t3_post",
              postId: "t3_post",
              subredditId: "t5_example",
              subredditName: "ExampleSub",
              status: "dispatch_pending",
              createdAtMs: 1_000,
              updatedAtMs: 1_000,
              nextAttemptMs: 1_000,
              attemptCount: 0,
              deleteAttemptCount: 1,
              lastError: null,
              ...overrides,
            }),
          ],
        ]),
      );
    };

    const livePost = {
      id: "t3_post",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      removedByCategory: undefined,
      delete: hoisted.deletePost,
    };
    const deletedPost = { ...livePost, removedByCategory: "deleted" };

    // Recovery is lookup-only: an earlier delete may have reached Reddit
    // without saving evidence, so the route must never delete again here.
    it("defers a pre-#380 pending record on a live post without deleting", async () => {
      seedLegacyPending();
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const json = await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
      expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
      expect(json).not.toHaveBeenCalledWith(
        expect.objectContaining({ navigateTo: communityUrl }),
      );
      expect(storedIntent()).toMatchObject({
        status: "dispatch_pending",
        attemptCount: 1,
        lastError: "source_still_live",
      });
      expect(storedIntent()).not.toHaveProperty("confirmedBy");
    });

    it("re-reads the post under the lease instead of trusting a stale live snapshot", async () => {
      seedLegacyPending();
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockResolvedValue(deletedPost);

      await submit();

      expect(hoisted.reddit.getPostById.mock.calls.length).toBeGreaterThan(1);
      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).toHaveBeenCalledOnce();
      expect(storedIntent()).toMatchObject({
        status: "dispatched",
        confirmedBy: "reddit_deleted",
      });
    });

    it("defers a pre-#380 pending record when the fresh lookup fails", async () => {
      seedLegacyPending();
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockRejectedValue(new Error("reddit unavailable"));
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
      expect(storedIntent()).toMatchObject({ status: "dispatch_pending" });
      expect(storedIntent()).not.toHaveProperty("confirmedBy");
    });

    it.each([
      {
        label: "a removed post",
        evidence: {},
        lookup: () =>
          Promise.resolve({ ...livePost, removedByCategory: "moderator" }),
      },
      {
        label: "a bare 404",
        evidence: {},
        lookup: () =>
          Promise.reject(
            Object.assign(new Error("Not Found"), { status: 404 }),
          ),
      },
      {
        label: "an invalid persisted confirmation",
        evidence: { confirmedBy: "unverified" },
        lookup: () => Promise.resolve(livePost),
      },
    ])(
      "keeps the old intent pending after $label (#389)",
      async ({ evidence, lookup }) => {
        seedLegacyPending(evidence);
        hoisted.reddit.getPostById
          .mockResolvedValueOnce(livePost)
          .mockImplementation(lookup);

        await submit();

        expect(hoisted.deletePost).not.toHaveBeenCalled();
        expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
        expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
        expect(storedIntent()).toMatchObject({
          status: "dispatch_pending",
          attemptCount: 1,
        });
        expect(storedIntent()?.confirmedBy).not.toBe("reddit_deleted");
      },
    );

    it("stays lookup-only after verification exhausts, on the next submit too", async () => {
      // One attempt short of the cap, so this submit's failed lookup exhausts.
      seedLegacyPending({ attemptCount: 19 });
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await submit();
      expect(storedIntent()).toMatchObject({
        status: "terminal_failed",
        exhaustedFromStatus: "dispatch_pending",
      });

      await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
      expect(storedIntent()).toMatchObject({ status: "terminal_failed" });
    });

    it("dispatches an exhausted pre-#380 record once a fresh lookup shows it deleted", async () => {
      seedLegacyPending({
        status: "terminal_failed",
        exhaustedFromStatus: "dispatch_pending",
        attemptCount: 20,
      });
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockResolvedValue(deletedPost);

      await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).toHaveBeenCalledOnce();
      expect(storedIntent()).toMatchObject({
        status: "dispatched",
        confirmedBy: "reddit_deleted",
      });
    });

    it("treats an exhausted record of unknown origin as lookup-only", async () => {
      // Exhausted before exhaustedFromStatus existed.
      seedLegacyPending({ status: "terminal_failed", attemptCount: 20 });
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    });

    // The pre-#380 worker could save dispatch_pending without counting a delete.
    it("stays lookup-only after a zero-attempt pending record exhausts", async () => {
      seedLegacyPending({ attemptCount: 19, deleteAttemptCount: 0 });
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await submit();
      expect(storedIntent()).toMatchObject({
        status: "terminal_failed",
        exhaustedFromStatus: "dispatch_pending",
        deleteAttemptCount: 0,
      });

      await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    });

    it("treats a zero-attempt exhausted record of unknown origin as lookup-only", async () => {
      seedLegacyPending({
        status: "terminal_failed",
        attemptCount: 20,
        deleteAttemptCount: 0,
      });
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    });

    it("still deletes a live post for a record that exhausted before any delete", async () => {
      seedLegacyPending({
        status: "terminal_failed",
        exhaustedFromStatus: "ready_to_delete",
        attemptCount: 20,
        deleteAttemptCount: 0,
      });
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      vi.spyOn(console, "info").mockImplementation(() => undefined);

      await submit();

      expect(hoisted.deletePost).toHaveBeenCalledOnce();
    });

    it("still deletes a live post for a record that exhausted while verifying", async () => {
      seedLegacyPending({
        status: "terminal_failed",
        exhaustedFromStatus: "verify_source",
        attemptCount: 20,
      });
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      vi.spyOn(console, "info").mockImplementation(() => undefined);

      await submit();

      expect(hoisted.deletePost).toHaveBeenCalledOnce();
    });

    it("dispatches a pre-#380 pending record without deleting when Reddit marks it deleted", async () => {
      seedLegacyPending();
      hoisted.reddit.getPostById.mockResolvedValue(deletedPost);

      await submit();

      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).toHaveBeenCalledOnce();
      expect(storedIntent()).toMatchObject({
        status: "dispatched",
        confirmedBy: "reddit_deleted",
      });
    });
  });

  it("makes no Reddit delete or wiki call when intent persistence is uncertain", async () => {
    hoisted.redis.hSet.mockRejectedValueOnce(new Error("redis uncertain"));
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.deletePost).not.toHaveBeenCalled();
    expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("Couldn’t delete this post"),
    });
  });

  it("deletes once when a background lease is released during the bounded wait", async () => {
    vi.useFakeTimers();
    try {
      hoisted.redisValues.set(communityGoalMutationLockKey, "app-repair");
      const json = vi.fn();
      const request = createRouteHarness().get(
        internalRoutes.forms.deleteGoal,
      )?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );
      await vi.advanceTimersByTimeAsync(750);
      expect(hoisted.deletePost).not.toHaveBeenCalled();
      hoisted.redisValues.delete(communityGoalMutationLockKey);
      await vi.advanceTimersByTimeAsync(500);
      await request;

      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(
        hoisted.redisHashes.get("source_post_deletion_intents_v1")?.size,
      ).toBe(1);
      expect(json).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("Post deleted."),
        navigateTo: communityUrl,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes the final acquire attempt when each retry timer wakes one millisecond late", async () => {
    vi.useFakeTimers();
    const schedule = globalThis.setTimeout;
    const timer = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...args) =>
        schedule(callback, (delay ?? 0) + 1, ...args),
      );
    try {
      hoisted.redisValues.set(communityGoalMutationLockKey, "app-repair");
      const json = vi.fn();
      const request = createRouteHarness().get(
        internalRoutes.forms.deleteGoal,
      )?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );
      await vi.advanceTimersByTimeAsync(3_999);
      expect(hoisted.deletePost).not.toHaveBeenCalled();
      hoisted.redisValues.delete(communityGoalMutationLockKey);
      await vi.advanceTimersByTimeAsync(2);
      await request;
      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("Post deleted."),
        navigateTo: communityUrl,
      });
    } finally {
      timer.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reports a Redis write error at lease acquisition without persisting an intent or deleting", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      hoisted.redis.set.mockRejectedValueOnce(
        new Error("storage quota exceeded"),
      );
      const json = vi.fn();
      await createRouteHarness().get(internalRoutes.forms.deleteGoal)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );
      expect(hoisted.redis.set).toHaveBeenCalledExactlyOnceWith(
        communityGoalMutationLockKey,
        expect.any(String),
        expect.objectContaining({ nx: true }),
      );
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("Couldn’t delete this post"),
      });
      expect(error).toHaveBeenCalledWith(
        expect.stringMatching(
          /"event":"delete_goal_failed".*"phase":"mutation_lease".*"errorMessage":"storage quota exceeded"/,
        ),
      );
      expect(hoisted.redisHashes.has("source_post_deletion_intents_v1")).toBe(
        false,
      );
      expect(hoisted.deletePost).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("reports mutation lease contention without persisting an intent or deleting", async () => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      hoisted.redisValues.set(communityGoalMutationLockKey, "app-repair");
      const json = vi.fn();
      const request = createRouteHarness().get(
        internalRoutes.forms.deleteGoal,
      )?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );
      await vi.advanceTimersByTimeAsync(3_999);
      expect(json).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await request;

      expect(json).toHaveBeenCalledWith({
        showToast:
          "Another Subscriber Goal change is in progress. Try again shortly.",
      });
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(
          /"event":"delete_goal_failed".*"phase":"mutation_lease".*"errorName":"CommunityGoalMutationInProgressError"/,
        ),
      );
      expect(hoisted.redisHashes.has("source_post_deletion_intents_v1")).toBe(
        false,
      );
      expect(hoisted.deletePost).not.toHaveBeenCalled();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    [false, 0],
    [true, 0],
    [true, 250],
  ] as const)(
    "sends one Reddit delete across concurrent submits (uncertain=%s, second submit delay=%d)",
    async (uncertain, secondSubmitDelay) => {
      vi.useFakeTimers();
      try {
        hoisted.deletePost.mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              setTimeout(() => {
                if (uncertain) reject(new Error("delete response unknown"));
                else resolve();
              }, 750);
            }),
        );
        const routes = createRouteHarness();
        const responses = [vi.fn(), vi.fn()];
        const submit = (json: ReturnType<typeof vi.fn>) =>
          routes.get(internalRoutes.forms.deleteGoal)?.(
            { body: { confirm: true } } as Request,
            { json } as unknown as Response,
          );
        const first = submit(responses[0]!);
        if (secondSubmitDelay)
          await vi.advanceTimersByTimeAsync(secondSubmitDelay);
        const second = submit(responses[1]!);
        await vi.advanceTimersByTimeAsync(1_500);
        await Promise.all([first, second]);

        expect(hoisted.deletePost).toHaveBeenCalledOnce();
        expect(hoisted.dispatchPostAction).toHaveBeenCalledTimes(
          uncertain ? 0 : 1,
        );
        // The first submit sent the delete. When it throws, a fresh lookup
        // finds the post still live, so it says it isn’t deleted yet. The second never sent one
        // and cannot know, so it stays cautious.
        const expected = uncertain
          ? ["hasn’t been deleted yet", "confirm whether the post was deleted"]
          : ["Post deleted.", "Post deleted."];
        for (const [index, json] of responses.entries()) {
          expect(json).toHaveBeenCalledWith({
            showToast: expect.stringContaining(expected[index]!),
            ...(uncertain ? {} : { navigateTo: communityUrl }),
          });
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("leaves unreadable prior deletion evidence intact and makes no delete or cleanup call", async () => {
    const id = "t5_example:t3_post";
    const unreadable = JSON.stringify({
      status: "verify_source",
      deleteAttemptCount: 1,
    });
    const intents = new Map([[id, unreadable]]);
    hoisted.redisHashes.set("source_post_deletion_intents_v1", intents);
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.deletePost).not.toHaveBeenCalled();
    expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    expect(intents.get(id)).toBe(unreadable);
    expect(json).toHaveBeenCalledWith({ showToast: expect.any(String) });
    expect(json.mock.calls[0]?.[0]).not.toHaveProperty("navigateTo");
  });

  it("reuses one intent when a fresh authorized submit retries a live source", async () => {
    hoisted.deletePost
      .mockRejectedValueOnce(new Error("delete response unknown"))
      .mockResolvedValueOnce(undefined);
    const routes = createRouteHarness();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json: vi.fn() } as unknown as Response,
    );

    expect(hoisted.deletePost).toHaveBeenCalledTimes(2);
    expect(hoisted.dispatchPostAction).toHaveBeenCalledOnce();
    const intents = hoisted.redisHashes.get("source_post_deletion_intents_v1");
    expect(intents?.size).toBe(1);
    expect(JSON.parse(intents?.values().next().value ?? "{}")).toMatchObject({
      id: "t5_example:t3_post",
      status: "dispatched",
      deleteAttemptCount: 2,
    });
  });

  it("retries a stale verification after an unrelated background lease releases", async () => {
    vi.useFakeTimers();
    try {
      const routes = createRouteHarness();
      const submit = (json: ReturnType<typeof vi.fn>) =>
        routes.get(internalRoutes.forms.deleteGoal)?.(
          { body: { confirm: true } } as Request,
          { json } as unknown as Response,
        );
      hoisted.deletePost.mockRejectedValueOnce(
        new Error("delete response unknown"),
      );
      await submit(vi.fn());
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      hoisted.redisValues.set(communityGoalMutationLockKey, "app-repair");
      const json = vi.fn();
      const retry = submit(json);
      await vi.advanceTimersByTimeAsync(250);
      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      hoisted.redisValues.delete(communityGoalMutationLockKey);
      await vi.advanceTimersByTimeAsync(500);
      await retry;

      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("Post deleted."),
        navigateTo: communityUrl,
      });
      expect(hoisted.deletePost).toHaveBeenCalledTimes(2);
      expect(hoisted.dispatchPostAction).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks deletion after Manage Posts is revoked", async () => {
    hoisted.redisHashes.set(
      "source_post_deletion_intents_v1",
      new Map([
        [
          "t5_example:t3_post",
          JSON.stringify({
            id: "t5_example:t3_post",
            subredditId: "t5_example",
            subredditName: "ExampleSub",
            postId: "t3_post",
            status: "verify_source",
            createdAtMs: 1,
            updatedAtMs: 2,
            nextAttemptMs: 3,
            attemptCount: 0,
            deleteAttemptCount: 1,
            deleteLeaseToken: "held",
          }),
        ],
      ]),
    );
    hoisted.redisValues.set(communityGoalMutationLockKey, "held");
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_post",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      authorName: "subscriber-goal",
      delete: hoisted.deletePost,
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
    });
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn(async () => [
        {
          id: "t2_mod",
          username: "ExampleMod",
          moderatorInfo: { modPermissions: ["flair"] },
        },
      ]),
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("Manage Posts"),
    });
    expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    expect(hoisted.deletePost).not.toHaveBeenCalled();
    expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
    expect(hoisted.redis.get).not.toHaveBeenCalledWith(
      communityGoalMutationLockKey,
    );
    expect(hoisted.redis.set).not.toHaveBeenCalledWith(
      communityGoalMutationLockKey,
      expect.anything(),
      expect.anything(),
    );
  });

  it("rejects deletion for a post outside the trusted current subreddit", async () => {
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_post",
      subredditId: "t5_other",
      subredditName: "OtherSub",
      delete: hoisted.deletePost,
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("couldn’t verify"),
    });
    expect(hoisted.reddit.getPostData).not.toHaveBeenCalled();
    expect(hoisted.reddit.getModerators).not.toHaveBeenCalled();
    expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
    expect(hoisted.deletePost).not.toHaveBeenCalled();
  });

  it("deletes a verified app post when its Redis registration is missing", async () => {
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([]);
    hoisted.hasCrosspost.mockResolvedValue(false);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_post",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      authorName: "subscriber-goal",
      delete: hoisted.deletePost,
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.reddit.getAppUser).toHaveBeenCalledOnce();
    expect(hoisted.deletePost).toHaveBeenCalledOnce();
    expect(json).toHaveBeenCalledExactlyOnceWith({
      showToast: "Post deleted.",
      navigateTo: communityUrl,
    });
  });

  it("rejects another app's post even when it uses a recognized post kind", async () => {
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_post",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      authorName: "another-app",
      delete: hoisted.deletePost,
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      postKind: "subscriber-goal-v1",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("couldn’t verify"),
    });
    expect(hoisted.deletePost).not.toHaveBeenCalled();
  });

  it("rejects malformed custom post metadata without consulting the app user", async () => {
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([]);
    hoisted.reddit.getPostById.mockResolvedValue({
      id: "t3_post",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      authorName: "subscriber-goal",
      delete: hoisted.deletePost,
    });
    hoisted.reddit.getPostData.mockResolvedValue({ postKind: 42 });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.deleteGoal)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("couldn’t verify"),
    });
    expect(hoisted.reddit.getAppUser).not.toHaveBeenCalled();
    expect(hoisted.deletePost).not.toHaveBeenCalled();
  });

  it.each([
    ["update_cancellation", "cancelUpdates"],
    ["post_untracking", "untrackPost"],
    ["registry_cleanup", "removeSubscriberGoalPost"],
  ] as const)(
    "continues Delete a Goal cleanup after a failed %s phase",
    async (phase, mockName) => {
      const mocks = {
        cancelUpdates: hoisted.cancelUpdates,
        untrackPost: hoisted.untrackPost,
        removeSubscriberGoalPost: hoisted.removeSubscriberGoalPost,
      };
      mocks[mockName].mockRejectedValueOnce(new Error(`${phase} unavailable`));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.deleteGoal)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.cancelUpdates).toHaveBeenCalledOnce();
      expect(hoisted.untrackPost).toHaveBeenCalledOnce();
      // #353: the registry entry is removed last and only after every other
      // phase succeeded, so discovery can find and finish the retirement.
      if (mockName === "removeSubscriberGoalPost") {
        expect(hoisted.removeSubscriberGoalPost).toHaveBeenCalledOnce();
      } else {
        expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
      }
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /delete_goal_cleanup_failed.*"phase":"post_retirement"/,
        ),
      );
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringMatching(
          /^Post deleted\. Subscriber Goal couldn’t finish updating its records\. Reference: delete-goal-/,
        ),
        navigateTo: communityUrl,
      });
      errorSpy.mockRestore();
    },
  );

  describe("a delete call that throws (Reddit 504, playtest 2026-12-20)", () => {
    const livePost = {
      id: "t3_post",
      subredditId: "t5_example",
      subredditName: "ExampleSub",
      removedByCategory: undefined,
      delete: hoisted.deletePost,
    };
    const gatewayTimeout = new Error(
      "2 UNKNOWN: grpc invocation failed with status 2; 504 Gateway Timeout",
    );
    const submitDelete = async () => {
      const json = vi.fn();
      await createRouteHarness().get(internalRoutes.forms.deleteGoal)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );
      return json;
    };
    const storedIntent = () =>
      JSON.parse(
        [
          ...(hoisted.redisHashes.get(sourcePostDeletionIntentsKey)?.values() ??
            []),
        ][0]!,
      ) as {
        status: string;
        attemptCount?: number;
        lastError?: string | null;
      };
    const seedVerifyingIntent = (attemptCount: number) => {
      hoisted.redisHashes.set(
        sourcePostDeletionIntentsKey,
        new Map([
          [
            "t5_example:t3_post",
            JSON.stringify({
              id: "t5_example:t3_post",
              postId: "t3_post",
              subredditId: "t5_example",
              subredditName: "ExampleSub",
              status: "verify_source",
              createdAtMs: 1_000,
              updatedAtMs: 1_000,
              nextAttemptMs: 1_000,
              attemptCount,
              deleteAttemptCount: 1,
              lastError: "source_still_live",
            }),
          ],
        ]),
      );
    };

    beforeEach(() => {
      hoisted.deletePost.mockRejectedValue(gatewayTimeout);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    it("says the post isn’t deleted yet when Reddit shows it live afterwards", async () => {
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      const json = await submitDelete();

      expect(json).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringMatching(
          /hasn’t been deleted yet.*Reference: delete-goal-/,
        ),
      });
      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
      expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
      // The check writes nothing: the background retry budget is untouched.
      expect(storedIntent()).toMatchObject({
        status: "verify_source",
        attemptCount: 0,
        lastError: null,
      });
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          /"event":"delete_goal_failed_delete_checked".*"result":"still_live"/,
        ),
      );
    });

    it("finishes and returns to the community when the post was deleted after all", async () => {
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockResolvedValue({ ...livePost, removedByCategory: "deleted" });

      const json = await submitDelete();

      expect(json).toHaveBeenCalledWith({
        showToast: expect.not.stringContaining("Reference"),
        navigateTo: communityUrl,
      });
      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(hoisted.dispatchPostAction).toHaveBeenCalledOnce();
      expect(storedIntent()).toMatchObject({ status: "dispatched" });
    });

    it("keeps the cautious message only when the follow-up lookup fails too", async () => {
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockRejectedValue(new Error("reddit unavailable"));

      const json = await submitDelete();

      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining(
          "confirm whether the post was deleted",
        ),
      });
      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
      expect(storedIntent()).toMatchObject({ status: "verify_source" });
    });

    it.each([0, 250])(
      "sends one delete across overlapping submits at the last background retry (#546 F1, second submit delay=%d)",
      async (secondSubmitDelay) => {
        seedVerifyingIntent(19);
        hoisted.reddit.getPostById.mockResolvedValue(livePost);
        hoisted.deletePost.mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              setTimeout(() => reject(gatewayTimeout), 750);
            }),
        );
        vi.useFakeTimers();
        try {
          const routes = createRouteHarness();
          const responses = [vi.fn(), vi.fn()];
          const submit = (json: ReturnType<typeof vi.fn>) =>
            routes.get(internalRoutes.forms.deleteGoal)?.(
              { body: { confirm: true } } as Request,
              { json } as unknown as Response,
            );
          const first = submit(responses[0]!);
          if (secondSubmitDelay)
            await vi.advanceTimersByTimeAsync(secondSubmitDelay);
          const second = submit(responses[1]!);
          await vi.advanceTimersByTimeAsync(1_500);
          await Promise.all([first, second]);
        } finally {
          vi.useRealTimers();
        }

        expect(hoisted.deletePost).toHaveBeenCalledOnce();
        expect(storedIntent()).toMatchObject({
          status: "verify_source",
          attemptCount: 19,
        });
        expect(
          hoisted.redisSortedSets
            .get(sourcePostDeletionDueKey)
            ?.has("t5_example:t3_post"),
        ).toBe(true);
      },
    );

    it("keeps a failed lookup at the last retry due for the updater (#546 F1)", async () => {
      seedVerifyingIntent(19);
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockRejectedValue(new Error("reddit unavailable"));
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      await submitDelete();

      expect(storedIntent()).toMatchObject({
        status: "verify_source",
        attemptCount: 19,
      });
      expect(
        hoisted.redisSortedSets
          .get(sourcePostDeletionDueKey)
          ?.has("t5_example:t3_post"),
      ).toBe(true);
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          /"event":"delete_goal_failed_delete_checked".*"result":"unknown".*"errorMessage":"reddit unavailable"/,
        ),
      );
    });

    it("retires the goal before marking cleanup dispatched (#546 F2)", async () => {
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockResolvedValue({ ...livePost, removedByCategory: "deleted" });

      await submitDelete();

      expect(hoisted.removeSubscriberGoalPost).toHaveBeenCalledOnce();
      expect(
        hoisted.removeSubscriberGoalPost.mock.invocationCallOrder[0],
      ).toBeLessThan(hoisted.dispatchPostAction.mock.invocationCallOrder[0]!);
    });

    it("leaves cleanup to the updater when retirement fails after a confirmed delete (#546 F2)", async () => {
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockResolvedValue({ ...livePost, removedByCategory: "deleted" });
      hoisted.cancelUpdates.mockRejectedValueOnce(new Error("redis down"));

      const json = await submitDelete();

      expect(hoisted.dispatchPostAction).not.toHaveBeenCalled();
      expect(storedIntent()).toMatchObject({
        status: "dispatch_pending",
        confirmedBy: "reddit_deleted",
      });
      expect(
        hoisted.redisSortedSets
          .get(sourcePostDeletionDueKey)
          ?.has("t5_example:t3_post"),
      ).toBe(true);
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("couldn’t finish updating"),
        navigateTo: communityUrl,
      });
      expect(hoisted.deletePost).toHaveBeenCalledOnce();
    });

    it("leaves retirement alone when the post is still live or the lookup fails", async () => {
      hoisted.reddit.getPostById
        .mockResolvedValueOnce(livePost)
        .mockResolvedValueOnce(livePost)
        .mockResolvedValueOnce(livePost)
        .mockRejectedValue(new Error("reddit unavailable"));

      await submitDelete();
      await submitDelete();

      expect(hoisted.cancelUpdates).not.toHaveBeenCalled();
      expect(hoisted.removeSubscriberGoalPost).not.toHaveBeenCalled();
    });

    it("lets a later submit delete a post that is still up", async () => {
      hoisted.reddit.getPostById.mockResolvedValue(livePost);
      await submitDelete();
      hoisted.deletePost.mockReset();
      hoisted.deletePost.mockResolvedValue(undefined);

      const json = await submitDelete();

      expect(hoisted.deletePost).toHaveBeenCalledOnce();
      expect(json).toHaveBeenCalledWith({
        showToast: expect.any(String),
        navigateTo: communityUrl,
      });
    });
  });
});
