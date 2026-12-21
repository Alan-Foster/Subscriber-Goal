import { communityGoalMutationLockKey } from "./communityGoalMutation";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultAppSettings } from "../settings";
import { highlightManagementStateKey } from "../data/highlightManagement";
import { watchTestHash, watchTestString } from "../testing/testHashWatch";
import { diagnosticLines } from "../testing/diagnosticLines";

const hoisted = vi.hoisted(() => ({
  reddit: {
    getCurrentSubreddit: vi.fn(),
    getAppUser: vi.fn(),
    getPostById: vi.fn(),
    getNewPosts: vi.fn(),
    getPostData: vi.fn(),
    getCurrentUser: vi.fn(),
    getModerators: vi.fn(),
  },
  getModPermissionsForSubreddit: vi.fn(),
  redisValues: new Map<string, string>(),
  redisHashes: new Map<string, Map<string, string>>(),
  state: {
    failCompleteWrite: false,
    failPostSubmittedWrite: false,
    commitPostSubmittedBeforeThrow: false,
    failSubmissionUnknownWrites: 0,
    failReservationWrites: 0,
    failSubmittingWrite: false,
  },
  highlightedIds: new Set<string>(),
  redis: {
    watch: async (key: string) =>
      hoisted.redisValues.has(key)
        ? watchTestString(hoisted.redis, key)
        : watchTestHash(hoisted.redis, key),
    set: vi.fn(
      async (key: string, value: string, options?: { nx?: boolean }) => {
        if (options?.nx && hoisted.redisValues.has(key)) return;
        hoisted.redisValues.set(key, value);
      },
    ),
    get: vi.fn(async (key: string) => hoisted.redisValues.get(key)),
    del: vi.fn(async (key: string) => {
      hoisted.redisValues.delete(key);
      hoisted.redisHashes.delete(key);
    }),
    hDel: vi.fn(async (key: string, fields: string[]) => {
      for (const field of fields) hoisted.redisHashes.get(key)?.delete(field);
    }),
    hGetAll: vi.fn(async (key: string) =>
      Object.fromEntries(hoisted.redisHashes.get(key) ?? []),
    ),
    hSet: vi.fn(async (key: string, fields: Record<string, string>) => {
      const commit = () => {
        const hash = hoisted.redisHashes.get(key) ?? new Map<string, string>();
        Object.entries(fields).forEach(([field, value]) =>
          hash.set(field, value),
        );
        hoisted.redisHashes.set(key, hash);
      };
      if (fields.status === "submitting" && hoisted.state.failSubmittingWrite) {
        hoisted.state.failSubmittingWrite = false;
        throw new Error("submitting write failed");
      }
      if (
        fields.status === "submission_unknown" &&
        hoisted.state.failSubmissionUnknownWrites > 0
      ) {
        hoisted.state.failSubmissionUnknownWrites -= 1;
        throw new Error("ambiguity write failed");
      }
      if (
        fields.status === undefined &&
        fields.reconciliationAttempts !== undefined &&
        hoisted.state.failReservationWrites > 0
      ) {
        hoisted.state.failReservationWrites -= 1;
        throw new Error("reservation write failed");
      }
      if (
        fields.status === "post_submitted" &&
        hoisted.state.failPostSubmittedWrite
      ) {
        hoisted.state.failPostSubmittedWrite = false;
        if (hoisted.state.commitPostSubmittedBeforeThrow) commit();
        throw new Error("post ID write failed");
      }
      if (fields.status === "complete" && hoisted.state.failCompleteWrite) {
        hoisted.state.failCompleteWrite = false;
        throw new Error("final operation write failed");
      }
      commit();
    }),
    hGet: vi.fn(async (key: string, field: string) =>
      hoisted.redisHashes.get(key)?.get(field),
    ),
    expire: vi.fn(),
    expireTime: vi.fn(async () => -1),
    hMGet: vi.fn(async (key: string, fields: string[]) => {
      const hash = hoisted.redisHashes.get(key);
      return fields.map((field) => hash?.get(field));
    }),
  },
  createGoalPost: vi.fn(),
  registerNewSubGoalPost: vi.fn(),
  registerNewSubscribeOnlyPost: vi.fn(),
  registerNewCtaOnlyPost: vi.fn(),
  getSubredditDisplayNameForPost: vi.fn(),
  setSubredditDisplayNameForPost: vi.fn(),
  setSavedSubredditDisplayName: vi.fn(),
  cancelAllAutoCreateNextGoals: vi.fn(),
  cancelAutoCreateNextGoal: vi.fn(),
  getTrackedPosts: vi.fn(),
  getQueuedUpdates: vi.fn(),
  queueUpdate: vi.fn(),
  getSubscriberGoalCandidatePostIds: vi.fn(),
  ensureSubscriberGoalPostFlair: vi.fn(),
  checkAppAccountHealth: vi.fn(),
  applyGoalPostFrameStyle: vi.fn(),
  isSubredditBlacklisted: vi.fn(),
}));

vi.mock("./post", () => ({
  applyGoalPostFrameStyle: hoisted.applyGoalPostFrameStyle,
  createGoalPost: hoisted.createGoalPost,
}));

vi.mock("../data/subGoalData", () => ({
  autoCreateNextGoalSuccessorsKey: "auto_create_next_goal_v1_successors",
  subscriberGoalsKey: "subscriber_goals",
  postKindSuffix: "_post_kind",
  postHeightSuffix: "_post_height",
  postCompletedTimeSuffix: "_completed_time",
  cancelAllAutoCreateNextGoals: hoisted.cancelAllAutoCreateNextGoals,
  cancelAutoCreateNextGoal: hoisted.cancelAutoCreateNextGoal,
  registerNewSubGoalPost: hoisted.registerNewSubGoalPost,
  registerNewSubscribeOnlyPost: hoisted.registerNewSubscribeOnlyPost,
  registerNewCtaOnlyPost: hoisted.registerNewCtaOnlyPost,
  getSubredditDisplayNameForPost: hoisted.getSubredditDisplayNameForPost,
  setSubredditDisplayNameForPost: hoisted.setSubredditDisplayNameForPost,
}));

vi.mock("../data/subredditDisplayNameData", () => ({
  setSavedSubredditDisplayName: hoisted.setSavedSubredditDisplayName,
}));

vi.mock("../data/updaterData", () => ({
  getQueuedUpdates: hoisted.getQueuedUpdates,
  getTrackedPosts: hoisted.getTrackedPosts,
  queueUpdate: hoisted.queueUpdate,
}));

vi.mock("../data/subscriberGoalCandidates", () => ({
  getSubscriberGoalCandidatePostIds: hoisted.getSubscriberGoalCandidatePostIds,
}));

vi.mock("./subscriberGoalPostFlair", () => ({
  ensureSubscriberGoalPostFlair: hoisted.ensureSubscriberGoalPostFlair,
}));

vi.mock("./appAccountHealth", () => ({
  checkAppAccountHealth: hoisted.checkAppAccountHealth,
}));

vi.mock("../utils/subredditBlacklist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/subredditBlacklist")>()),
  isSubredditBlacklisted: hoisted.isSubredditBlacklisted,
  getSubredditBlacklistStatus: async (...args: unknown[]) =>
    (await (hoisted.isSubredditBlacklisted as (...a: unknown[]) => unknown)(
      ...args,
    ))
      ? "blacklisted"
      : "allowed",
}));

import {
  createSubscriberGoal,
  recoverSubscriberGoalCreation,
  subscriberGoalCreationOperationRetentionSeconds,
  terminalAutomaticCreationRetentionSeconds,
} from "./createSubscriberGoal";
import {
  budgetedCreationStepBlocker,
  canStartBudgetedCreationStep,
  goalCreationFinishReserveMs,
  goalCreationRequestBudgetMs,
  SubscriberGoalCreationOutcomeUnknownError,
  submissionReconciliationDelayMs,
} from "./subscriberGoalCreationModel";

const createPost = ({
  highlight,
  isHighlighted,
}: {
  highlight?: ReturnType<typeof vi.fn>;
  isHighlighted?: ReturnType<typeof vi.fn>;
} = {}) => ({
  id: "t3_newpost",
  title: "Welcome!",
  subredditId: "t5_example",
  subredditName: "ExampleSub",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  approve: vi.fn(),
  highlight:
    highlight ??
    vi.fn(async () => {
      hoisted.highlightedIds.add("t3_newpost");
    }),
  isHighlighted:
    isHighlighted ??
    vi.fn(async () => hoisted.highlightedIds.has("t3_newpost")),
});

const createGoal = (
  options: Partial<Parameters<typeof createSubscriberGoal>[0]["options"]> = {},
) =>
  createSubscriberGoal({
    reddit: hoisted.reddit as never,
    redis: hoisted.redis as never,
    appSettings: defaultAppSettings,
    options: {
      title: "Welcome!",
      ...(options.postHeight === "tiny" || options.postHeight === "cta"
        ? {}
        : { goal: 200 }),
      subredditDisplayName: "ExampleSub",
      crosspost: false,
      colorTheme: "red",
      postHeight: "regular",
      autoCreateNextGoal: true,
      language: "en",
      cancelPendingAutoCreateGoals: true,
      ...options,
    },
  });

const noRetryHighlightVerification = {
  highlightVerification: { maxWaitMs: 0, intervalMs: 1 },
};

describe("createSubscriberGoal highlight handling", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.redisValues.clear();
    hoisted.redisHashes.clear();
    hoisted.state.failCompleteWrite = false;
    hoisted.state.failPostSubmittedWrite = false;
    hoisted.state.commitPostSubmittedBeforeThrow = false;
    hoisted.state.failSubmissionUnknownWrites = 0;
    hoisted.state.failReservationWrites = 0;
    hoisted.state.failSubmittingWrite = false;
    hoisted.highlightedIds.clear();
    hoisted.redis.expire.mockResolvedValue(undefined);
    hoisted.redis.expireTime.mockResolvedValue(-1);
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      nsfw: false,
      getHighlightedPosts: vi.fn(async () =>
        [...hoisted.highlightedIds].map((postId) => ({ postId })),
      ),
      reorderHighlightedPosts: vi.fn(async (postIds: string[]) => {
        hoisted.highlightedIds.clear();
        postIds.forEach((postId) => hoisted.highlightedIds.add(postId));
      }),
    });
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
    hoisted.isSubredditBlacklisted.mockResolvedValue(false);
    hoisted.reddit.getAppUser.mockResolvedValue({
      username: "subscriber-goal",
      getModPermissionsForSubreddit: hoisted.getModPermissionsForSubreddit,
    });
    hoisted.checkAppAccountHealth.mockImplementation(async () => {
      try {
        const appUser = await hoisted.reddit.getAppUser();
        const permissions =
          await appUser.getModPermissionsForSubreddit("ExampleSub");
        return {
          status:
            permissions.includes("all") || permissions.includes("posts")
              ? "healthy"
              : "unhealthy",
          healthy: permissions.includes("all") || permissions.includes("posts"),
          appUsername: appUser.username,
          permissions,
          notification: "not_needed",
        };
      } catch {
        return {
          status: "unknown",
          healthy: false,
          permissions: [],
          notification: "failed",
        };
      }
    });
    hoisted.getModPermissionsForSubreddit.mockResolvedValue(["all"]);
    hoisted.registerNewSubGoalPost.mockResolvedValue({ status: "skipped" });
    hoisted.registerNewSubscribeOnlyPost.mockResolvedValue({
      status: "skipped",
    });
    hoisted.registerNewCtaOnlyPost.mockResolvedValue({ status: "skipped" });
    hoisted.applyGoalPostFrameStyle.mockResolvedValue(undefined);
    hoisted.getTrackedPosts.mockResolvedValue([]);
    hoisted.getQueuedUpdates.mockResolvedValue([]);
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([]);
    hoisted.ensureSubscriberGoalPostFlair.mockResolvedValue({
      id: "flair_subgoal",
    });
    hoisted.reddit.getPostById.mockResolvedValue(undefined);
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => []),
    });
    hoisted.reddit.getPostData.mockResolvedValue(undefined);
  });

  it.each(["regular", "tiny"] as const)(
    "blocks blacklisted %s posts before creation side effects",
    async (postHeight) => {
      hoisted.isSubredditBlacklisted.mockResolvedValue(true);

      await expect(createGoal({ postHeight })).rejects.toMatchObject({
        name: "ProhibitedSubredditError",
        message: "This content is prohibited",
      });

      expect(hoisted.reddit.getAppUser).not.toHaveBeenCalled();
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
      expect(hoisted.registerNewSubscribeOnlyPost).not.toHaveBeenCalled();
    },
  );

  it("lets automated creation through when the blacklist allows the subreddit (#344)", async () => {
    hoisted.createGoalPost.mockResolvedValue(createPost());

    await expect(
      createGoal({ automaticPermissionCheck: true }),
    ).resolves.toMatchObject({ outcome: "created" });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it("returns highlighted when highlight succeeds and verification confirms the post is stickied", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal();

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      snapshot: {
        target: 200,
        colorTheme: "red",
        headerText: null,
        afterSubscribeAction: { type: "disabled" },
        afterSubscribePreset: null,
      },
      flairId: "flair_subgoal",
    });
    expect(post.approve).toHaveBeenCalled();
    expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalledWith(
      post,
      "regular",
    );
    expect(post.highlight).toHaveBeenCalledTimes(1);
    expect(post.highlight).toHaveBeenCalledWith();
    expect(post.isHighlighted).toHaveBeenCalledWith();
    expect(result.post).toBe(post);
    expect(result.flairResult).toEqual({
      status: "applied",
      flairId: "flair_subgoal",
    });
    expect(result.highlightResult).toMatchObject({
      status: "highlighted",
      verifiedHighlighted: true,
    });
  });

  it("fails before creation side effects when the app lacks Manage Posts permission", async () => {
    hoisted.getModPermissionsForSubreddit.mockResolvedValue(["flair"]);

    await expect(createGoal()).rejects.toMatchObject({
      name: "SubscriberGoalModeratorPermissionError",
      message:
        "Give u/subscriber-goal Manage Posts permission in r/ExampleSub, then try again.",
    });

    expect(hoisted.ensureSubscriberGoalPostFlair).not.toHaveBeenCalled();
    expect(hoisted.getSubscriberGoalCandidatePostIds).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
  });

  // #348 (R-S7-01): a moderator's create form waits briefly on a busy
  // community lease, like Delete; automatic creation defers at once.
  it.each([
    ["released during the wait", true],
    ["still held after the wait", false],
  ])(
    "waits up to 4 s for a manual creation when the lease is %s (#348)",
    async (_label, released) => {
      vi.useFakeTimers();
      try {
        hoisted.redisValues.set(communityGoalMutationLockKey, "posts-updater");
        hoisted.reddit.getModerators.mockReturnValue({
          all: vi.fn(async () => []),
        });
        const request = createGoal({
          operationId: "manual-v2:t5_example:t2_mod:busy",
          manualActorUserId: "t2_mod",
        });
        const settled = request.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(750);
        if (released) hoisted.redisValues.delete(communityGoalMutationLockKey);
        await vi.advanceTimersByTimeAsync(4_000);
        const error = (await settled) as { name?: string };

        // Past the lease, the revoked actor is rejected; still busy, it defers.
        expect(error.name).toBe(
          released
            ? "SubscriberGoalActorAuthorizationError"
            : "SubscriberGoalCreationInProgressError",
        );
        expect(hoisted.createGoalPost).not.toHaveBeenCalled();
        if (!released) {
          expect(hoisted.redisValues.get(communityGoalMutationLockKey)).toBe(
            "posts-updater",
          );
          expect(hoisted.redisHashes.size).toBe(0);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("defers an automatic creation on a busy lease without waiting (#348)", async () => {
    hoisted.redisValues.set(communityGoalMutationLockKey, "posts-updater");
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      await expect(
        createGoal({ operationId: "auto:t3_source" }),
      ).rejects.toMatchObject({
        name: "SubscriberGoalCreationInProgressError",
      });
      expect(timer).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
  });

  it("revalidates a manual actor after acquiring the operation lock", async () => {
    const order: string[] = [];
    hoisted.redis.set.mockImplementation(async (key: string, value: string) => {
      order.push(key.endsWith(":lock") ? "operation-lock" : "community-lock");
      hoisted.redisValues.set(key, value);
    });
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn(async () => {
        order.push("actor-lookup");
        return [];
      }),
    });

    await expect(
      createGoal({
        operationId: "manual-v2:t5_example:t2_mod:revoked",
        manualActorUserId: "t2_mod",
      }),
    ).rejects.toMatchObject({ name: "SubscriberGoalActorAuthorizationError" });

    expect(order.indexOf("actor-lookup")).toBeGreaterThan(
      order.indexOf("operation-lock"),
    );
    expect(hoisted.redisHashes.size).toBe(0);
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
  });

  it.each([
    "moderator",
    "automod_filtered",
    "reddit",
    "community_ops",
    "unknown_remover",
  ])(
    "resumes the same %s-removed submitted post without a duplicate",
    async (category) => {
      const operationId = "auto-next:t3_source";
      const operationKey = `subscriber_goal_creation_v1:${operationId}`;
      const post = {
        ...createPost(),
        removedByCategory: category as string | undefined,
      };
      hoisted.redisHashes.set(
        operationKey,
        new Map([
          ["status", "post_submitted"],
          ["postId", post.id],
          ["submissionMarker", "marker"],
        ]),
      );
      hoisted.reddit.getPostById.mockResolvedValue(post);
      for (let attempt = 0; attempt < 4; attempt++) {
        await expect(
          createGoal({ operationId, automaticPermissionCheck: true }),
        ).rejects.toMatchObject({
          name: "PostTemporarilyUnavailableError",
          postId: post.id,
        });
        expect(hoisted.redisHashes.get(operationKey)?.get("postId")).toBe(
          post.id,
        );
        expect(
          hoisted.redisHashes.get(operationKey)?.get("submissionMarker"),
        ).toBe("marker");
      }
      expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
      expect(hoisted.ensureSubscriberGoalPostFlair).not.toHaveBeenCalled();
      expect(post.highlight).not.toHaveBeenCalled();
      expect(
        hoisted.redisValues.has(`retired_subscriber_goal_v1:${post.id}`),
      ).toBe(false);
      post.removedByCategory = undefined;
      await expect(
        createGoal({ operationId, automaticPermissionCheck: true }),
      ).resolves.toMatchObject({ post: { id: post.id } });
      expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    },
  );

  it("does not replace a known post when Reddit returns no object without confirming deletion", async () => {
    const operationId = "auto-next:t3_noobject";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "post_submitted"],
        ["postId", "t3_known"],
        ["submissionMarker", "marker"],
      ]),
    );
    hoisted.reddit.getPostById.mockResolvedValue(undefined);
    await expect(
      createGoal({ operationId, automaticPermissionCheck: true }),
    ).rejects.toMatchObject({
      name: "PostTemporarilyUnavailableError",
      postId: "t3_known",
    });
    expect(hoisted.redisHashes.get(operationKey)?.get("postId")).toBe(
      "t3_known",
    );
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it.each(
    ["post_submitted", "complete"].flatMap((status) =>
      [
        ["404", { status: 404 }],
        [
          "S10",
          Object.assign(
            new Error("5 NOT_FOUND: post t3_terminal has been deleted"),
            {
              code: 5,
            },
          ),
        ],
      ].map(([shape, error]) => ({ status, shape, error })),
    ),
  )(
    "keeps a $status operation on an unconfirmed $shape miss (D13, #346)",
    async ({ status, error }) => {
      const retirement = await import("./postRetirement");
      const retire = vi
        .spyOn(retirement, "retireSubscriberGoalPost")
        .mockResolvedValue(undefined);
      try {
        const operationId = "auto-next:t3_terminal";
        const operationKey = `subscriber_goal_creation_v1:${operationId}`;
        hoisted.redisHashes.set(
          operationKey,
          new Map([
            ["status", status],
            ["postId", "t3_terminal"],
            ["submissionMarker", "marker"],
          ]),
        );
        hoisted.reddit.getPostById.mockRejectedValue(error);
        await expect(
          createGoal({ operationId, automaticPermissionCheck: true }),
        ).rejects.toMatchObject({
          name: "PostTemporarilyUnavailableError",
          postId: "t3_terminal",
        });
        expect(retire).not.toHaveBeenCalled();
        // A post_submitted retry claims the operation first; either way it
        // stays resumable, never retired.
        expect(hoisted.redisHashes.get(operationKey)?.get("status")).not.toBe(
          "retired",
        );
        expect(hoisted.redisHashes.get(operationKey)?.get("postId")).toBe(
          "t3_terminal",
        );
        expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      } finally {
        retire.mockRestore();
      }
    },
  );

  it.each(
    ["post_submitted", "complete"].flatMap((status) =>
      ["deleted", "author", "404", "410"].map((category) => ({
        status,
        category,
      })),
    ),
  )(
    "still retires a $status operation on $category without submitting a replacement",
    async ({ status, category }) => {
      const retirement = await import("./postRetirement");
      const retire = vi
        .spyOn(retirement, "retireSubscriberGoalPost")
        .mockResolvedValue(undefined);
      try {
        const operationId = "auto-next:t3_terminal";
        const operationKey = `subscriber_goal_creation_v1:${operationId}`;
        const post = { ...createPost(), removedByCategory: category };
        hoisted.redisHashes.set(
          operationKey,
          new Map([
            ["status", status],
            ["postId", post.id],
            ["submissionMarker", "marker"],
          ]),
        );
        if (category === "404" || category === "410") {
          // D13 (#346): the miss retires only after a fresh read confirms it.
          hoisted.reddit.getPostById
            .mockRejectedValueOnce({ status: Number(category) })
            .mockResolvedValueOnce({ ...post, removedByCategory: "deleted" });
        } else {
          hoisted.reddit.getPostById.mockResolvedValue(post);
        }
        await expect(
          createGoal({ operationId, automaticPermissionCheck: true }),
        ).resolves.toMatchObject({ outcome: "retired", post: { id: post.id } });
        expect(retire).toHaveBeenCalledWith(
          hoisted.redis,
          post.id,
          category === "404" || category === "410"
            ? "creation_retry_removed:deleted"
            : `creation_retry_removed:${category}`,
        );
        expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
          "retired",
        );
        expect(hoisted.createGoalPost).not.toHaveBeenCalled();
        expect(post.approve).not.toHaveBeenCalled();
        expect(post.highlight).not.toHaveBeenCalled();
      } finally {
        retire.mockRestore();
      }
    },
  );

  it("preserves an incomplete manual operation on transient lookup failure and resumes once", async () => {
    const operationId = "manual-v2:t5_example:t2_mod:resume";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    const post = createPost();
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "post_submitted"],
        ["postId", post.id],
        ["actorUserId", "t2_mod"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
        ["submissionMarker", "marker"],
      ]),
    );
    hoisted.reddit.getPostById.mockResolvedValue(post);
    hoisted.reddit.getModerators
      .mockReturnValueOnce({
        all: vi.fn().mockRejectedValue(new Error("temporary")),
      })
      .mockReturnValueOnce({
        all: vi.fn(async () => [
          {
            id: "t2_mod",
            username: "ExampleMod",
            moderatorInfo: { modPermissions: ["posts"] },
          },
        ]),
      });

    await expect(
      createGoal({ operationId, manualActorUserId: "t2_mod" }),
    ).rejects.toThrow("try again shortly");
    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "post_submitted",
    );
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();

    await expect(
      createGoal({ operationId, manualActorUserId: "t2_mod" }),
    ).resolves.toMatchObject({ post: { id: post.id } });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
  });

  it("returns completed recovery only to its original actor and subreddit without writes", async () => {
    const operationId = "manual-v2:t5_example:t2_mod:completed";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    const post = createPost();
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "complete"],
        ["postId", post.id],
        ["actorUserId", "t2_mod"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
        ["crosspostDispatchResult", JSON.stringify({ status: "skipped" })],
        [
          "highlightResult",
          JSON.stringify({
            status: "highlighted",
            verifiedHighlighted: true,
            failureCategory: "reorder",
            errorMessage: "The goal was not first.",
            reorderOutcome: "failed",
            issues: [
              { category: "reorder", message: "The goal was not first." },
            ],
          }),
        ],
        ["flairResult", JSON.stringify({ status: "applied", flairId: "f" })],
      ]),
    );
    hoisted.reddit.getPostById.mockResolvedValue(post);
    const writesBefore = hoisted.redis.hSet.mock.calls.length;

    await expect(
      recoverSubscriberGoalCreation({
        reddit: hoisted.reddit as never,
        redis: hoisted.redis as never,
        operationId,
        actorUserId: "t2_mod",
        subredditId: "t5_example",
        subredditName: "ExampleSub",
      }),
    ).resolves.toMatchObject({
      status: "complete",
      result: {
        post,
        highlightResult: { verifiedHighlighted: true, issues: [] },
      },
    });
    await expect(
      recoverSubscriberGoalCreation({
        reddit: hoisted.reddit as never,
        redis: hoisted.redis as never,
        operationId,
        actorUserId: "t2_other",
        subredditId: "t5_example",
        subredditName: "ExampleSub",
      }),
    ).resolves.toEqual({ status: "missing" });
    await expect(
      recoverSubscriberGoalCreation({
        reddit: hoisted.reddit as never,
        redis: hoisted.redis as never,
        operationId,
        actorUserId: "t2_mod",
        subredditId: "t5_other",
        subredditName: "OtherSub",
      }),
    ).resolves.toEqual({ status: "missing" });
    hoisted.reddit.getPostById.mockResolvedValue({
      ...post,
      subredditId: "t5_other",
      subredditName: "OtherSub",
    });
    await expect(
      recoverSubscriberGoalCreation({
        reddit: hoisted.reddit as never,
        redis: hoisted.redis as never,
        operationId,
        actorUserId: "t2_mod",
        subredditId: "t5_example",
        subredditName: "ExampleSub",
      }),
    ).resolves.toEqual({ status: "missing" });
    await expect(
      createGoal({ operationId, manualActorUserId: "t2_mod" }),
    ).rejects.toMatchObject({ name: "SubscriberGoalActorAuthorizationError" });
    expect(hoisted.redis.hSet).toHaveBeenCalledTimes(writesBefore);
  });

  it.each([
    ["an invalid status", '{"status":"unknown"}'],
    ["an invalid error message", '{"status":"failed","errorMessage":5}'],
    ["invalid JSON", "{invalid"],
  ])(
    "reports unknown when completed crosspost metadata has %s",
    async (_label, crosspostDispatchResult) => {
      const operationId = "manual:corrupt-crosspost";
      const post = createPost();
      const stored = new Map([
        ["status", "complete"],
        ["postId", post.id],
        ["crosspostDispatchResult", crosspostDispatchResult],
        [
          "highlightResult",
          '{"status":"highlighted","verifiedHighlighted":true}',
        ],
      ]);
      hoisted.redisHashes.set(
        `subscriber_goal_creation_v1:${operationId}`,
        stored,
      );
      hoisted.reddit.getPostById.mockResolvedValue(post);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(
          recoverSubscriberGoalCreation({
            reddit: hoisted.reddit as never,
            redis: hoisted.redis as never,
            operationId,
          }),
        ).resolves.toEqual({ status: "unknown" });
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('"event":"persisted_json_invalid"'),
        );
        warn.mockClear();
        await expect(createGoal({ operationId })).rejects.toMatchObject({
          name: "SubscriberGoalCreationOutcomeUnknownError",
        });
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('"event":"persisted_json_invalid"'),
        );
        expect(hoisted.redis.hSet).not.toHaveBeenCalled();
        expect(hoisted.createGoalPost).not.toHaveBeenCalled();
        expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([
    ["a missing flair ID", '{"status":"applied"}'],
    [
      "an unrecognized omission reason",
      '{"status":"omitted","reason":"invalid"}',
    ],
    ["invalid JSON", "{invalid"],
  ])(
    "recovers a completed post with unknown flair for %s",
    async (_label, flairResult) => {
      const operationId = "manual:corrupt-flair";
      const post = createPost();
      hoisted.redisHashes.set(
        `subscriber_goal_creation_v1:${operationId}`,
        new Map([
          ["status", "complete"],
          ["postId", post.id],
          ["crosspostDispatchResult", '{"status":"skipped"}'],
          [
            "highlightResult",
            '{"status":"highlighted","verifiedHighlighted":true}',
          ],
          ["flairResult", flairResult],
        ]),
      );
      hoisted.reddit.getPostById.mockResolvedValue(post);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(
          recoverSubscriberGoalCreation({
            reddit: hoisted.reddit as never,
            redis: hoisted.redis as never,
            operationId,
          }),
        ).resolves.toMatchObject({
          status: "complete",
          result: {
            post: { id: post.id },
            crosspostDispatchResult: { status: "skipped" },
            flairResult: { status: "unknown" },
          },
        });
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('"event":"persisted_json_invalid"'),
        );
        expect(hoisted.redis.hSet).not.toHaveBeenCalled();
        expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each(['{"status":"unrecognized"}', "{invalid"])(
    "resumes registration when stored crosspost metadata is corrupt (%s)",
    async (crosspostDispatchResult) => {
      const operationId = "manual:corrupt-registration";
      const post = createPost();
      hoisted.redisHashes.set(
        `subscriber_goal_creation_v1:${operationId}`,
        new Map([
          ["status", "registered"],
          ["postId", post.id],
          ["crosspostDispatchResult", crosspostDispatchResult],
        ]),
      );
      hoisted.reddit.getPostById.mockResolvedValue(post);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(createGoal({ operationId })).resolves.toMatchObject({
          outcome: "created",
          post: { id: post.id },
          crosspostDispatchResult: { status: "skipped" },
        });
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('"event":"persisted_json_invalid"'),
        );
        expect(hoisted.createGoalPost).not.toHaveBeenCalled();
        expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("keeps a completed operation intact through two transient lookup failures", async () => {
    const operationId = "auto-next:t3_source";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.reddit.getPostById.mockResolvedValue(post);
    const replay = () => createGoal({ operationId });
    const result = await replay();
    const stored = Object.fromEntries(hoisted.redisHashes.get(operationKey)!);
    expect(stored.status).toBe("complete");
    const writesBefore = hoisted.redis.hSet.mock.calls.length;
    const lookupsBefore = hoisted.reddit.getPostById.mock.calls.length;
    const approvalsBefore = post.approve.mock.calls.length;
    const highlightsBefore = post.highlight.mock.calls.length;
    const lookupError = Object.assign(
      new Error("Reddit temporarily unavailable"),
      {
        status: 503,
      },
    );
    hoisted.reddit.getPostById
      .mockRejectedValueOnce(lookupError)
      .mockRejectedValueOnce(lookupError);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(replay()).rejects.toBe(lookupError);
      expect(
        Object.fromEntries(hoisted.redisHashes.get(operationKey)!),
      ).toEqual(stored);
    }
    await expect(replay()).resolves.toMatchObject({
      outcome: "created",
      post: { id: post.id },
      crosspostDispatchResult: result.crosspostDispatchResult,
      flairResult: result.flairResult,
    });
    expect(hoisted.reddit.getPostById).toHaveBeenCalledTimes(lookupsBefore + 3);
    expect(hoisted.redis.hSet).toHaveBeenCalledTimes(writesBefore);
    expect(post.approve).toHaveBeenCalledTimes(approvalsBefore);
    expect(post.highlight).toHaveBeenCalledTimes(highlightsBefore);
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
  });

  it("recovers a complete record that stored a legacy sticky result without flair metadata", async () => {
    const operationId = "onboarding:t5_example";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    const post = createPost();
    hoisted.reddit.getPostById.mockResolvedValue(post);
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "complete"],
        ["postId", post.id],
        ["crosspostDispatchResult", JSON.stringify({ status: "skipped" })],
        [
          "stickyResult",
          JSON.stringify({ status: "pinned", verifiedStickied: true }),
        ],
      ]),
    );
    const expectedResult = {
      outcome: "created",
      post: { id: post.id },
      highlightResult: { status: "highlighted", verifiedHighlighted: true },
      flairResult: { status: "unknown" },
    };

    await expect(createGoal({ operationId })).resolves.toMatchObject(
      expectedResult,
    );
    await expect(
      recoverSubscriberGoalCreation({
        reddit: hoisted.reddit as never,
        redis: hoisted.redis as never,
        operationId,
      }),
    ).resolves.toMatchObject({ status: "complete", result: expectedResult });
    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "complete",
    );
    expect(hoisted.redis.hSet).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    expect(post.approve).not.toHaveBeenCalled();
    expect(post.highlight).not.toHaveBeenCalled();
  });

  it("creates and highlights without flair when the app has Posts but not Flair permission", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.getModPermissionsForSubreddit.mockResolvedValue(["posts"]);

    const result = await createGoal();

    expect(hoisted.ensureSubscriberGoalPostFlair).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).toHaveBeenCalledWith(
      expect.not.objectContaining({ flairId: expect.anything() }),
    );
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalled();
    expect(post.approve).toHaveBeenCalled();
    expect(post.highlight).toHaveBeenCalled();
    expect(result.flairResult).toEqual({
      status: "omitted",
      reason: "missing_permission",
    });
  });

  it("creates without flair when flair preparation fails", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.ensureSubscriberGoalPostFlair.mockRejectedValue(
      new Error("flair service unavailable"),
    );

    const result = await createGoal();

    expect(hoisted.createGoalPost).toHaveBeenCalledWith(
      expect.not.objectContaining({ flairId: expect.anything() }),
    );
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalled();
    expect(post.approve).toHaveBeenCalled();
    expect(post.highlight).toHaveBeenCalled();
    expect(result.flairResult).toEqual({
      status: "omitted",
      reason: "preparation_failed",
    });
  });

  it("fails before creation side effects when app permission lookup fails", async () => {
    hoisted.getModPermissionsForSubreddit.mockRejectedValue(
      new Error("403 Forbidden"),
    );

    await expect(createGoal()).rejects.toThrow("Please try again shortly");

    expect(hoisted.ensureSubscriberGoalPostFlair).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
  });

  it("recovers a submitted post instead of creating a duplicate after persistence fails", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.reddit.getPostById.mockResolvedValue(post);
    hoisted.registerNewSubGoalPost
      .mockRejectedValueOnce(new Error("redis unavailable"))
      .mockResolvedValueOnce({ status: "skipped" });

    await expect(createGoal({ operationId: "manual:test" })).rejects.toThrow(
      "redis unavailable",
    );
    await expect(
      createGoal({ operationId: "manual:test" }),
    ).resolves.toMatchObject({
      post: { id: "t3_newpost" },
    });

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.reddit.getPostById).toHaveBeenCalledWith("t3_newpost");
  });

  it("returns superseded without replaying community-wide writes after a newer goal replaces the recovered post", async () => {
    const postA = createPost();
    const postB = {
      ...createPost(),
      id: "t3_newer",
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    };
    postA.approve.mockRejectedValueOnce(new Error("approval failed"));
    hoisted.createGoalPost.mockResolvedValue(postA);
    hoisted.reddit.getPostById.mockImplementation(async (postId: string) =>
      postId === postB.id ? postB : postA,
    );

    await expect(createGoal({ operationId: "manual:late-a" })).rejects.toThrow(
      "approval failed",
    );
    const successorMap =
      hoisted.redisHashes.get("auto_create_next_goal_v1_successors") ??
      new Map<string, string>();
    successorMap.set(postA.id, postB.id);
    hoisted.redisHashes.set(
      "auto_create_next_goal_v1_successors",
      successorMap,
    );
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([
      postA.id,
      postB.id,
    ]);

    await expect(
      createGoal({ operationId: "manual:late-a" }),
    ).resolves.toMatchObject({
      outcome: "superseded",
      post: { id: postA.id },
      supersedingPostId: postB.id,
    });

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(successorMap.get(postA.id)).toBe(postB.id);
    expect(successorMap.get(postB.id)).toBeUndefined();
    expect(hoisted.cancelAllAutoCreateNextGoals).not.toHaveBeenCalled();
    expect(hoisted.setSavedSubredditDisplayName).toHaveBeenCalledOnce();
    expect(postA.approve).toHaveBeenCalledOnce();
    expect(hoisted.redis.expire).toHaveBeenCalledWith(
      "subscriber_goal_creation_v1:manual:late-a",
      terminalAutomaticCreationRetentionSeconds,
    );
  });

  it.each([
    {
      height: "tiny",
      removal: "moderator",
      canonical: false,
      outcome: "created",
    },
    { height: "cta", removal: undefined, canonical: false, outcome: "created" },
    {
      height: "regular",
      removal: "moderator",
      canonical: false,
      outcome: "created",
    },
    {
      height: "short",
      removal: undefined,
      canonical: false,
      outcome: "superseded",
    },
    {
      height: "short",
      removal: undefined,
      canonical: true,
      outcome: "superseded",
    },
  ])(
    "returns $outcome recovering an automatic successor with a newer $height candidate (removal $removal, canonical only $canonical)",
    async ({ height, removal, canonical, outcome }) => {
      const post = createPost();
      const newer = {
        ...createPost(),
        id: "t3_newer",
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        removedByCategory: removal,
      };
      const operationId = "auto-next:t3_source";
      const operationKey = `subscriber_goal_creation_v1:${operationId}`;
      await hoisted.redis.hSet(operationKey, {
        status: "submission_unknown",
        subredditName: post.subredditName,
        subredditId: post.subredditId,
        submissionMarker: "marker",
        reconciliationNextAt: "1000",
      });
      await hoisted.redis.hSet("subscriber_goals", {
        [`${newer.id}_post_kind`]: "subscriber-goal-v1",
        [`${newer.id}_post_height`]: height,
      });
      if (canonical) {
        await hoisted.redis.hSet(highlightManagementStateKey, {
          canonicalPostId: newer.id,
          reconciledAt: "1",
        });
      } else {
        hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([newer.id]);
      }
      hoisted.reddit.getPostById.mockImplementation(async (postId: string) =>
        postId === newer.id ? newer : post,
      );
      hoisted.reddit.getNewPosts.mockReturnValue({ all: async () => [post] });
      hoisted.reddit.getPostData.mockResolvedValue({
        submissionMarker: "marker",
      });

      await expect(
        createGoal({
          operationId,
          reconciliationNowMs: 1_000,
          reconciliationContext: "automatic_successor",
          cancelPendingAutoCreateGoals: false,
        }),
      ).resolves.toMatchObject({
        outcome,
        post: { id: post.id },
        ...(outcome === "superseded" ? { supersedingPostId: newer.id } : {}),
      });

      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
        outcome === "created" ? "complete" : "superseded",
      );
    },
  );

  it("recovers the same Reddit post when the final operation write fails", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.reddit.getPostById.mockResolvedValue(post);
    hoisted.state.failCompleteWrite = true;

    await expect(
      createGoal({ operationId: "manual:final-write" }),
    ).rejects.toThrow("final operation write failed");
    await expect(
      createGoal({ operationId: "manual:final-write" }),
    ).resolves.toMatchObject({
      outcome: "created",
      post: { id: post.id },
    });

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.reddit.getPostById).toHaveBeenCalledWith(post.id);
  });

  it("returns superseded when a recovered goal completed before retry", async () => {
    const post = createPost();
    post.approve.mockRejectedValueOnce(new Error("approval failed"));
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.reddit.getPostById.mockResolvedValue(post);

    await expect(
      createGoal({ operationId: "manual:completed-a" }),
    ).rejects.toThrow("approval failed");
    const goals =
      hoisted.redisHashes.get("subscriber_goals") ?? new Map<string, string>();
    goals.set(`${post.id}_completed_time`, "1234");
    goals.set(
      `${post.id}_automatic_successor_suppression`,
      "auto_goal_reconciliation",
    );
    hoisted.redisHashes.set("subscriber_goals", goals);

    await expect(
      createGoal({ operationId: "manual:completed-a" }),
    ).resolves.toMatchObject({
      outcome: "superseded",
      post: { id: post.id },
    });
    expect(
      hoisted.redisHashes
        .get("subscriber_goals")
        ?.get(`${post.id}_automatic_successor_suppression`),
    ).toBe("auto_goal_reconciliation");
    expect(post.approve).toHaveBeenCalledOnce();
  });

  it("makes zero Reddit submissions when the atomic operation claim fails", async () => {
    hoisted.redisValues.set(
      "subscriber_goal_creation_v1:manual:test:lock",
      "another-request",
    );

    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await expect(
      createGoal({ operationId: "manual:test" }),
    ).rejects.toMatchObject({ name: "SubscriberGoalCreationInProgressError" });

    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    // #348 (R-W4-01): the busy lock is named, and its owner is untouched.
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_creation_operation_busy.*"operationId":"manual:test".*"reason":"lock_busy"/,
      ),
    );
    expect(
      hoisted.redisValues.get("subscriber_goal_creation_v1:manual:test:lock"),
    ).toBe("another-request");
    info.mockRestore();
  });

  it("blocks retries when a Reddit submission outcome is unknown", async () => {
    hoisted.createGoalPost.mockRejectedValue(new Error("connection reset"));

    await expect(
      createGoal({ operationId: "manual:unknown" }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    await expect(
      createGoal({ operationId: "manual:unknown" }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(
      hoisted.redisHashes
        .get("subscriber_goal_creation_v1:manual:unknown")
        ?.get("status"),
    ).toBe("submission_unknown");
  });

  it("recovers the exact post created before a lost submission response", async () => {
    const post = createPost();
    let marker = "";
    hoisted.createGoalPost.mockImplementationOnce(async (options) => {
      marker = options.submissionMarker;
      throw new Error("connection reset after create");
    });

    await expect(
      createGoal({
        operationId: "manual:lost-response",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({ submissionMarker: marker });

    await expect(
      createGoal({
        operationId: "manual:lost-response",
        reconciliationNowMs: 61_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
  });

  it("recovers when saving the returned post ID fails", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.state.failPostSubmittedWrite = true;

    await expect(
      createGoal({
        operationId: "manual:id-write",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    const marker = hoisted.redisHashes
      .get("subscriber_goal_creation_v1:manual:id-write")
      ?.get("submissionMarker");
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({ submissionMarker: marker });

    await expect(
      createGoal({
        operationId: "manual:id-write",
        reconciliationNowMs: 61_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it("reports two posts with the same marker as ambiguous and adopts neither (R-W4-03)", async () => {
    const first = { ...createPost(), id: "t3_first" };
    const second = { ...createPost(), id: "t3_second" };
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("timeout"));
    await expect(
      createGoal({ operationId: "manual:twins", reconciliationNowMs: 1_000 }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    const marker = hoisted.redisHashes
      .get("subscriber_goal_creation_v1:manual:twins")
      ?.get("submissionMarker");
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [first, second]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({ submissionMarker: marker });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(
        createGoal({
          operationId: "manual:twins",
          reconciliationNowMs: 61_000,
        }),
      ).rejects.toMatchObject({
        name: "SubscriberGoalCreationOutcomeUnknownError",
      });

      expect(
        diagnosticLines(warn, "goal_creation_submission_ambiguous"),
      ).toEqual([
        expect.objectContaining({
          matches: 2,
          postIds: "t3_first,t3_second",
        }),
      ]);
      expect(
        diagnosticLines(info, "goal_creation_reconciliation_pending"),
      ).toEqual([expect.objectContaining({ attempts: 1 })]);
      expect(diagnosticLines(info, "goal_creation_submission_adopted")).toEqual(
        [],
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
      expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
      const operation = hoisted.redisHashes.get(
        "subscriber_goal_creation_v1:manual:twins",
      );
      expect(operation?.get("status")).toBe("submission_unknown");
      expect(operation?.get("reconciliationStatus")).toBe("pending");
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("logs the adopted post when exactly one marker matches (R-W4-03)", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("timeout"));
    await expect(
      createGoal({ operationId: "manual:single", reconciliationNowMs: 1_000 }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    const marker = hoisted.redisHashes
      .get("subscriber_goal_creation_v1:manual:single")
      ?.get("submissionMarker");
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [{ ...post, id: "t3_other" }, post]),
    });
    hoisted.reddit.getPostData.mockImplementation(async (id: string) =>
      id === post.id ? { submissionMarker: marker } : {},
    );
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        createGoal({
          operationId: "manual:single",
          reconciliationNowMs: 61_000,
        }),
      ).resolves.toMatchObject({ post: { id: post.id } });
      expect(diagnosticLines(info, "goal_creation_submission_adopted")).toEqual(
        [expect.objectContaining({ postId: post.id, attempts: 1 })],
      );
      expect(
        diagnosticLines(warn, "goal_creation_submission_ambiguous"),
      ).toEqual([]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("does not report adoption when the recovered post ID cannot be saved (R-W4-03)", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("timeout"));
    await expect(
      createGoal({ operationId: "manual:unsaved", reconciliationNowMs: 1_000 }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    const operationKey = "subscriber_goal_creation_v1:manual:unsaved";
    const marker = hoisted.redisHashes
      .get(operationKey)
      ?.get("submissionMarker");
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({ submissionMarker: marker });
    const hSet = hoisted.redis.hSet.getMockImplementation()!;
    hoisted.redis.hSet.mockImplementation(async (key, fields) => {
      if (key === operationKey && fields.status === "post_submitted") {
        throw new Error("redis down");
      }
      return hSet(key, fields);
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        createGoal({
          operationId: "manual:unsaved",
          reconciliationNowMs: 61_000,
        }),
      ).rejects.toMatchObject({
        name: "SubscriberGoalCreationOutcomeUnknownError",
        reconciliationStatus: "pending",
      });
      expect(diagnosticLines(info, "goal_creation_submission_adopted")).toEqual(
        [],
      );
      expect(
        diagnosticLines(
          warn,
          "goal_creation_recovered_post_id_persistence_failed",
        ),
      ).toEqual([expect.objectContaining({ postId: post.id })]);
      expect(hoisted.redisHashes.get(operationKey)?.get("postId")).toBe(
        undefined,
      );
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("keeps a missing marker match blocked until it becomes visible", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("timeout"));
    await expect(
      createGoal({
        operationId: "manual:eventual",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    await expect(
      createGoal({
        operationId: "manual:eventual",
        reconciliationNowMs: 61_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });

    const marker = hoisted.redisHashes
      .get("subscriber_goal_creation_v1:manual:eventual")
      ?.get("submissionMarker");
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({ submissionMarker: marker });
    await expect(
      createGoal({
        operationId: "manual:eventual",
        reconciliationNowMs: 361_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it("does not scan before the persisted reconciliation due time", async () => {
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("timeout"));
    await expect(
      createGoal({
        operationId: "manual:not-due",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      reconciliationStatus: "pending",
      reconciliationNextAt: 61_000,
    });

    await expect(
      createGoal({
        operationId: "manual:not-due",
        reconciliationNowMs: 60_999,
      }),
    ).rejects.toMatchObject({
      reconciliationStatus: "pending",
      reconciliationNextAt: 61_000,
    });

    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it("makes a failed scan reservation lookup-free and does not reuse a reserved slot", async () => {
    const operationKey =
      "subscriber_goal_creation_v1:auto-next:t3_reservation-failure";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-reservation"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "0"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.state.failReservationWrites = 1;

    await expect(
      createGoal({
        operationId: "auto-next:t3_reservation-failure",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
      reconciliationStatus: "pending",
      reconciliationAttempts: 1,
      reconciliationNextAt: 301_000,
    });
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    expect(
      hoisted.redisHashes.get(operationKey)?.get("reconciliationAttempts"),
    ).toBe("0");

    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => {
        throw new Error("scan interrupted");
      }),
    });
    await expect(
      createGoal({
        operationId: "auto-next:t3_reservation-failure",
        reconciliationNowMs: 301_000,
      }),
    ).rejects.toMatchObject({
      reconciliationAttempts: 1,
      reconciliationNextAt: 601_000,
    });
    await expect(
      createGoal({
        operationId: "auto-next:t3_reservation-failure",
        reconciliationNowMs: 301_000,
      }),
    ).rejects.toMatchObject({
      reconciliationAttempts: 1,
      reconciliationNextAt: 601_000,
    });

    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(
      hoisted.redisHashes.get(operationKey)?.get("reconciliationAttempts"),
    ).toBe("1");
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("keeps submission ambiguity typed when its bookkeeping write fails", async () => {
    hoisted.createGoalPost.mockRejectedValue(new Error("timeout after create"));
    hoisted.state.failSubmissionUnknownWrites = 1;

    await expect(
      createGoal({
        operationId: "auto-next:t3_submit-fallback",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
      reconciliationNextAt: 61_000,
    });

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(
      hoisted.redisHashes
        .get("subscriber_goal_creation_v1:auto-next:t3_submit-fallback")
        ?.get("status"),
    ).toBe("submitting");

    await expect(
      createGoal({
        operationId: "auto-next:t3_submit-fallback",
        reconciliationNowMs: 61_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
      reconciliationAttempts: 1,
    });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it("keeps returned-ID ambiguity typed when both persistence writes fail", async () => {
    hoisted.createGoalPost.mockResolvedValue(createPost());
    hoisted.state.failPostSubmittedWrite = true;
    hoisted.state.failSubmissionUnknownWrites = 1;

    await expect(
      createGoal({
        operationId: "onboarding:returned-id-fallback",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
      reconciliationNextAt: 61_000,
    });

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(
      hoisted.redisHashes
        .get("subscriber_goal_creation_v1:onboarding:returned-id-fallback")
        ?.get("status"),
    ).toBe("submitting");
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();

    await expect(
      createGoal({
        operationId: "onboarding:returned-id-fallback",
        reconciliationNowMs: 61_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
      reconciliationAttempts: 1,
    });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it("does not submit when the pre-submit submitting write fails", async () => {
    hoisted.state.failSubmittingWrite = true;

    await expect(
      createGoal({ operationId: "auto-next:t3_pre-submit-write" }),
    ).rejects.toThrow("submitting write failed");

    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("resumes exhausted automatic lookup after upgrade under the original operation and marker", async () => {
    const { rearmAutomaticGoalReconciliation } =
      await import("./automaticGoalRetry");
    const operationId = "auto-next:t3_upgrade-recovery";
    const key = "subscriber_goal_creation_v1:" + operationId;
    hoisted.redisHashes.set(
      key,
      new Map(
        Object.entries({
          status: "submission_unknown",
          subredditName: "ExampleSub",
          subredditId: "t5_example",
          submissionMarker: "original-upgrade-marker",
          reconciliationStatus: "exhausted",
          reconciliationAttempts: "6",
        }),
      ),
    );
    const post = createPost();
    hoisted.reddit.getPostById.mockResolvedValue(post);
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      submissionMarker: "original-upgrade-marker",
    });
    expect(
      await rearmAutomaticGoalReconciliation(
        hoisted.redis as never,
        operationId,
        2_000,
      ),
    ).toBe(true);
    await expect(
      createGoal({
        operationId,
        automaticPermissionCheck: true,
        reconciliationNowMs: 2_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });
    await expect(
      createGoal({
        operationId,
        automaticPermissionCheck: true,
        reconciliationNowMs: 3_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.redisHashes.get(key)?.get("submissionMarker")).toBe(
      "original-upgrade-marker",
    );
  });

  it("keeps automatic pre-submit Redis failures outside the creation attempt budget", async () => {
    hoisted.state.failSubmittingWrite = true;
    await expect(
      createGoal({
        operationId: "auto-next:t3_redis-deferral",
        automaticPermissionCheck: true,
      }),
    ).rejects.toMatchObject({
      name: "AutomaticGoalPrerequisiteError",
      cause: expect.objectContaining({ message: "submitting write failed" }),
    });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("stops scanning after the sixth inconclusive reconciliation", async () => {
    const operationKey =
      "subscriber_goal_creation_v1:auto-next:t3_reconciliation-cutoff";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-cutoff"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "5"],
        ["reconciliationNextAt", "1000"],
      ]),
    );

    await expect(
      createGoal({
        operationId: "auto-next:t3_reconciliation-cutoff",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      reconciliationStatus: "exhausted",
      reconciliationAttempts: 6,
    });
    await expect(
      createGoal({
        operationId: "auto-next:t3_reconciliation-cutoff",
        reconciliationNowMs: 9_999_999,
      }),
    ).rejects.toMatchObject({ reconciliationStatus: "exhausted" });

    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(
      hoisted.redisHashes.get(operationKey)?.get("reconciliationStatus"),
    ).toBe("exhausted");
  });

  it("logs once when a record without a marker can never be reconciled (R-W4-03)", async () => {
    const operationKey = "subscriber_goal_creation_v1:manual:legacy-no-marker";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
      ]),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const nowMs of [1_000, 9_999_999]) {
        await expect(
          createGoal({
            operationId: "manual:legacy-no-marker",
            reconciliationNowMs: nowMs,
          }),
        ).rejects.toMatchObject({ reconciliationStatus: "exhausted" });
      }
      expect(
        diagnosticLines(warn, "goal_creation_reconciliation_exhausted"),
      ).toEqual([expect.objectContaining({ reason: "missing_marker" })]);
      expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("logs once when the sixth inconclusive scan exhausts reconciliation (R-W4-03)", async () => {
    const operationKey =
      "subscriber_goal_creation_v1:auto-next:t3_exhaustion-log";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-exhaustion"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "4"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(
        createGoal({
          operationId: "auto-next:t3_exhaustion-log",
          reconciliationNowMs: 1_000,
        }),
      ).rejects.toMatchObject({ reconciliationStatus: "pending" });
      expect(
        diagnosticLines(warn, "goal_creation_reconciliation_exhausted"),
      ).toEqual([]);

      await expect(
        createGoal({
          operationId: "auto-next:t3_exhaustion-log",
          reconciliationNowMs: 99_999_999,
        }),
      ).rejects.toMatchObject({ reconciliationStatus: "exhausted" });
      await expect(
        createGoal({
          operationId: "auto-next:t3_exhaustion-log",
          reconciliationNowMs: 199_999_999,
        }),
      ).rejects.toMatchObject({ reconciliationStatus: "exhausted" });

      expect(
        diagnosticLines(warn, "goal_creation_reconciliation_exhausted"),
      ).toEqual([expect.objectContaining({ attempts: 6 })]);
      expect(
        diagnosticLines(info, "goal_creation_reconciliation_pending"),
      ).toEqual([expect.objectContaining({ attempts: 5 })]);
      expect(hoisted.reddit.getNewPosts).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it.each([
    [100, ["listing_limit"]],
    [99, []],
  ] as const)(
    "names a no-match scan of %i listed posts as limited only when the listing is full (#445, 10.02)",
    async (listed, reasons) => {
      const operationId = `auto-next:t3_scan-limit-${listed}`;
      hoisted.redisHashes.set(
        `subscriber_goal_creation_v1:${operationId}`,
        new Map([
          ["status", "submission_unknown"],
          ["subredditName", "ExampleSub"],
          ["subredditId", "t5_example"],
          ["submissionMarker", "marker-limit"],
          ["reconciliationStatus", "pending"],
          ["reconciliationAttempts", "1"],
          ["reconciliationNextAt", "1000"],
        ]),
      );
      const posts = Array.from({ length: listed }, (_, index) => ({
        ...createPost(),
        id: `t3_listed_${index}`,
      }));
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () => posts),
      });
      hoisted.reddit.getPostData.mockResolvedValue({
        submissionMarker: "someone-else",
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        await expect(
          createGoal({ operationId, reconciliationNowMs: 1_000 }),
        ).rejects.toMatchObject({ reconciliationStatus: "pending" });

        expect(
          diagnosticLines(info, "goal_creation_submission_scan_limited").map(
            (line) => line.reason,
          ),
        ).toEqual(reasons);
        expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      } finally {
        info.mockRestore();
      }
    },
  );

  it.each(["job deadline", "scan budget"] as const)(
    "stops a marker scan at the %s, keeps the operation pending, and finds the post on the next attempt (#349)",
    async (limit) => {
      const target = createPost();
      const others = ["t3_other_a", "t3_other_b"].map((id) => ({
        ...createPost(),
        id,
      }));
      const operationId = `auto-next:t3_scan-${limit.replace(" ", "-")}`;
      const operationKey = `subscriber_goal_creation_v1:${operationId}`;
      hoisted.redisHashes.set(
        operationKey,
        new Map([
          ["status", "submission_unknown"],
          ["subredditName", "ExampleSub"],
          ["subredditId", "t5_example"],
          ["submissionMarker", "marker-scan"],
          ["reconciliationStatus", "pending"],
          ["reconciliationAttempts", "1"],
          ["reconciliationNextAt", "1000"],
        ]),
      );
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () => [...others, target]),
      });
      let clock = Date.now();
      const dateNow = vi.spyOn(Date, "now").mockImplementation(() => clock);
      onTestFinished(() => dateNow.mockRestore());
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      onTestFinished(() => info.mockRestore());
      let reads = 0;
      hoisted.reddit.getPostData.mockImplementation(async (postId: string) => {
        reads += 1;
        if (limit === "scan budget") clock += 6_000;
        return postId === target.id
          ? { submissionMarker: "marker-scan" }
          : undefined;
      });

      await expect(
        createGoal({
          operationId,
          reconciliationNowMs: 1_000,
          ...(limit === "job deadline"
            ? { canStartSubmissionReconciliation: () => reads < 1 }
            : {}),
        }),
      ).rejects.toMatchObject({ reconciliationStatus: "pending" });

      expect(reads).toBe(limit === "job deadline" ? 1 : 2);
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          /goal_creation_submission_scan_deferred.*"remaining":(1|2).*"reason":"budget_exhausted"/,
        ),
      );
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
        "submission_unknown",
      );
      expect(
        hoisted.redisHashes.get(operationKey)?.get("reconciliationAttempts"),
      ).toBe("2");

      // Retry after the deferral: an unhurried scan recovers the same post.
      hoisted.reddit.getPostData.mockImplementation(async (postId: string) =>
        postId === target.id ? { submissionMarker: "marker-scan" } : undefined,
      );
      await expect(
        createGoal({ operationId, reconciliationNowMs: 9_999_999 }),
      ).resolves.toMatchObject({ post: { id: target.id } });
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    },
  );

  it("bounds the display-name backfill and logs the posts it left (#349)", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    const tracked = ["t3_old_a", "t3_old_b", "t3_old_c"];
    hoisted.getTrackedPosts.mockResolvedValue(tracked);
    let clock = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => dateNow.mockRestore());
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    const looked: string[] = [];
    hoisted.reddit.getPostById.mockImplementation(async (postId: string) => {
      if (tracked.includes(postId)) {
        looked.push(postId);
        clock += 3_000;
        return { ...post, id: postId };
      }
      return post;
    });

    await expect(
      createGoal({ operationId: "manual:backfill" }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    expect(looked).toEqual(["t3_old_a", "t3_old_b"]);
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_backfill_deferred.*"attempted":2.*"deferred":1.*"reason":"budget_exhausted"/,
      ),
    );
    expect(post.approve).toHaveBeenCalled();
  });

  it("skips the Reddit lookup for posts that already show the display name (#357)", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.getTrackedPosts.mockResolvedValue(["t3_current", "t3_stale"]);
    hoisted.getSubredditDisplayNameForPost.mockImplementation(
      async (_redis: unknown, postId: string) =>
        postId === "t3_current" ? "ExampleSub" : "Old Name",
    );
    const looked: string[] = [];
    hoisted.reddit.getPostById.mockImplementation(async (postId: string) => {
      if (postId !== post.id) looked.push(postId);
      return { ...post, id: postId };
    });

    await expect(
      createGoal({ operationId: "manual:backfill-current" }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    expect(looked).toEqual(["t3_stale"]);
    // The name and its refresh are written together (one transaction).
    expect(hoisted.setSubredditDisplayNameForPost).toHaveBeenCalledWith(
      expect.anything(),
      "t3_stale",
      "ExampleSub",
      expect.any(Date),
    );
    expect(hoisted.queueUpdate).not.toHaveBeenCalledWith(
      expect.anything(),
      "t3_stale",
      expect.anything(),
    );
    expect(hoisted.setSubredditDisplayNameForPost).not.toHaveBeenCalledWith(
      expect.anything(),
      "t3_current",
      expect.anything(),
    );
  });

  it("counts time spent before the backfill against one request deadline (#396)", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    const tracked = ["t3_old_a", "t3_old_b", "t3_old_c"];
    let clock = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => dateNow.mockRestore());
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    // Slow work earlier in the request (a lease wait, slow Redis or Reddit).
    hoisted.getTrackedPosts.mockImplementation(async () => {
      clock += 14_000;
      return tracked;
    });
    const looked: string[] = [];
    hoisted.reddit.getPostById.mockImplementation(async (postId: string) => {
      if (tracked.includes(postId)) {
        looked.push(postId);
        clock += 3_000;
        return { ...post, id: postId };
      }
      return post;
    });

    await expect(
      createGoal({ operationId: "manual:shared-deadline" }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    // 14 s + 3 s passes the 28 s budget minus the 12 s finishing reserve.
    // The backfill's own 5 s cap alone would have allowed a second post.
    expect(looked).toEqual(["t3_old_a"]);
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_backfill_deferred.*"attempted":1.*"deferred":2.*"reason":"request_deadline"/,
      ),
    );
    expect(post.approve).toHaveBeenCalled();
    expect(
      hoisted.redisHashes
        .get("subscriber_goal_creation_v1:manual:shared-deadline")
        ?.get("status"),
    ).toBe("complete");
  });

  it("stops a marker scan at the request deadline's finishing reserve (#396)", async () => {
    const target = createPost();
    const other = { ...createPost(), id: "t3_other_a" };
    const operationId = "auto-next:t3_scan-request-deadline";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-deadline"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "1"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [other, target]),
    });
    let clock = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => dateNow.mockRestore());
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    let reads = 0;
    hoisted.reddit.getPostData.mockImplementation(async (postId: string) => {
      reads += 1;
      clock += 6_000;
      return postId === target.id
        ? { submissionMarker: "marker-deadline" }
        : undefined;
    });

    await expect(
      createGoal({
        operationId,
        reconciliationNowMs: 1_000,
        // Only 5 s are left before the finishing reserve.
        requestDeadlineMs: clock + goalCreationFinishReserveMs + 5_000,
      }),
    ).rejects.toMatchObject({ reconciliationStatus: "pending" });

    // The scan's own 10 s cap alone would have allowed the second read.
    expect(reads).toBe(1);
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_creation_submission_scan_deferred.*"remaining":1.*"reason":"budget_exhausted"/,
      ),
    );
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "submission_unknown",
    );
  });

  it.each([
    ["inside the budget", 15_999, true, undefined],
    ["at the finishing reserve", 16_000, true, "request_deadline"],
    ["when the job deadline refuses", 0, false, "job_deadline"],
  ] as const)(
    "decides whether a budgeted creation step may start %s (#396)",
    (_label, elapsedMs, jobAllows, blocker) => {
      const options = {
        requestDeadlineMs: 1_000 + goalCreationRequestBudgetMs,
        canStartSubmissionReconciliation: () => jobAllows,
      };
      expect(budgetedCreationStepBlocker(options, 1_000 + elapsedMs)).toBe(
        blocker,
      );
      expect(canStartBudgetedCreationStep(options, 1_000 + elapsedMs)).toBe(
        blocker === undefined,
      );
    },
  );

  it("logs the job deadline when it ends an automatic backfill (#396)", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.getTrackedPosts.mockResolvedValue(["t3_old_a", "t3_old_b"]);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    let jobAllows = true;
    hoisted.reddit.getPostById.mockImplementation(async (postId: string) => {
      if (postId === "t3_old_a") jobAllows = false;
      return { ...post, id: postId };
    });

    await expect(
      createGoal({
        operationId: "auto-next:t3_job-deadline",
        canStartSubmissionReconciliation: () => jobAllows,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_backfill_deferred.*"attempted":1.*"deferred":1.*"reason":"job_deadline"/,
      ),
    );
    expect(post.approve).toHaveBeenCalled();
  });

  it("defers before submitting when the finishing reserve no longer fits, then creates once on retry (#396 review)", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    const operationId = "manual:submit-deadline";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;

    await expect(
      createGoal({
        operationId,
        requestDeadlineMs: Date.now() + goalCreationFinishReserveMs - 1_000,
      }),
    ).rejects.toMatchObject({ name: "SubscriberGoalCreationInProgressError" });

    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.redisHashes.get(operationKey)?.get("status")).not.toBe(
      "submitting",
    );
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_creation_submission_deferred.*"reason":"request_deadline"/,
      ),
    );

    await expect(createGoal({ operationId })).resolves.toMatchObject({
      post: { id: post.id },
    });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it("returns an automatic pre-submit deferral as the busy error, not a prerequisite failure (#396 review)", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());

    await expect(
      createGoal({
        operationId: "auto-next:t3_submit-job-deadline",
        automaticPermissionCheck: true,
        canStartSubmissionReconciliation: () => false,
      }),
    ).rejects.toMatchObject({ name: "SubscriberGoalCreationInProgressError" });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("skips the backfill inventory reads once the finishing reserve no longer fits (#396 review)", async () => {
    const post = createPost();
    let clock = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => dateNow.mockRestore());
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());
    const requestDeadlineMs = clock + goalCreationFinishReserveMs + 1_000;
    hoisted.createGoalPost.mockImplementation(async () => {
      clock += 2_000;
      return post;
    });

    await expect(
      createGoal({
        operationId: "manual:inventory-deadline",
        requestDeadlineMs,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    expect(hoisted.getTrackedPosts).not.toHaveBeenCalled();
    expect(hoisted.getQueuedUpdates).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      expect.stringMatching(
        /goal_backfill_deferred.*"attempted":0.*"reason":"request_deadline"/,
      ),
    );
    expect(post.approve).toHaveBeenCalled();
  });

  it("reads a marker on the reserved last attempt even if the deadline passes during the reservation (#396 review)", async () => {
    const post = createPost();
    const operationId = "auto-next:t3_sixth-deadline";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-sixth-deadline"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "5"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      submissionMarker: "marker-sixth-deadline",
    });
    // The pre-scan check passes; the deadline arrives during the reservation.
    let checks = 0;

    await expect(
      createGoal({
        operationId,
        reconciliationNowMs: 1_000,
        canStartSubmissionReconciliation: () => (checks += 1) === 1,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    expect(hoisted.reddit.getPostData).toHaveBeenCalledOnce();
    expect(hoisted.redisHashes.get(operationKey)?.get("postId")).toBe(post.id);
  });

  it("lets the reserved sixth scan recover an exact marker match", async () => {
    const post = createPost();
    const operationKey = "subscriber_goal_creation_v1:auto-next:t3_sixth-match";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-sixth"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "5"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      submissionMarker: "marker-sixth",
    });

    await expect(
      createGoal({
        operationId: "auto-next:t3_sixth-match",
        reconciliationNowMs: 1_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });

    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.redisHashes.get(operationKey)?.get("postId")).toBe(post.id);
  });

  it("never scans again after an interrupted reserved sixth scan", async () => {
    const operationKey =
      "subscriber_goal_creation_v1:auto-next:t3_sixth-interrupted";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-sixth-interrupted"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "5"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => {
        throw new Error("worker interrupted");
      }),
    });

    await expect(
      createGoal({
        operationId: "auto-next:t3_sixth-interrupted",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({ reconciliationStatus: "exhausted" });
    await expect(
      createGoal({
        operationId: "auto-next:t3_sixth-interrupted",
        reconciliationNowMs: 99_999_999,
      }),
    ).rejects.toMatchObject({ reconciliationStatus: "exhausted" });

    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it.each(["multiple", "lookup-failure", "unrelated", "legacy"] as const)(
    "does not adopt or resubmit an unresolved %s operation",
    async (scenario) => {
      const post = createPost();
      const otherPost = { ...createPost(), id: "t3_other" };
      const operationKey = `subscriber_goal_creation_v1:manual:${scenario}`;
      hoisted.redisHashes.set(
        operationKey,
        new Map([
          ["status", "submission_unknown"],
          ["subredditName", "ExampleSub"],
          ["subredditId", "t5_example"],
          ...(scenario === "legacy"
            ? []
            : [
                ["submissionMarker", "marker-1"] as [string, string],
                ["reconciliationStatus", "pending"] as [string, string],
                ["reconciliationAttempts", "0"] as [string, string],
                ["reconciliationNextAt", "1000"] as [string, string],
              ]),
        ]),
      );
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () =>
          scenario === "multiple" ? [post, otherPost] : [post],
        ),
      });
      if (scenario === "lookup-failure") {
        hoisted.reddit.getPostData.mockRejectedValue(new Error("lookup down"));
      } else {
        hoisted.reddit.getPostData.mockResolvedValue({
          submissionMarker:
            scenario === "unrelated" ? "other-marker" : "marker-1",
        });
      }

      await expect(
        createGoal({
          operationId: `manual:${scenario}`,
          reconciliationNowMs: 1_000,
        }),
      ).rejects.toMatchObject({
        name: "SubscriberGoalCreationOutcomeUnknownError",
      });
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    },
  );

  it("serializes concurrent reconciliation and registers the recovered post once", async () => {
    const post = createPost();
    hoisted.redisHashes.set(
      "subscriber_goal_creation_v1:manual:concurrent",
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-concurrent"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "0"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      submissionMarker: "marker-concurrent",
    });

    const results = await Promise.allSettled([
      createGoal({
        operationId: "manual:concurrent",
        reconciliationNowMs: 1_000,
      }),
      createGoal({
        operationId: "manual:concurrent",
        reconciliationNowMs: 1_000,
      }),
    ]);

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
  });

  it("waits for the next reserved slot when a recovered ID write does not commit", async () => {
    const post = createPost();
    const unrelated = { ...createPost(), id: "t3_unrelated" };
    const operationKey =
      "subscriber_goal_creation_v1:auto-next:t3_recovered-id-no-commit";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-recovered-id"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "0"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [unrelated, post]),
    });
    hoisted.reddit.getPostData.mockImplementation(async (postId: string) => ({
      submissionMarker:
        postId === post.id ? "marker-recovered-id" : "unrelated-marker",
    }));
    hoisted.state.failPostSubmittedWrite = true;

    await expect(
      createGoal({
        operationId: "auto-next:t3_recovered-id-no-commit",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      reconciliationStatus: "pending",
      reconciliationNextAt: 301_000,
    });
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    expect(
      hoisted.redisHashes.get(operationKey)?.get("postId"),
    ).toBeUndefined();

    await expect(
      createGoal({
        operationId: "auto-next:t3_recovered-id-no-commit",
        reconciliationNowMs: 300_999,
      }),
    ).rejects.toMatchObject({ reconciliationNextAt: 301_000 });
    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();

    await expect(
      createGoal({
        operationId: "auto-next:t3_recovered-id-no-commit",
        reconciliationNowMs: 301_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });
    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledTimes(2);
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
  });

  it("uses the known-post path when a recovered ID write commits before throwing", async () => {
    const post = createPost();
    const operationKey =
      "subscriber_goal_creation_v1:onboarding:recovered-id-committed";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["subredditName", "ExampleSub"],
        ["subredditId", "t5_example"],
        ["submissionMarker", "marker-committed-id"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "0"],
        ["reconciliationNextAt", "1000"],
      ]),
    );
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({
      submissionMarker: "marker-committed-id",
    });
    hoisted.reddit.getPostById.mockResolvedValue(post);
    hoisted.state.failPostSubmittedWrite = true;
    hoisted.state.commitPostSubmittedBeforeThrow = true;

    await expect(
      createGoal({
        operationId: "onboarding:recovered-id-committed",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toMatchObject({
      name: "SubscriberGoalCreationOutcomeUnknownError",
    });
    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "post_submitted",
    );
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();

    await expect(
      createGoal({
        operationId: "onboarding:recovered-id-committed",
        reconciliationNowMs: 301_000,
      }),
    ).resolves.toMatchObject({ post: { id: post.id } });
    expect(hoisted.reddit.getNewPosts).toHaveBeenCalledOnce();
    expect(hoisted.reddit.getPostById).toHaveBeenCalledWith(post.id);
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
  });

  it("does not fail successful creation when operation expiration fails", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.redis.expire.mockRejectedValue(new Error("quota unavailable"));

    await expect(
      createGoal({ operationId: "manual-v2:ttl-warning" }),
    ).resolves.toMatchObject({ post: { id: "t3_newpost" } });

    expect(hoisted.redis.expire).toHaveBeenCalledWith(
      "subscriber_goal_creation_v1:manual-v2:ttl-warning",
      86_400,
    );
  });

  it("keeps the 24-hour expiry on a manual operation whose submit outcome is unknown (#445, 5.04)", async () => {
    const operationKey = "subscriber_goal_creation_v1:manual-v2:ttl-unknown";
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("response lost"));

    await expect(
      createGoal({ operationId: "manual-v2:ttl-unknown" }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "submission_unknown",
    );
    // Every write refreshes the expiry, the unknown-outcome write included.
    const writes = hoisted.redis.hSet.mock.calls.filter(
      ([key]) => key === operationKey,
    ).length;
    const expiries = hoisted.redis.expire.mock.calls.filter(
      ([key, seconds]) => key === operationKey && seconds === 86_400,
    ).length;
    expect(writes).toBeGreaterThan(1);
    expect(expiries).toBe(writes);
    // The record must outlive every reconciliation attempt.
    expect(
      subscriberGoalCreationOperationRetentionSeconds * 1000,
    ).toBeGreaterThan(
      submissionReconciliationDelayMs.reduce((sum, delay) => sum + delay, 0),
    );
  });

  it.each([
    "auto-next:t3_source1",
    "onboarding:onboarding_subscriber_goal_v4:12345",
  ] as const)(
    "sets a 30-day expiry only on the terminal write for %s (#515)",
    async (operationId) => {
      const operationKey = `subscriber_goal_creation_v1:${operationId}`;
      hoisted.createGoalPost.mockResolvedValue(createPost());

      await expect(createGoal({ operationId })).resolves.toMatchObject({
        outcome: "created",
        post: { id: "t3_newpost" },
      });

      const expiries = hoisted.redis.expire.mock.calls.filter(
        ([key]) => key === operationKey,
      );
      expect(expiries).toEqual([
        [operationKey, terminalAutomaticCreationRetentionSeconds],
      ]);
    },
  );

  it("does not expire an AutoGoal operation while submission outcome is unknown (#515)", async () => {
    const operationId = "auto-next:t3_unknown";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("response lost"));

    await expect(createGoal({ operationId })).rejects.toBeInstanceOf(
      SubscriberGoalCreationOutcomeUnknownError,
    );

    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "submission_unknown",
    );
    expect(
      hoisted.redis.expire.mock.calls.filter(([key]) => key === operationKey),
    ).toEqual([]);
  });

  it("sets a 30-day expiry when an AutoGoal operation terminates as retired (#515)", async () => {
    const operationId = "auto-next:t3_retired_op";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "post_submitted"],
        ["postId", "t3_deleted_goal"],
        ["startedAt", "1000"],
        ["updatedAt", "1000"],
      ]),
    );
    hoisted.redisValues.set(
      "retired_subscriber_goal_v1:t3_deleted_goal",
      "deleted",
    );

    await expect(createGoal({ operationId })).resolves.toMatchObject({
      outcome: "retired",
      post: { id: "t3_deleted_goal" },
    });

    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "retired",
    );
    expect(
      hoisted.redis.expire.mock.calls.filter(([key]) => key === operationKey),
    ).toEqual([[operationKey, terminalAutomaticCreationRetentionSeconds]]);
  });

  it("sets a 30-day expiry when an AutoGoal operation terminates as superseded (#515)", async () => {
    const operationId = "auto-next:t3_superseded_op";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    hoisted.createGoalPost.mockResolvedValue(createPost());
    // Simulate a newer goal post appearing before registration completes so
    // createSubscriberGoalInternal returns outcome "superseded".
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "superseded"],
        ["postId", "t3_old_goal"],
        ["supersedingPostId", "t3_newer_goal"],
        ["completedAt", "2000"],
        ["updatedAt", "2000"],
      ]),
    );
    // Replay of a pre-upgrade superseded record with no expiry (-1) sets the 30-day TTL.
    await expect(createGoal({ operationId })).resolves.toMatchObject({
      outcome: "superseded",
      post: { id: "t3_old_goal" },
      supersedingPostId: "t3_newer_goal",
    });
    expect(
      hoisted.redis.expire.mock.calls.filter(([key]) => key === operationKey),
    ).toEqual([[operationKey, terminalAutomaticCreationRetentionSeconds]]);

    // Replay when it ALREADY has an expiry (> 0) does NOT extend the TTL.
    hoisted.redis.expire.mockClear();
    hoisted.redis.expireTime.mockResolvedValueOnce(
      Math.floor(Date.now() / 1000) + 10_000,
    );
    await expect(createGoal({ operationId })).resolves.toMatchObject({
      outcome: "superseded",
    });
    expect(
      hoisted.redis.expire.mock.calls.filter(([key]) => key === operationKey),
    ).toEqual([]);
  });

  it("sets a 30-day expiry when replaying a complete AutoGoal record with expireTime 0 and ignores expire failures (#515)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    const operationId = "auto-next:t3_complete_replay";
    const operationKey = `subscriber_goal_creation_v1:${operationId}`;
    const post = createPost();
    hoisted.reddit.getPostById.mockResolvedValue(post);
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "complete"],
        ["postId", post.id],
        ["completedAt", "2000"],
        ["updatedAt", "2000"],
        [
          "crosspostDispatchResult",
          JSON.stringify({ status: "skipped", reason: "disabled" }),
        ],
        [
          "highlightResult",
          JSON.stringify({ status: "skipped", reason: "disabled" }),
        ],
        [
          "flairResult",
          JSON.stringify({ status: "skipped", reason: "disabled" }),
        ],
      ]),
    );
    hoisted.redis.expireTime.mockResolvedValueOnce(0);

    await expect(createGoal({ operationId })).resolves.toMatchObject({
      outcome: "created",
      post: { id: post.id },
    });
    expect(
      hoisted.redis.expire.mock.calls.filter(([key]) => key === operationKey),
    ).toEqual([[operationKey, terminalAutomaticCreationRetentionSeconds]]);

    // A failed expire on replay must not throw to the caller.
    hoisted.redis.expireTime.mockResolvedValueOnce(0);
    hoisted.redis.expire.mockRejectedValueOnce(new Error("expire failed"));
    await expect(createGoal({ operationId })).resolves.toMatchObject({
      outcome: "created",
      post: { id: post.id },
    });
  });

  it("submits nothing when the operation record can't be read, then creates once on retry (#445, 5.01)", async () => {
    const operationKey = "subscriber_goal_creation_v1:manual-v2:read-fail";
    hoisted.createGoalPost.mockResolvedValue(createPost());
    hoisted.redis.hGetAll.mockRejectedValueOnce(new Error("redis unavailable"));

    await expect(
      createGoal({ operationId: "manual-v2:read-fail" }),
    ).rejects.toThrow("redis unavailable");
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.redisHashes.has(operationKey)).toBe(false);

    await expect(
      createGoal({ operationId: "manual-v2:read-fail" }),
    ).resolves.toMatchObject({ post: { id: "t3_newpost" } });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.redisHashes.get(operationKey)?.get("status")).toBe(
      "complete",
    );
  });

  it("creates distinct posts for separate attempts with identical settings", async () => {
    const firstPost = { ...createPost(), id: "t3_first" };
    const secondPost = { ...createPost(), id: "t3_second" };
    hoisted.createGoalPost
      .mockResolvedValueOnce(firstPost)
      .mockResolvedValueOnce(secondPost);

    const first = await createGoal({
      operationId: "manual-v2:attempt-one",
      ...noRetryHighlightVerification,
    });
    const second = await createGoal({
      operationId: "manual-v2:attempt-two",
      ...noRetryHighlightVerification,
    });

    expect(first.post.id).toBe("t3_first");
    expect(second.post.id).toBe("t3_second");
    expect(hoisted.createGoalPost).toHaveBeenCalledTimes(2);
  });

  it("removes an authoritative old classic highlight only after the replacement is registered and approved", async () => {
    const post = createPost();
    const oldClassic = {
      id: "t3_tracked",
      subredditId: "t5_example",
      isHighlighted: vi.fn(async () =>
        hoisted.highlightedIds.has("t3_tracked"),
      ),
      unhighlight: vi.fn(async () => {
        hoisted.highlightedIds.delete("t3_tracked");
      }),
    };
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue([
      "t3_oldtiny",
      "t3_tracked",
    ]);
    hoisted.redisHashes.set(
      "subscriber_goals",
      new Map([
        ["t3_oldtiny_post_kind", "subscribe-only-v1"],
        ["t3_oldtiny_post_height", "tiny"],
        ["t3_tracked_post_kind", "subscriber-goal-v1"],
        ["t3_tracked_post_height", "regular"],
      ]),
    );
    hoisted.highlightedIds.add("t3_oldtiny");
    hoisted.highlightedIds.add("t3_tracked");
    hoisted.reddit.getPostById.mockResolvedValue(oldClassic);

    await createGoal();

    expect(oldClassic.unhighlight).toHaveBeenCalledOnce();
    expect(hoisted.highlightedIds).toEqual(
      new Set(["t3_newpost", "t3_oldtiny"]),
    );
    const unhighlightOrder = oldClassic.unhighlight.mock.invocationCallOrder[0];
    if (unhighlightOrder === undefined)
      throw new Error("Expected the old post to be unhighlighted");
    expect(
      hoisted.registerNewSubGoalPost.mock.invocationCallOrder[0],
    ).toBeLessThan(unhighlightOrder);
    expect(post.approve.mock.invocationCallOrder[0]).toBeLessThan(
      unhighlightOrder,
    );
  });

  it("keeps a ready replacement unhighlighted when a full list cannot free the managed slot", async () => {
    const post = createPost();
    const oldClassic = {
      id: "t3_old",
      subredditId: "t5_example",
      isHighlighted: vi.fn(async () => true),
      unhighlight: vi.fn(async () => {
        throw new Error("moderator action required");
      }),
    };
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue(["t3_old"]);
    hoisted.redisHashes.set(
      "subscriber_goals",
      new Map([
        ["t3_old_post_kind", "subscriber-goal-v1"],
        ["t3_old_post_height", "regular"],
      ]),
    );
    ["t3_old", "t3_a", "t3_b", "t3_c", "t3_d", "t3_e"].forEach((id) =>
      hoisted.highlightedIds.add(id),
    );
    hoisted.reddit.getPostById.mockResolvedValue(oldClassic);

    const result = await createGoal();

    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalled();
    expect(post.approve).toHaveBeenCalled();
    expect(post.highlight).not.toHaveBeenCalled();
    expect(result.highlightResult).toMatchObject({
      status: "not_highlighted",
      errorMessage: "moderator action required",
      verifiedHighlighted: false,
      failureCategory: "cleanup",
    });
  });

  it.each([
    ["submission", "createGoalPost"],
    ["registration", "registerNewSubGoalPost"],
  ] as const)(
    "leaves existing Community Highlights untouched after a %s failure",
    async (_failureStage, mockName) => {
      const post = createPost();
      if (mockName === "createGoalPost") {
        hoisted.createGoalPost.mockRejectedValue(
          new Error("submission failed"),
        );
      } else {
        hoisted.createGoalPost.mockResolvedValue(post);
        hoisted.registerNewSubGoalPost.mockRejectedValue(
          new Error("registration failed"),
        );
      }

      await expect(createGoal()).rejects.toThrow(/failed/);

      expect(post.highlight).not.toHaveBeenCalled();
    },
  );

  it("leaves existing Community Highlights untouched when replacement approval fails", async () => {
    const post = createPost();
    post.approve.mockRejectedValue(new Error("approval failed"));
    hoisted.createGoalPost.mockResolvedValue(post);

    await expect(createGoal()).rejects.toThrow("approval failed");

    expect(post.highlight).not.toHaveBeenCalled();
  });

  it("passes runAs creation through with fallback text without post-creation fallback updates", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal({ submitAsUser: true });

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      snapshot: {
        target: 200,
        colorTheme: "red",
        headerText: null,
        afterSubscribeAction: { type: "disabled" },
        afterSubscribePreset: null,
      },
      submitAsUser: true,
      flairId: "flair_subgoal",
    });
    expect(result.post).toBe(post);
    expect(result.highlightResult.status).toBe("highlighted");
  });

  it("applies short post frame styles after creating the post", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);

    await createGoal({ postHeight: "short" });

    expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalledWith(post, "short");
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      post,
      200,
      false,
      "ExampleSub",
      "red",
      true,
      "en",
      undefined,
      "short",
      { type: "disabled" },
    );
  });

  it("applies tiny post frame styles after creating the post", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);

    await createGoal({ postHeight: "tiny", crosspost: true });

    expect(hoisted.applyGoalPostFrameStyle).toHaveBeenCalledWith(post, "tiny");
    expect(hoisted.createGoalPost).toHaveBeenCalledWith(
      expect.objectContaining({
        textFallback: "Join r/ExampleSub",
      }),
    );
    expect(hoisted.registerNewSubscribeOnlyPost).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      post,
      "ExampleSub",
      "red",
      "en",
      { type: "disabled" },
    );
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
  });

  it("creates CTA-only posts without a goal and registers their action", async () => {
    const post = createPost();
    hoisted.createGoalPost.mockResolvedValue(post);
    const action = {
      type: "link" as const,
      buttonText: "Create a New Post",
      url: "https://www.reddit.com/r/ExampleSub/submit/",
      colorTheme: "blue" as const,
    };

    await createGoal({
      postHeight: "cta",
      colorTheme: "blue",
      afterSubscribeAction: action,
    });

    expect(hoisted.createGoalPost).toHaveBeenCalledWith(
      expect.objectContaining({
        postHeight: "cta",
        textFallback: "Create a New Post",
      }),
    );
    expect(hoisted.registerNewCtaOnlyPost).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      post,
      "ExampleSub",
      "blue",
      "en",
      action,
    );
    expect(hoisted.registerNewSubscribeOnlyPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
  });

  it("rejects CTA-only posts without an actionable CTA", async () => {
    await expect(createGoal({ postHeight: "cta" })).rejects.toThrow(
      "CTA-only posts require an actionable CTA.",
    );
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("returns highlighted when delayed highlight verification later confirms the post", async () => {
    const isHighlighted = vi
      .fn()
      .mockResolvedValue(true)
      .mockResolvedValueOnce(false);
    const post = createPost({ isHighlighted });
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal({
      highlightVerification: { maxWaitMs: 5, intervalMs: 1 },
    });

    expect(post.highlight).toHaveBeenCalledTimes(1);
    expect(post.highlight).toHaveBeenCalledWith();
    expect(isHighlighted.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(result.post).toBe(post);
    expect(result.highlightResult).toMatchObject({
      status: "highlighted",
      verifiedHighlighted: true,
    });
  });

  it("requires list confirmation when highlight throws but post verification becomes true", async () => {
    const post = createPost({
      highlight: vi.fn(async () => {
        throw new Error("highlight slots full");
      }),
      isHighlighted: vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true),
    });
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal({
      highlightVerification: { maxWaitMs: 5, intervalMs: 1 },
    });

    expect(result.post).toBe(post);
    expect(result.highlightResult).toMatchObject({
      status: "not_highlighted",
      verifiedHighlighted: false,
    });
  });

  it("returns not_highlighted when highlight throws and verification never confirms success", async () => {
    const post = createPost({
      highlight: vi.fn(async () => {
        throw new Error("highlight slots full");
      }),
      isHighlighted: vi.fn(() => false),
    });
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal(noRetryHighlightVerification);

    expect(post.highlight).toHaveBeenCalledTimes(1);
    expect(post.highlight).toHaveBeenCalledWith();
    expect(post.isHighlighted).toHaveBeenCalled();
    expect(result.post).toBe(post);
    expect(result.highlightResult).toMatchObject({
      status: "not_highlighted",
      errorMessage: "highlight slots full",
      verifiedHighlighted: false,
    });
  });

  it("reports an unverified highlight when the list and post state disagree", async () => {
    const post = createPost({
      isHighlighted: vi.fn(() => false),
    });
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal(noRetryHighlightVerification);

    expect(result.post).toBe(post);
    expect(result.highlightResult).toMatchObject({
      status: "highlighted",
      verifiedHighlighted: false,
    });
  });

  it("reports an unverified highlight when post verification throws", async () => {
    const post = createPost({
      isHighlighted: vi.fn(() => {
        throw new Error("verification unavailable");
      }),
    });
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal(noRetryHighlightVerification);

    expect(result.post).toBe(post);
    expect(result.highlightResult).toMatchObject({
      status: "highlighted",
      errorMessage: "verification unavailable",
    });
  });

  it("verifies highlight state on the created post", async () => {
    const post = createPost({
      isHighlighted: vi.fn(() => true),
    });
    hoisted.createGoalPost.mockResolvedValue(post);

    const result = await createGoal();

    expect(post.isHighlighted).toHaveBeenCalled();
    expect(result.post).toBe(post);
    expect(result.highlightResult).toMatchObject({
      status: "highlighted",
      verifiedHighlighted: true,
    });
  });

  it.each(["regular", "tiny", "cta"] as const)(
    "defers highlight verification when the request deadline is reached for %s (R-W4-02)",
    async (postHeight) => {
      let nowMs = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
      const post = createPost({ isHighlighted: vi.fn(() => true) });
      hoisted.createGoalPost.mockImplementation(async () => {
        nowMs += 21_000;
        return post;
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        const result = await createGoal({
          postHeight,
          ...(postHeight === "cta"
            ? {
                afterSubscribeAction: {
                  type: "link" as const,
                  buttonText: "Visit",
                  url: "https://example.com",
                  colorTheme: "blue" as const,
                },
              }
            : {}),
          requestDeadlineMs: nowMs + 20_000,
        });
        expect(post.approve).toHaveBeenCalledOnce();
        expect(post.highlight).not.toHaveBeenCalled();
        expect(result.highlightResult).toMatchObject({
          status: "not_highlighted",
          failureCategory: "write",
        });
        expect(
          info.mock.calls.some((args) =>
            String(args[0]).includes("goal_highlight_deferred_for_budget"),
          ),
        ).toBe(true);
      } finally {
        info.mockRestore();
        nowSpy.mockRestore();
      }
    },
  );

  it("still highlights when time remains before the request deadline (R-W4-02 guard)", async () => {
    const post = createPost({ isHighlighted: vi.fn(() => true) });
    hoisted.createGoalPost.mockResolvedValue(post);
    const result = await createGoal({
      requestDeadlineMs: Date.now() + 20_000,
    });
    expect(post.approve).toHaveBeenCalledOnce();
    expect(post.highlight).toHaveBeenCalledOnce();
    expect(result.highlightResult).toMatchObject({
      status: "highlighted",
      verifiedHighlighted: true,
    });
  });

  it("logs subscriber_goal_permission_preflight_failed when Manage Posts permission is missing", async () => {
    hoisted.getModPermissionsForSubreddit.mockResolvedValue(["flair"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(createGoal()).rejects.toMatchObject({
        name: "SubscriberGoalModeratorPermissionError",
      });
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(
        warn.mock.calls.some((args) =>
          String(args[0]).includes(
            "subscriber_goal_permission_preflight_failed",
          ),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("defers concurrent reconciliation when the operation lock is already held", async () => {
    const operationKey = "subscriber_goal_creation_v1:manual:op-lock-busy";
    hoisted.redisHashes.set(
      operationKey,
      new Map([
        ["status", "submission_unknown"],
        ["submissionMarker", "marker-op-lock"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
      ]),
    );
    hoisted.redisValues.set(`${operationKey}:lock`, "other-owner-token");
    await expect(
      createGoal({
        operationId: "manual:op-lock-busy",
        reconciliationNowMs: 1_000,
      }),
    ).rejects.toThrow(/already in progress/i);
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    expect(hoisted.redisValues.get(`${operationKey}:lock`)).toBe(
      "other-owner-token",
    );
  });
});
