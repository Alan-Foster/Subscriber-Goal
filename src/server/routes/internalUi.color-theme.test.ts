import { captureUiRoutes } from "./internalUi.testHelpers";
import { diagnosticLines } from "../testing/diagnosticLines";
import type { Request, Response, Router } from "express";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { getLanguageMetadata } from "../../shared/i18n/catalog";
import { formNames, internalRoutes } from "../../shared/routes";
import { unhandledRequestErrorHandler } from "../utils/requestErrorBoundary";
import { subGoalLanguages } from "../../shared/subGoalPostI18n";

const hoisted = vi.hoisted(() => ({
  redisValues: new Map<string, string>(),
  redisHashes: new Map<string, Map<string, string>>(),
  redisSortedSets: new Map<string, Map<string, number>>(),
  highlightedPostIds: [] as string[],
  context: {
    postId: "t3_post",
    subredditName: "ExampleSub",
    userId: "t2_mod",
  },
  reddit: {
    getCurrentSubreddit: vi.fn(),
    getAppUser: vi.fn(),
    getPostById: vi.fn(),
    getNewPosts: vi.fn(),
    getPostData: vi.fn(),
    getCurrentUsername: vi.fn(),
    getCurrentUser: vi.fn(),
    getModerators: vi.fn(),
    getUserById: vi.fn(),
    getUserByUsername: vi.fn(),
    submitPost: vi.fn(),
    modMail: {
      createModNotification: vi.fn(),
    },
    sendPrivateMessage: vi.fn(),
  },
  getModPermissionsForSubreddit: vi.fn(),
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
    zRem: vi.fn(),
    zAdd: vi.fn(),
    zRange: vi.fn(),
    zScore: vi.fn(),
    expire: vi.fn(),
    watch: vi.fn(),
  },
  getAppSettings: vi.fn(),
  getSavedSubredditDisplayName: vi.fn(),
  setSavedSubredditDisplayName: vi.fn(),
  createGoalPost: vi.fn(),
  registerNewSubGoalPost: vi.fn(),
  registerNewSubscribeOnlyPost: vi.fn(),
  registerNewCtaOnlyPost: vi.fn(),
  setSubredditDisplayNameForPost: vi.fn(),
  cancelAllAutoCreateNextGoals: vi.fn(),

  getTrackedPosts: vi.fn(),
  getQueuedUpdates: vi.fn(),
  queueUpdate: vi.fn(),
  getSubscriberGoalCandidatePostIds: vi.fn(),
  ensureSubscriberGoalPostFlair: vi.fn(),
  applyGoalPostFrameStyle: vi.fn(),
  removeSubscriberGoalPost: vi.fn(),
  dispatchPostAction: vi.fn(),
  cancelUpdates: vi.fn(),
  untrackPost: vi.fn(),
  deletePost: vi.fn(),
  isSubredditBlacklisted: vi.fn(),
  checkAppAccountHealth: vi.fn(),
}));

vi.mock("@devvit/web/server", () => ({
  context: hoisted.context,
  reddit: hoisted.reddit,
  redis: hoisted.redis,
}));

vi.mock("../settings", () => ({
  getAppSettings: hoisted.getAppSettings,
}));

vi.mock("../core/post", () => ({
  applyGoalPostFrameStyle: hoisted.applyGoalPostFrameStyle,
  createGoalPost: hoisted.createGoalPost,
}));

vi.mock("../data/subGoalData", () => ({
  autoCreateNextGoalSuccessorsKey: "auto_create_next_goal_v1_successors",
  autoCreateNextGoalQueueKey: "auto_create_next_goal_v1_queue",
  autoCreateNextGoalRetryAttemptsKey: "auto_create_next_goal_v1_retries",
  autoCreateNextGoalExhaustedKey: "auto_create_next_goal_v1_exhausted",
  subscriberGoalsKey: "subscriber_goals",
  subscriberGoalPostFieldSuffixes: ["_goal"],
  postKindSuffix: "_post_kind",
  postHeightSuffix: "_post_height",
  postCompletedTimeSuffix: "_completed_time",
  cancelAllAutoCreateNextGoals: hoisted.cancelAllAutoCreateNextGoals,
  cancelAutoCreateNextGoal: vi.fn(),

  registerNewSubGoalPost: hoisted.registerNewSubGoalPost,
  registerNewSubscribeOnlyPost: hoisted.registerNewSubscribeOnlyPost,
  registerNewCtaOnlyPost: hoisted.registerNewCtaOnlyPost,
  setSubredditDisplayNameForPost: hoisted.setSubredditDisplayNameForPost,
}));

vi.mock("../data/subredditDisplayNameData", () => ({
  getSavedSubredditDisplayName: hoisted.getSavedSubredditDisplayName,
  setSavedSubredditDisplayName: hoisted.setSavedSubredditDisplayName,
}));

vi.mock("../data/updaterData", () => ({
  cancelUpdates: hoisted.cancelUpdates,
  getQueuedUpdates: hoisted.getQueuedUpdates,
  getTrackedPosts: hoisted.getTrackedPosts,
  queueUpdate: hoisted.queueUpdate,
  untrackPost: hoisted.untrackPost,
}));

vi.mock("../data/crosspostData", () => ({
  dispatchPostAction: hoisted.dispatchPostAction,
}));

vi.mock("../data/subscriberGoalPostRegistry", () => ({
  removeSubscriberGoalPost: hoisted.removeSubscriberGoalPost,
}));

vi.mock("../data/subscriberGoalCandidates", () => ({
  getSubscriberGoalCandidatePostIds: hoisted.getSubscriberGoalCandidatePostIds,
}));

vi.mock("../core/subscriberGoalPostFlair", () => ({
  ensureSubscriberGoalPostFlair: hoisted.ensureSubscriberGoalPostFlair,
}));

vi.mock("../core/appAccountHealth", () => ({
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

import { registerInternalUiRoutes } from "./internalUi";

type RouteHandler = (req: Request, res: Response) => void | Promise<void>;

function testDraftKey(creationAttemptId = "create-goal-test123"): string {
  return `create_goal_draft_v5:t2_mod:${creationAttemptId}`;
}

// Draft writes longer than the normal 30-minute lifetime, in minutes.
function isLongDraftWrite(options: unknown): boolean {
  const expiration = (options as { expiration?: Date } | undefined)?.expiration;
  return (
    expiration instanceof Date &&
    expiration.getTime() - Date.now() > 31 * 60 * 1000
  );
}

function keptDraftLifetimesMinutes(): number[] {
  return hoisted.redis.set.mock.calls
    .filter(
      ([key, , options]) => key === testDraftKey() && isLongDraftWrite(options),
    )
    .map(([, , options]) =>
      Math.round(
        ((options as { expiration: Date }).expiration.getTime() - Date.now()) /
          60_000,
      ),
    );
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function finishTinyDraft(
  routes: Map<string, RouteHandler>,
  creationAttemptId: string,
): Promise<ReturnType<typeof vi.fn>> {
  await routes.get(internalRoutes.forms.createSubscribeOnly)?.(
    {
      body: {
        [`postTitle__creation_attempt__${creationAttemptId}`]: "Welcome!",
        colorTheme: ["red"],
        afterSubscribePreset: ["top-post-day"],
      },
    } as Request,
    { json: vi.fn() } as unknown as Response,
  );
  const finalJson = vi.fn();
  await routes.get(internalRoutes.forms.createSubscribeOnlyFollowUp)?.(
    {
      body: {
        [`afterSubscribeButtonText__creation_attempt__${creationAttemptId}`]:
          "View the Top Post Today",
      },
    } as Request,
    { json: finalJson } as unknown as Response,
  );
  return finalJson;
}

function createRouteHarness(): Map<string, RouteHandler> {
  const userId = hoisted.context.userId;
  if (
    userId &&
    ![...hoisted.redisValues.keys()].some((key) =>
      key.startsWith(`create_goal_draft_v5:${userId}:`),
    )
  ) {
    seedCreateGoalDraft("regular", "en");
  }
  const routes = new Map<string, RouteHandler>();
  const router = {
    post: (path: string, handler: RouteHandler) => {
      routes.set(path, async (req, res) => {
        const carrierByPath: Record<string, string> = {
          [internalRoutes.forms.createGoalSetup]: "postHeight",
          [internalRoutes.forms.createSubscriberGoal]: "postTitle",
          [internalRoutes.forms.createSubscribeOnly]: "postTitle",
          [internalRoutes.forms.createCtaOnly]: "postTitle",
          [internalRoutes.forms.createSubscriberGoalFollowUp]:
            "afterSubscribeButtonText",
          [internalRoutes.forms.createSubscribeOnlyFollowUp]:
            "afterSubscribeButtonText",
          [internalRoutes.forms.createCtaOnlyFollowUp]:
            "afterSubscribeButtonText",
        };
        const carrier = carrierByPath[path];
        const body = req.body as Record<string, unknown> | undefined;
        if (path === internalRoutes.forms.createGoalSetup) {
          const encodedAttempt = Object.keys(body ?? {})
            .find((key) => key.startsWith("postHeight__creation_attempt__"))
            ?.split("postHeight__creation_attempt__")[1];
          const draftKey = encodedAttempt
            ? `create_goal_draft_v5:${hoisted.context.userId}:${encodedAttempt}`
            : [...hoisted.redisValues.keys()].find(
                (key) =>
                  key.startsWith(
                    `create_goal_draft_v5:${hoisted.context.userId}:`,
                  ) && !key.endsWith(":lease"),
              );
          const rawDraft = draftKey
            ? hoisted.redisValues.get(draftKey)
            : undefined;
          if (rawDraft && !encodedAttempt) {
            const draft = JSON.parse(rawDraft) as {
              creationAttemptId?: string;
            };
            hoisted.redisValues.set(
              draftKey!,
              JSON.stringify({
                version: 5,
                stage: "setup",
                creationAttemptId: draft.creationAttemptId,
              }),
            );
          }
        }
        if (
          carrier &&
          body &&
          !Object.keys(body).some((key) =>
            key.startsWith(`${carrier}__creation_attempt__`),
          )
        ) {
          const draftKey = [...hoisted.redisValues.keys()].find(
            (key) =>
              key.startsWith(
                `create_goal_draft_v5:${hoisted.context.userId}:`,
              ) && !key.endsWith(":lease"),
          );
          const rawDraft = draftKey
            ? hoisted.redisValues.get(draftKey)
            : undefined;
          const attemptId = rawDraft
            ? (JSON.parse(rawDraft).creationAttemptId as string | undefined)
            : undefined;
          if (attemptId) {
            body[`${carrier}__creation_attempt__${attemptId}`] = body[carrier];
            delete body[carrier];
          }
        }
        const testResponse = {
          ...res,
          json: (payload: unknown) => {
            const response = payload as {
              showForm?: { form?: { fields?: Array<{ name?: string }> } };
            };
            for (const field of response.showForm?.form?.fields ?? []) {
              if (field.name?.includes("__creation_attempt__")) {
                field.name = field.name.slice(
                  0,
                  field.name.indexOf("__creation_attempt__"),
                );
              }
            }
            return res.json(payload);
          },
        } as Response;
        await handler(req, testResponse);
      });
    },
  } as unknown as Router;
  registerInternalUiRoutes(router);
  return routes;
}

function seedCreateGoalDraft(
  postHeight: "regular" | "short" | "tiny" | "cta",
  language: string,
  options: {
    postTitle?: string;
    colorTheme?: "red" | "blue" | "green" | "pink";
    subscriberGoal?: number;
    crosspost?: boolean;
    afterSubscribePreset?:
      | "web-link"
      | "discord"
      | "top-post-day"
      | "wiki"
      | "create-post"
      | "share-picture"
      | "newest-post";
    autoCreateNextGoal?: boolean;
    customDeveloperField?: string;
    stage?: "setup" | "details" | "follow-up";
    subredditDisplayName?: string;
    creationAttemptId?: string;
  } = {},
): void {
  const base = {
    version: 5,
    stage: options.stage ?? "follow-up",
    creationAttemptId: options.creationAttemptId ?? "create-goal-test123",
    postHeight,
    language,
    subredditDisplayName: options.subredditDisplayName ?? "ExampleSub",
    customDeveloperField: options.customDeveloperField ?? "",
  };
  const details =
    postHeight === "tiny"
      ? {
          kind: "subscribe-only",
          postTitle: options.postTitle ?? "Welcome!",
          colorTheme: options.colorTheme ?? "red",
          afterSubscribePreset: options.afterSubscribePreset ?? "top-post-day",
        }
      : postHeight === "cta"
        ? {
            kind: "cta-only",
            postTitle: options.postTitle ?? "Welcome!",
            afterSubscribePreset:
              options.afterSubscribePreset ?? "top-post-day",
          }
        : {
            kind: "subscriber-goal",
            postTitle: options.postTitle ?? "Welcome!",
            subscriberGoal: options.subscriberGoal ?? 200,
            colorTheme: options.colorTheme ?? "red",
            crosspost: options.crosspost ?? false,
            afterSubscribePreset:
              options.afterSubscribePreset ?? "top-post-day",
            autoCreateNextGoal: options.autoCreateNextGoal ?? true,
          };
  hoisted.redisValues.set(
    `create_goal_draft_v5:${hoisted.context.userId}:${base.creationAttemptId}`,
    JSON.stringify(base.stage === "follow-up" ? { ...base, details } : base),
  );
}

const expectedGoalSnapshot = {
  target: 200,
  colorTheme: "red",
  headerText: null,
  afterSubscribeAction: {
    type: "top-post-day",
    buttonText: "View the Top Post Today",
    colorTheme: "blue",
  },
  afterSubscribePreset: "top-post-day",
};

describe("internalUi color theme create goal routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.redisValues.clear();
    hoisted.redisHashes.clear();
    hoisted.redisSortedSets.clear();
    hoisted.highlightedPostIds.splice(0);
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
    hoisted.redis.zRem.mockImplementation(
      async (key: string, members: string[]) => {
        const sortedSet = hoisted.redisSortedSets.get(key);
        if (!sortedSet) return 0;
        let removed = 0;
        for (const member of members) {
          if (sortedSet.delete(member)) removed += 1;
        }
        return removed;
      },
    );
    hoisted.redis.zAdd.mockImplementation(async (key, entry) => {
      const sortedSet =
        hoisted.redisSortedSets.get(key) ?? new Map<string, number>();
      sortedSet.set(entry.member, entry.score);
      hoisted.redisSortedSets.set(key, sortedSet);
    });
    hoisted.redis.zRange.mockImplementation(
      async (
        key: string,
        start: number,
        stop: number,
        options?: { reverse?: boolean },
      ) => {
        const sortedSet = hoisted.redisSortedSets.get(key);
        if (!sortedSet) return [];
        const entries = [...sortedSet.entries()]
          .map(([member, score]) => ({ member, score }))
          .sort((a, b) =>
            options?.reverse ? b.score - a.score : a.score - b.score,
          );
        const end = stop < 0 ? entries.length + stop + 1 : stop + 1;
        return entries.slice(Math.max(0, start), Math.max(0, end));
      },
    );
    hoisted.redis.zScore.mockImplementation(
      async (key: string, member: string) =>
        hoisted.redisSortedSets.get(key)?.get(member),
    );
    hoisted.redis.expire.mockResolvedValue(undefined);
    hoisted.redis.watch.mockImplementation(async () => {
      let queuedDelete: string | undefined;
      let queuedHashWrite: (() => Promise<unknown>) | undefined;
      let queuedSortedSetWrite: (() => Promise<unknown>) | undefined;
      let queuedCommand = false;
      const transaction = {
        multi: vi.fn(async () => undefined),
        del: vi.fn(async (key: string) => {
          queuedDelete = key;
          return transaction;
        }),
        hDel: vi.fn(async () => {
          queuedCommand = true;
          return transaction;
        }),
        hSet: vi.fn(async (key: string, fields: Record<string, string>) => {
          queuedHashWrite = () => hoisted.redis.hSet(key, fields);
          return transaction;
        }),
        zAdd: vi.fn(
          async (key: string, entry: { member: string; score: number }) => {
            queuedSortedSetWrite = () => hoisted.redis.zAdd(key, entry);
            return transaction;
          },
        ),
        zRem: vi.fn(async () => {
          queuedCommand = true;
          return transaction;
        }),
        exec: vi.fn(async () => {
          if (queuedDelete) hoisted.redisValues.delete(queuedDelete);
          await queuedHashWrite?.();
          await queuedSortedSetWrite?.();
          return queuedDelete ||
            queuedCommand ||
            queuedHashWrite ||
            queuedSortedSetWrite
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
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "public",
      nsfw: false,
      getHighlightedPosts: vi.fn(async () =>
        hoisted.highlightedPostIds.map((postId) => ({ postId })),
      ),
      reorderHighlightedPosts: vi.fn(async (postIds: readonly string[]) => {
        hoisted.highlightedPostIds.splice(0, Infinity, ...postIds);
      }),
    });
    hoisted.reddit.getAppUser.mockResolvedValue({
      username: "subscriber-goal",
      getModPermissionsForSubreddit: hoisted.getModPermissionsForSubreddit,
    });
    hoisted.getModPermissionsForSubreddit.mockResolvedValue(["all"]);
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
    hoisted.isSubredditBlacklisted.mockResolvedValue(false);
    hoisted.reddit.getCurrentUsername.mockResolvedValue("ExampleMod");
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
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => []),
    });
    hoisted.reddit.getPostData.mockResolvedValue(undefined);
    hoisted.dispatchPostAction.mockResolvedValue(undefined);
    hoisted.cancelUpdates.mockResolvedValue(undefined);
    hoisted.untrackPost.mockResolvedValue(undefined);
    hoisted.removeSubscriberGoalPost.mockResolvedValue(undefined);
    hoisted.reddit.getUserById.mockResolvedValue(undefined);
    hoisted.reddit.getUserByUsername.mockResolvedValue(undefined);
    hoisted.reddit.submitPost.mockResolvedValue({
      id: "t3_selfpost",
      permalink: "/user/ExampleMod/comments/selfpost/subscriber_goal_test/",
    });
    hoisted.reddit.modMail.createModNotification.mockResolvedValue(
      "modmail-id",
    );
    hoisted.reddit.sendPrivateMessage.mockResolvedValue(undefined);
    hoisted.getAppSettings.mockReturnValue({ promoSubreddit: "SubGoal" });
    hoisted.getSavedSubredditDisplayName.mockResolvedValue(undefined);
    hoisted.createGoalPost.mockResolvedValue({
      id: "t3_newpost",
      subredditName: "ExampleSub",
      subredditId: "t5_example",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      title: "Welcome!",
      permalink: "/r/ExampleSub/comments/newpost/welcome/",
      approve: vi.fn(),
      highlight: vi.fn(async () => {
        if (!hoisted.highlightedPostIds.includes("t3_newpost")) {
          hoisted.highlightedPostIds.push("t3_newpost");
        }
      }),
      unhighlight: vi.fn(async () => {
        const index = hoisted.highlightedPostIds.indexOf("t3_newpost");
        if (index >= 0) hoisted.highlightedPostIds.splice(index, 1);
      }),
      isHighlighted: vi.fn(async () =>
        hoisted.highlightedPostIds.includes("t3_newpost"),
      ),
    });
    hoisted.registerNewSubGoalPost.mockResolvedValue({ status: "skipped" });
    hoisted.registerNewSubscribeOnlyPost.mockResolvedValue({
      status: "skipped",
    });
    hoisted.registerNewCtaOnlyPost.mockResolvedValue({ status: "skipped" });

    hoisted.getTrackedPosts.mockResolvedValue([]);
    hoisted.getQueuedUpdates.mockResolvedValue([]);
    hoisted.getSubscriberGoalCandidatePostIds.mockResolvedValue(["t3_post"]);
    hoisted.ensureSubscriberGoalPostFlair.mockResolvedValue({
      id: "flair_subgoal",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("registers all deletion and erasure endpoints through the existing registrar", () => {
    const routes = captureUiRoutes(registerInternalUiRoutes);
    for (const route of [
      internalRoutes.menu.deleteGoal,
      internalRoutes.forms.deleteGoal,
      internalRoutes.menu.eraseData,
      internalRoutes.forms.eraseData,
      internalRoutes.menu.eraseMyData,
      internalRoutes.forms.eraseMyData,
    ]) {
      expect(routes.get(route)).toBeTypeOf("function");
    }
  });

  it("opens the numbered setup form with language, capitalization, and height", async () => {
    const routes = createRouteHarness();
    hoisted.redisValues.clear();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.menu.createGoal)?.({} as Request, res);

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: {
          title: string;
          description?: string;
          acceptLabel: string;
          fields: Array<{
            name: string;
            type: string;
            label?: string;
            helpText?: string;
            required?: boolean;
            defaultValue?: unknown;
            options?: Array<{ label: string; value: string }>;
          }>;
        };
      };
    };
    const fields = response.showForm.form.fields;
    expect(response.showForm.name).toBe(formNames.createGoalSetup);
    expect(response.showForm.form.title).toBe(
      "Sub Goal - Step 1/3 - Choose Post Type",
    );
    expect(response.showForm.form.acceptLabel).toBe("Next");
    expect(response.showForm.form.description).toBe(
      "Choose your Post Type and Language.",
    );
    expect(fields.find((field) => field.name === "postHeight")).toMatchObject({
      type: "select",
      helpText: "Choose a Subscriber Goal format.",
      defaultValue: ["regular"],
      options: [
        { label: "Full Subscriber Goal", value: "regular" },
        { label: "Short Subscriber Goal", value: "short" },
        {
          label: "Join Button Only",
          value: "tiny",
        },
        {
          label: "Action Button Only",
          value: "cta",
        },
      ],
    });
    expect(fields.find((field) => field.name === "language")).toMatchObject({
      type: "select",
      defaultValue: ["en"],
      options: subGoalLanguages.map((language) => ({
        label: getLanguageMetadata(language).label,
        value: language,
      })),
    });
    expect(fields.map((field) => field.name)).toEqual([
      "language",
      "subredditDisplayName",
      "postHeight",
    ]);
    expect(hoisted.reddit.getCurrentSubreddit).toHaveBeenCalled();
    const createdDraft = [...hoisted.redisValues.entries()].find(([key]) =>
      key.startsWith("create_goal_draft_v5:t2_mod:"),
    )?.[1];
    expect(JSON.parse(createdDraft!)).toMatchObject({
      version: 5,
      stage: "setup",
      creationAttemptId: expect.any(String),
    });
  });

  it("pre-selects a supported subreddit language in the setup form", async () => {
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "public",
      nsfw: false,
      language: "hi",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.menu.createGoal)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const fields = json.mock.calls[0]?.[0].showForm.form.fields as Array<{
      name: string;
      defaultValue?: unknown;
    }>;
    expect(fields.find((field) => field.name === "language")).toMatchObject({
      defaultValue: ["hi"],
    });
  });

  it.each(["pa", "mr"] as const)(
    "pre-selects the %s subreddit language in the setup form",
    async (language) => {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        type: "public",
        nsfw: false,
        language,
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.menu.createGoal)?.(
        {} as Request,
        { json } as unknown as Response,
      );

      const fields = json.mock.calls[0]?.[0].showForm.form.fields as Array<{
        name: string;
        defaultValue?: unknown;
      }>;
      expect(fields.find((field) => field.name === "language")).toMatchObject({
        defaultValue: [language],
      });
    },
  );

  it.each(["pt-BR", "pt-br", "pt_BR"] as const)(
    "normalizes the %s subreddit language to stored Portuguese",
    async (language) => {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        type: "public",
        nsfw: false,
        language,
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.menu.createGoal)?.(
        {} as Request,
        { json } as unknown as Response,
      );

      const fields = json.mock.calls[0]?.[0].showForm.form.fields as Array<{
        name: string;
        defaultValue?: unknown;
      }>;
      expect(fields.find((field) => field.name === "language")).toMatchObject({
        defaultValue: ["pt"],
      });
    },
  );

  it("opens the CTA shortcut with CTA selected by default", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.menu.createCta)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const form = json.mock.calls[0]?.[0].showForm.form as {
      description?: string;
      fields: Array<{
        name: string;
        defaultValue?: unknown;
        helpText?: string;
      }>;
    };
    expect(form.description).toBe("Choose your Post Type and Language.");
    expect(
      form.fields.find((field) => field.name === "postHeight"),
    ).toMatchObject({
      defaultValue: ["cta"],
      helpText: "Choose a Subscriber Goal format.",
    });
  });

  it("reuses one attempt ID when the initial setup form is double-submitted", async () => {
    const routes = createRouteHarness();
    hoisted.redisValues.clear();
    const menuJson = vi.fn();
    await routes.get(internalRoutes.menu.createGoal)?.(
      {} as Request,
      { json: menuJson } as unknown as Response,
    );
    const openedDraft = [...hoisted.redisValues.values()]
      .map((value) => JSON.parse(value) as { creationAttemptId?: string })
      .find((draft) => draft.creationAttemptId) as {
      creationAttemptId: string;
    };
    const submit = () => {
      const json = vi.fn();
      return routes
        .get(internalRoutes.forms.createGoalSetup)?.(
          {
            body: {
              language: ["en"],
              subredditDisplayName: "ExampleSub",
              postHeight: ["tiny"],
            },
          } as Request,
          { json } as unknown as Response,
        )
        ?.then(() => json);
    };

    const firstJson = await submit();
    const secondJson = await submit();
    const savedDraft = JSON.parse(
      hoisted.redisValues.get(testDraftKey(openedDraft.creationAttemptId))!,
    ) as { creationAttemptId: string; stage: string };

    expect(savedDraft).toMatchObject({
      creationAttemptId: openedDraft.creationAttemptId,
      stage: "details",
    });
    expect(firstJson).toHaveBeenCalledWith(
      expect.objectContaining({
        showForm: expect.objectContaining({
          name: formNames.createSubscribeOnly,
        }),
      }),
    );
    expect(secondJson).toHaveBeenCalledWith(
      expect.objectContaining({
        showForm: expect.objectContaining({
          name: formNames.createSubscribeOnly,
        }),
      }),
    );
  });

  it("gives each newly opened setup form a new attempt ID", async () => {
    const routes = createRouteHarness();
    hoisted.redisValues.clear();
    const response = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.menu.createGoal)?.({} as Request, response);
    const firstKey = [...hoisted.redisValues.keys()].find((key) =>
      key.startsWith("create_goal_draft_v5:t2_mod:"),
    )!;
    await routes.get(internalRoutes.menu.createGoal)?.({} as Request, response);
    const keys = [...hoisted.redisValues.keys()].filter((key) =>
      key.startsWith("create_goal_draft_v5:t2_mod:"),
    );

    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(firstKey);
  });

  it("rejects a stale setup callback without replacing the newer draft", async () => {
    const routes = createRouteHarness();
    hoisted.redisValues.clear();
    const response = { json: vi.fn() } as unknown as Response;
    await routes.get(internalRoutes.menu.createGoal)?.({} as Request, response);
    const currentKey = [...hoisted.redisValues.keys()].find((key) =>
      key.startsWith("create_goal_draft_v5:t2_mod:"),
    )!;
    const currentDraft = hoisted.redisValues.get(currentKey)!;

    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["en"],
          subredditDisplayName: "ExampleSub",
          "postHeight__creation_attempt__create-goal-stale12": ["tiny"],
        },
      } as Request,
      response,
    );

    expect(response.json).toHaveBeenLastCalledWith({
      showToast: expect.stringContaining("This form has expired"),
    });
    expect(hoisted.redisValues.get(currentKey)).toBe(currentDraft);
  });

  it("falls back to English for an unsupported subreddit language", async () => {
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "public",
      nsfw: false,
      language: "ja",
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.menu.createGoal)?.(
      {} as Request,
      { json } as unknown as Response,
    );

    const fields = json.mock.calls[0]?.[0].showForm.form.fields as Array<{
      name: string;
      defaultValue?: unknown;
    }>;
    expect(fields.find((field) => field.name === "language")).toMatchObject({
      defaultValue: ["en"],
    });
  });

  it("stores setup choices and opens the Regular/Short details form", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["es"],
          subredditDisplayName: "EXAMPLEsub",
          postHeight: ["short"],
          customDeveloperField: 'header="Special Header"',
        },
      } as Request,
      res,
    );

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: {
          fields: Array<{
            name: string;
            defaultValue?: unknown;
            disabled?: boolean;
            options?: Array<{ label: string; value: string }>;
          }>;
        };
      };
    };
    expect(response.showForm.name).toBe(formNames.createSubscriberGoal);
    expect(response.showForm.form.fields.map((field) => field.name)).toEqual([
      "postTitle",
      "subscriberGoal",
      "colorTheme",
      "afterSubscribePreset",
      "crosspost",
    ]);
    expect(
      response.showForm.form.fields.find((field) => field.name === "postTitle"),
    ).toMatchObject({ defaultValue: "¡Bienvenido a r/\u200BEXAMPLEsub!" });
    expect(
      response.showForm.form.fields.find(
        (field) => field.name === "subscriberGoal",
      ),
    ).toMatchObject({ defaultValue: 150 });
    expect(
      response.showForm.form.fields.find(
        (field) => field.name === "colorTheme",
      ),
    ).toMatchObject({
      defaultValue: ["red"],
      options: [
        { label: "Red", value: "red" },
        { label: "Blue", value: "blue" },
        { label: "Green", value: "green" },
        { label: "Purple", value: "purple" },
        { label: "Pink", value: "pink" },
      ],
    });
    expect(
      response.showForm.form.fields.find((field) => field.name === "crosspost"),
    ).toMatchObject({ defaultValue: true });
    expect(
      response.showForm.form.fields.find(
        (field) => field.name === "afterSubscribePreset",
      ),
    ).toMatchObject({
      defaultValue: ["top-post-day"],
      options: [
        { label: "View the Top Post Today", value: "top-post-day" },
        { label: "View the Most Recent Post", value: "newest-post" },
        { label: "Create a New Text Post", value: "create-post" },
        { label: "Create a New Image Post", value: "share-picture" },
        { label: "Link to a Discord Server", value: "discord" },
        { label: "Link to a Webpage URL", value: "web-link" },
        { label: "Link to the Subreddit Wiki", value: "wiki" },
      ],
    });
    expect(
      response.showForm.form.fields.some(
        (field) => field.name === "autoCreateNextGoal",
      ),
    ).toBe(false);
    expect(hoisted.redis.set).toHaveBeenCalledWith(
      testDraftKey(),
      JSON.stringify({
        version: 5,
        stage: "details",
        creationAttemptId: "create-goal-test123",
        language: "es",
        postHeight: "short",
        subredditDisplayName: "EXAMPLEsub",
        customDeveloperField: "",
      }),
      { expiration: expect.any(Date) },
    );
  });

  it("opens a Tiny details form without goal-only fields", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["en"],
          subredditDisplayName: "ExampleSub",
          postHeight: ["tiny"],
        },
      } as Request,
      res,
    );

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: {
          fields: Array<{
            name: string;
            helpText?: string;
            defaultValue?: unknown;
          }>;
        };
      };
    };
    expect(response.showForm.name).toBe(formNames.createSubscribeOnly);
    expect(response.showForm.form.fields.map((field) => field.name)).toEqual([
      "postTitle",
      "colorTheme",
      "afterSubscribePreset",
    ]);
    expect(
      response.showForm.form.fields.find((field) => field.name === "colorTheme")
        ?.helpText,
    ).not.toContain("progress bar");
    expect(
      response.showForm.form.fields.find(
        (field) => field.name === "afterSubscribePreset",
      ),
    ).toMatchObject({ defaultValue: ["top-post-day"] });
  });

  it("opens a CTA-only details form with title and action type only", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["en"],
          subredditDisplayName: "ExampleSub",
          postHeight: ["cta"],
        },
      } as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: { fields: Array<{ name: string; defaultValue?: unknown }> };
      };
    };
    expect(response.showForm.name).toBe(formNames.createCtaOnly);
    expect(response.showForm.form.fields.map((field) => field.name)).toEqual([
      "postTitle",
      "afterSubscribePreset",
    ]);
    expect(
      response.showForm.form.fields.find(
        (field) => field.name === "afterSubscribePreset",
      ),
    ).toMatchObject({ defaultValue: ["top-post-day"] });
  });

  it("defaults every post type to Top Post in restricted subreddits", async () => {
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "restricted",
      nsfw: false,
    });

    for (const postHeight of ["regular", "short", "tiny", "cta"] as const) {
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(internalRoutes.forms.createGoalSetup)?.(
        {
          body: {
            language: ["en"],
            subredditDisplayName: "ExampleSub",
            postHeight: [postHeight],
          },
        } as Request,
        { json } as unknown as Response,
      );
      const fields = (
        json.mock.calls[0]?.[0] as {
          showForm: {
            form: {
              fields: Array<{ name: string; defaultValue?: unknown }>;
            };
          };
        }
      ).showForm.form.fields;
      expect(
        fields.find((field) => field.name === "afterSubscribePreset"),
      ).toMatchObject({ defaultValue: ["top-post-day"] });
    }
  });

  it.each([true, undefined])(
    "defaults goal forms to Most Recent and omits Top Post when nsfw=%s",
    async (nsfw) => {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        type: "public",
        nsfw,
      });

      for (const postHeight of ["regular", "short", "tiny", "cta"] as const) {
        const routes = createRouteHarness();
        const json = vi.fn();
        await routes.get(internalRoutes.forms.createGoalSetup)?.(
          {
            body: {
              language: ["en"],
              subredditDisplayName: "ExampleSub",
              postHeight: [postHeight],
            },
          } as Request,
          { json } as unknown as Response,
        );
        const fields = json.mock.calls[0]?.[0].showForm.form.fields as Array<{
          name: string;
          defaultValue?: unknown;
          options?: Array<{ value: string }>;
        }>;
        const actionField = fields.find(
          (field) => field.name === "afterSubscribePreset",
        );
        expect(actionField?.defaultValue).toEqual(["newest-post"]);
        expect(actionField?.options?.map(({ value }) => value)).not.toContain(
          "top-post-day",
        );
        expect(actionField?.options?.map(({ value }) => value)).toContain(
          "newest-post",
        );
      }
    },
  );

  it.each([
    ["regular", 9_999, "top-post-day"],
    ["short", 9_999, "top-post-day"],
    ["tiny", 9_999, "top-post-day"],
    ["regular", 10_000, "top-post-day"],
    ["short", 10_000, "top-post-day"],
    ["tiny", 10_000, "top-post-day"],
  ] as const)(
    "defaults %s posts at %i subscribers to %s",
    async (postHeight, numberOfSubscribers, expectedPreset) => {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers,
        type: "public",
        nsfw: false,
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.createGoalSetup)?.(
        {
          body: {
            language: ["en"],
            subredditDisplayName: "ExampleSub",
            postHeight: [postHeight],
          },
        } as Request,
        { json } as unknown as Response,
      );

      const fields = (
        json.mock.calls[0]?.[0] as {
          showForm: {
            form: {
              fields: Array<{ name: string; defaultValue?: unknown }>;
            };
          };
        }
      ).showForm.form.fields;
      expect(
        fields.find((field) => field.name === "afterSubscribePreset"),
      ).toMatchObject({ defaultValue: [expectedPreset] });
    },
  );

  it("normalizes a Top Post selection on submit when community safety is unknown", async () => {
    seedCreateGoalDraft("regular", "en", { stage: "details" });
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "public",
    });
    const json = vi.fn();

    await createRouteHarness().get(internalRoutes.forms.createSubscriberGoal)?.(
      {
        body: {
          postTitle: "Welcome!",
          subscriberGoal: 200,
          afterSubscribePreset: ["top-post-day"],
        },
      } as Request,
      { json } as unknown as Response,
    );

    expect(JSON.parse(hoisted.redisValues.get(testDraftKey())!)).toMatchObject({
      stage: "follow-up",
      details: { afterSubscribePreset: "newest-post" },
    });
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        showForm: expect.objectContaining({
          name: formNames.createSubscriberGoalFollowUp,
        }),
      }),
    );
  });

  it("stores goal Step 2 and opens the numbered goal follow-up form", async () => {
    seedCreateGoalDraft("regular", "en", { stage: "details" });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoal)?.(
      {
        body: {
          postTitle: "A New Goal",
          subscriberGoal: 250,
          colorTheme: ["pink"],
          crosspost: true,
          autoCreateNextGoal: false,
        },
      } as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: {
          title: string;
          acceptLabel: string;
          fields: Array<{
            name: string;
            label?: string;
            helpText?: string;
          }>;
        };
      };
    };
    expect(response.showForm.name).toBe(formNames.createSubscriberGoalFollowUp);
    expect(response.showForm.form.title).toBe(
      "Sub Goal - Step 3/3 - Settings for After Joining",
    );
    expect(response.showForm.form.acceptLabel).toBe("Create");
    expect(response.showForm.form.fields.map((field) => field.name)).toEqual([
      "afterSubscribeButtonText",
      "afterSubscribeColorTheme",
    ]);
    expect(
      response.showForm.form.fields.find(
        (field) => field.name === "afterSubscribeButtonText",
      ),
    ).toMatchObject({
      label: "Button Text After a User Joins",
      helpText: "Recommended: 6-24 characters. Accepted: 5-50 characters.",
    });
    expect(
      response.showForm.form.fields.some(
        (field) => field.name === "customDeveloperField",
      ),
    ).toBe(false);
    expect(JSON.parse(hoisted.redisValues.get(testDraftKey())!)).toMatchObject({
      version: 5,
      stage: "follow-up",
      details: {
        kind: "subscriber-goal",
        postTitle: "A New Goal",
        subscriberGoal: 250,
        colorTheme: "pink",
        crosspost: true,
        afterSubscribePreset: "top-post-day",
      },
    });
  });

  it("ignores a forged crosspost value when the community is ineligible", async () => {
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "private",
      nsfw: false,
    });
    seedCreateGoalDraft("regular", "en", { stage: "details" });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoal)?.(
      {
        body: {
          postTitle: "A Private Goal",
          subscriberGoal: 250,
          colorTheme: ["pink"],
          crosspost: true,
          autoCreateNextGoal: true,
        },
      } as Request,
      { json } as unknown as Response,
    );

    expect(JSON.parse(hoisted.redisValues.get(testDraftKey())!)).toMatchObject({
      details: { crosspost: false },
    });
  });

  it("treats an omitted eligible crosspost value as disabled", async () => {
    seedCreateGoalDraft("regular", "en", { stage: "details" });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoal)?.(
      {
        body: {
          postTitle: "A Local Goal",
          subscriberGoal: 250,
          colorTheme: ["pink"],
          autoCreateNextGoal: true,
        },
      } as Request,
      { json } as unknown as Response,
    );

    expect(JSON.parse(hoisted.redisValues.get(testDraftKey())!)).toMatchObject({
      details: { crosspost: false },
    });
  });

  it("skips crossposting with a warning when eligibility changes before creation", async () => {
    seedCreateGoalDraft("regular", "en", { crosspost: true });
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "private",
      nsfw: false,
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      res,
    );

    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
      hoisted.reddit,
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      200,
      false,
      "ExampleSub",
      "red",
      true,
      "en",
      undefined,
      "regular",
      expect.anything(),
      "top-post-day",
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        showToast: expect.stringContaining(
          "Crossposting was skipped because this community is no longer eligible.",
        ),
      }),
    );
  });

  it("stores Tiny Step 2 and opens a follow-up form without goal-only fields", async () => {
    seedCreateGoalDraft("tiny", "en", { stage: "details" });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createSubscribeOnly)?.(
      {
        body: {
          postTitle: "Subscribe Here",
          colorTheme: ["pink"],
        },
      } as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: { title: string; fields: Array<{ name: string }> };
      };
    };
    expect(response.showForm.name).toBe(formNames.createSubscribeOnlyFollowUp);
    expect(response.showForm.form.title).toBe(
      "Sub Goal - Step 3/3 - Settings for After Joining",
    );
    expect(response.showForm.form.fields.map((field) => field.name)).toEqual([
      "afterSubscribeButtonText",
      "afterSubscribeColorTheme",
    ]);
    expect(JSON.parse(hoisted.redisValues.get(testDraftKey())!)).toMatchObject({
      version: 5,
      stage: "follow-up",
      details: {
        kind: "subscribe-only",
        postTitle: "Subscribe Here",
        colorTheme: "pink",
        afterSubscribePreset: "top-post-day",
      },
    });
  });

  it("stores CTA-only Step 2 and populates its CTA follow-up form", async () => {
    seedCreateGoalDraft("cta", "en", { stage: "details" });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createCtaOnly)?.(
      {
        body: {
          postTitle: "Create Something",
          afterSubscribePreset: ["create-post"],
        },
      } as Request,
      { json } as unknown as Response,
    );

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: {
          title: string;
          fields: Array<{
            name: string;
            label?: string;
            defaultValue?: unknown;
          }>;
        };
      };
    };
    expect(response.showForm.name).toBe(formNames.createCtaOnlyFollowUp);
    expect(response.showForm.form.title).toBe(
      "Sub Goal - Step 3/3 - CTA Button Settings",
    );
    expect(response.showForm.form.fields.map((field) => field.name)).toEqual([
      "afterSubscribeButtonText",
      "afterSubscribeColorTheme",
    ]);
    expect(response.showForm.form.fields[0]).toMatchObject({
      label: "CTA Button Text",
      defaultValue: "Create a New Post",
    });
    expect(response.showForm.form.fields[1]).toMatchObject({
      label: "CTA Button Color",
      defaultValue: ["blue"],
    });
  });

  it("resumes a pre-existing draft with a stored developer field without showing it or applying it", async () => {
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField: 'runAs, header="Old Header"',
    });
    const routes = createRouteHarness();
    const resumeJson = vi.fn();

    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["en"],
          subredditDisplayName: "ExampleSub",
          "postHeight__creation_attempt__create-goal-test123": ["regular"],
        },
      } as Request,
      { json: resumeJson } as unknown as Response,
    );

    const resumed = resumeJson.mock.calls[0]?.[0] as {
      showForm: { name: string; form: { fields: Array<{ name: string }> } };
    };
    expect(resumed.showForm.name).toBe(formNames.createSubscriberGoalFollowUp);
    expect(resumed.showForm.form.fields.map((field) => field.name)).toEqual([
      "afterSubscribeButtonText",
      "afterSubscribeColorTheme",
    ]);

    const res = { json: vi.fn() } as unknown as Response;
    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          afterSubscribeButtonText: "View the Top Post Today",
          afterSubscribeColorTheme: ["blue"],
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      snapshot: expectedGoalSnapshot,
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      flairId: "flair_subgoal",
      submissionMarker: expect.any(String),
    });
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledTimes(1);
    expect(hoisted.registerNewSubGoalPost.mock.calls[0]?.[10]).toBeUndefined();
  });

  it.each([
    ["web-link", undefined, true, "blue"],
    ["discord", "Únete al Discord", true, "blue"],
    ["top-post-day", "Ver la publicación destacada de hoy", false, "blue"],
    ["wiki", "Leer la Wiki", true, "blue"],
    ["create-post", "Crear una publicación", false, "blue"],
    ["share-picture", "Compartir una imagen", false, "blue"],
    ["newest-post", "Ver la publicación más reciente", false, "blue"],
  ] as const)(
    "builds the %s preset follow-up fields and localized defaults",
    async (preset, buttonText, showUrl, colorTheme) => {
      seedCreateGoalDraft("tiny", "es", { stage: "details" });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.createSubscribeOnly)?.(
        {
          body: {
            postTitle: "Suscríbete",
            colorTheme: ["pink"],
            afterSubscribePreset: [preset],
          },
        } as Request,
        { json } as unknown as Response,
      );

      const fields = (
        json.mock.calls[0]?.[0] as {
          showForm: {
            form: {
              fields: Array<{
                name: string;
                defaultValue?: unknown;
                required?: boolean;
                options?: Array<{ label: string; value: string }>;
              }>;
            };
          };
        }
      ).showForm.form.fields;
      expect(fields.map((field) => field.name)).toEqual([
        "afterSubscribeButtonText",
        ...(showUrl ? ["afterSubscribeUrl"] : []),
        "afterSubscribeColorTheme",
      ]);
      expect(
        fields.find((field) => field.name === "afterSubscribeButtonText")
          ?.defaultValue,
      ).toBe(buttonText);
      expect(
        fields.find((field) => field.name === "afterSubscribeButtonText")
          ?.required,
      ).toBe(true);
      if (showUrl) {
        expect(
          fields.find((field) => field.name === "afterSubscribeUrl")?.required,
        ).toBe(true);
      }
      expect(
        fields.find((field) => field.name === "afterSubscribeColorTheme")
          ?.defaultValue,
      ).toEqual([colorTheme]);
      expect(
        fields.find((field) => field.name === "afterSubscribeColorTheme")
          ?.options,
      ).toEqual([
        { label: "Red", value: "red" },
        { label: "Blue", value: "blue" },
        { label: "Green", value: "green" },
        { label: "Purple", value: "purple" },
        { label: "Pink", value: "pink" },
      ]);
    },
  );

  it.each([
    ["NSFW", { name: "ExampleSub", type: "public", nsfw: true }],
    ["unknown-safety", { name: "ExampleSub", type: "public" }],
    ["restricted", { name: "ExampleSub", type: "restricted", nsfw: false }],
    ["private", { name: "ExampleSub", type: "private", nsfw: false }],
    ["promotional", { name: "SubGoal", type: "public", nsfw: false }],
  ] as const)(
    "hides goal crossposting for %s communities",
    async (_label, data) => {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        numberOfSubscribers: 100,
        ...data,
      });
      const routes = createRouteHarness();
      const json = vi.fn();
      const res = { json } as unknown as Response;

      await routes.get(internalRoutes.forms.createGoalSetup)?.(
        {
          body: {
            language: ["en"],
            subredditDisplayName: data.name,
            postHeight: ["regular"],
          },
        } as Request,
        res,
      );

      const response = json.mock.calls[0]?.[0] as {
        showForm: {
          form: {
            fields: Array<{
              name: string;
              defaultValue?: unknown;
              disabled?: boolean;
              helpText?: string;
            }>;
          };
        };
      };
      expect(
        response.showForm.form.fields.find(
          (field) => field.name === "crosspost",
        ),
      ).toBeUndefined();
    },
  );

  it("13A rejects mismatched display names before advancing setup", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const submit = async (subredditDisplayName: string) =>
      routes.get(internalRoutes.forms.createGoalSetup)?.(
        {
          body: {
            language: ["en"],
            subredditDisplayName,
            postHeight: ["regular"],
          },
        } as Request,
        { json } as unknown as Response,
      );
    await submit("OtherCommunity");
    expect(json).toHaveBeenLastCalledWith({ showToast: expect.any(String) });
    expect(hoisted.setSavedSubredditDisplayName).not.toHaveBeenCalled();
    await submit("EXAMPLEsub");
    expect(json).toHaveBeenLastCalledWith(
      expect.objectContaining({ showForm: expect.any(Object) }),
    );
  });
  it("keeps a newer attempt unchanged when an older setup callback resumes", async () => {
    const attemptA = "create-goal-race-a12";
    seedCreateGoalDraft("regular", "en", {
      stage: "setup",
      creationAttemptId: attemptA,
    });
    const routes = createRouteHarness();
    const pausedSubreddit = deferred<{
      id: string;
      name: string;
      numberOfSubscribers: number;
      type: string;
      nsfw: boolean;
    }>();
    const setupReachedSubreddit = deferred<void>();
    hoisted.reddit.getCurrentSubreddit.mockImplementationOnce(() => {
      setupReachedSubreddit.resolve();
      return pausedSubreddit.promise;
    });

    const submissionA = routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["en"],
          subredditDisplayName: "ExampleSub",
          [`postHeight__creation_attempt__${attemptA}`]: ["regular"],
        },
      } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    await setupReachedSubreddit.promise;

    const existingKeys = new Set(hoisted.redisValues.keys());
    await routes.get(internalRoutes.menu.createGoal)?.(
      {} as Request,
      { json: vi.fn() } as unknown as Response,
    );
    const keyB = [...hoisted.redisValues.keys()].find(
      (key) =>
        key.startsWith("create_goal_draft_v5:t2_mod:") &&
        !key.endsWith(":lease") &&
        !existingKeys.has(key),
    )!;
    const draftBBefore = hoisted.redisValues.get(keyB)!;

    pausedSubreddit.resolve({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "public",
      nsfw: false,
    });
    await submissionA;

    expect(hoisted.redisValues.get(keyB)).toBe(draftBBefore);
    const attemptB = keyB.split(":").at(-1)!;
    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["en"],
          subredditDisplayName: "ExampleSub",
          [`postHeight__creation_attempt__${attemptB}`]: ["tiny"],
        },
      } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    expect(JSON.parse(hoisted.redisValues.get(keyB)!)).toMatchObject({
      creationAttemptId: attemptB,
      stage: "details",
    });
    const finalJson = await finishTinyDraft(routes, attemptB);
    expect(finalJson).toHaveBeenCalledWith(
      expect.objectContaining({
        navigateTo: expect.stringContaining("/comments/t3_newpost"),
      }),
    );
  });

  it("successful cleanup removes only its attempt while a newer draft survives", async () => {
    const attemptA = "create-goal-final-a12";
    seedCreateGoalDraft("tiny", "en", { creationAttemptId: attemptA });
    const routes = createRouteHarness();
    const pausedSubreddit = deferred<{
      id: string;
      name: string;
      numberOfSubscribers: number;
      type: string;
      nsfw: boolean;
    }>();
    const subreddit = {
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "public",
      nsfw: false,
    };
    hoisted.reddit.getCurrentSubreddit
      .mockResolvedValueOnce(subreddit)
      .mockImplementationOnce(() => pausedSubreddit.promise);

    const submissionA = routes.get(
      internalRoutes.forms.createSubscribeOnlyFollowUp,
    )?.(
      {
        body: {
          [`afterSubscribeButtonText__creation_attempt__${attemptA}`]:
            "View the Top Post Today",
        },
      } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    await vi.waitFor(() =>
      expect(hoisted.reddit.getCurrentSubreddit).toHaveBeenCalledTimes(2),
    );

    const existingKeys = new Set(hoisted.redisValues.keys());
    await routes.get(internalRoutes.menu.createGoal)?.(
      {} as Request,
      { json: vi.fn() } as unknown as Response,
    );
    const keyB = [...hoisted.redisValues.keys()].find(
      (key) =>
        key.startsWith("create_goal_draft_v5:t2_mod:") &&
        !key.endsWith(":lease") &&
        !existingKeys.has(key),
    )!;
    const draftBBefore = hoisted.redisValues.get(keyB)!;

    pausedSubreddit.resolve(subreddit);
    await submissionA;

    expect(hoisted.redisValues.has(testDraftKey(attemptA))).toBe(false);
    expect(hoisted.redisValues.get(keyB)).toBe(draftBBefore);
    const attemptB = keyB.split(":").at(-1)!;
    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      {
        body: {
          language: ["en"],
          subredditDisplayName: "ExampleSub",
          [`postHeight__creation_attempt__${attemptB}`]: ["tiny"],
        },
      } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    expect(JSON.parse(hoisted.redisValues.get(keyB)!)).toMatchObject({
      stage: "details",
    });
    const finalJson = await finishTinyDraft(routes, attemptB);
    expect(finalJson).toHaveBeenCalledWith(
      expect.objectContaining({
        navigateTo: expect.stringContaining("/comments/t3_newpost"),
      }),
    );
  });

  it("serializes same-attempt callbacks and prevents a late stage replay", async () => {
    const attempt = "create-goal-order-a12";
    seedCreateGoalDraft("regular", "en", {
      stage: "setup",
      creationAttemptId: attempt,
    });
    const routes = createRouteHarness();
    const pausedSubreddit = deferred<{
      id: string;
      name: string;
      numberOfSubscribers: number;
      type: string;
      nsfw: boolean;
    }>();
    hoisted.reddit.getCurrentSubreddit.mockImplementationOnce(
      () => pausedSubreddit.promise,
    );
    const setupBody = {
      language: ["en"],
      subredditDisplayName: "ExampleSub",
      [`postHeight__creation_attempt__${attempt}`]: ["regular"],
    };

    const first = routes.get(internalRoutes.forms.createGoalSetup)?.(
      { body: { ...setupBody } } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    await Promise.resolve();
    await Promise.resolve();
    const secondJson = vi.fn();
    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      { body: { ...setupBody } } as Request,
      { json: secondJson } as unknown as Response,
    );

    expect(secondJson).toHaveBeenCalledWith({
      showToast: expect.stringContaining("already in progress"),
    });
    expect(
      JSON.parse(hoisted.redisValues.get(testDraftKey(attempt))!),
    ).toMatchObject({
      stage: "setup",
    });

    pausedSubreddit.resolve({
      id: "t5_example",
      name: "ExampleSub",
      numberOfSubscribers: 100,
      type: "public",
      nsfw: false,
    });
    await first;
    expect(
      JSON.parse(hoisted.redisValues.get(testDraftKey(attempt))!),
    ).toMatchObject({
      stage: "details",
    });

    await routes.get(internalRoutes.forms.createSubscriberGoal)?.(
      {
        body: {
          [`postTitle__creation_attempt__${attempt}`]: "Welcome!",
          subscriberGoal: 200,
          colorTheme: ["red"],
          afterSubscribePreset: ["top-post-day"],
        },
      } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    const followUpDraft = hoisted.redisValues.get(testDraftKey(attempt))!;
    expect(JSON.parse(followUpDraft)).toMatchObject({ stage: "follow-up" });

    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      { body: { ...setupBody } } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    expect(hoisted.redisValues.get(testDraftKey(attempt))).toBe(followUpDraft);
  });

  it("rejects invalid setup selections without storing a draft", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.createGoalSetup)?.(
      { body: { language: ["invalid"], postHeight: ["giant"] } } as Request,
      res,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: "Please select a valid language and post height.",
    });
    expect(hoisted.redis.set).not.toHaveBeenCalled();
  });

  it("rejects an expired callback when no operation can be recovered", async () => {
    const routes = createRouteHarness();
    hoisted.redisValues.clear();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          colorTheme: ["red"],
        },
      } as Request,
      res,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("expired"),
    });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("lets an expired callback recover its completed operation without resubmitting", async () => {
    vi.useFakeTimers();
    const creationAttemptId = "create-goal-recover12";
    seedCreateGoalDraft("tiny", "en", { creationAttemptId });
    const post = {
      id: "t3_newpost",
      subredditName: "ExampleSub",
      subredditId: "t5_example",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      title: "Welcome!",
      approve: vi.fn(),
      highlight: vi.fn(),
      isHighlighted: vi.fn(async () => true),
    };
    hoisted.createGoalPost.mockResolvedValue(post);
    hoisted.reddit.getPostById.mockResolvedValue(post);
    const routes = createRouteHarness();
    const firstJson = vi.fn();
    const secondJson = vi.fn();

    const firstResponse = routes.get(
      internalRoutes.forms.createSubscribeOnlyFollowUp,
    )?.({ body: {} } as Request, { json: firstJson } as unknown as Response);
    await vi.advanceTimersByTimeAsync(30_000);
    await firstResponse;
    expect(hoisted.redisValues.has(testDraftKey(creationAttemptId))).toBe(
      false,
    );
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn(async () => []),
    });

    await routes.get(internalRoutes.forms.createSubscribeOnlyFollowUp)?.(
      {
        body: {
          [`afterSubscribeButtonText__creation_attempt__${creationAttemptId}`]:
            "View the Top Post Today",
        },
      } as Request,
      { json: secondJson } as unknown as Response,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(secondJson).toHaveBeenCalledWith(
      expect.objectContaining({
        navigateTo: "https://reddit.com/r/ExampleSub/comments/t3_newpost",
      }),
    );
    expect(hoisted.registerNewSubscribeOnlyPost).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "regular",
      internalRoutes.forms.createSubscriberGoalFollowUp,
      "Subscriber Goal post",
    ],
    [
      "tiny",
      internalRoutes.forms.createSubscribeOnlyFollowUp,
      "Subscriber Goal post",
    ],
    ["cta", internalRoutes.forms.createCtaOnlyFollowUp, "CTA post"],
  ] as const)(
    "names a recovered %s post the same way as its first success toast (R-S9-06)",
    async (postHeight, route, label) => {
      vi.useFakeTimers();
      const creationAttemptId = `create-goal-kind-${postHeight}12`;
      seedCreateGoalDraft(postHeight, "en", { creationAttemptId });
      const post = {
        id: "t3_newpost",
        subredditName: "ExampleSub",
        subredditId: "t5_example",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        title: "Welcome!",
        approve: vi.fn(),
        highlight: vi.fn(),
        isHighlighted: vi.fn(async () => true),
      };
      hoisted.createGoalPost.mockResolvedValue(post);
      hoisted.reddit.getPostById.mockResolvedValue(post);
      const routes = createRouteHarness();
      const firstJson = vi.fn();
      const secondJson = vi.fn();

      const firstResponse = routes.get(route)?.(
        { body: {} } as Request,
        { json: firstJson } as unknown as Response,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await firstResponse;
      expect(firstJson).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining(label),
        }),
      );
      expect(hoisted.redisValues.has(testDraftKey(creationAttemptId))).toBe(
        false,
      );

      await routes.get(route)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${creationAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: secondJson } as unknown as Response,
      );

      expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
      expect(secondJson).toHaveBeenCalledWith({
        showToast: expect.stringContaining(label),
        navigateTo: "https://reddit.com/r/ExampleSub/comments/t3_newpost",
      });
    },
  );

  it("refuses to open the create menu without a user and saves no draft (R-W4-05)", async () => {
    hoisted.context.userId = undefined as unknown as string;
    hoisted.redisValues.clear();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      for (const route of [
        internalRoutes.menu.createGoal,
        internalRoutes.menu.createCta,
      ]) {
        const json = vi.fn();
        await routes.get(route)?.(
          {} as Request,
          { json } as unknown as Response,
        );
        expect(json).toHaveBeenCalledWith({
          showToast: "Please log in and restart the create-post flow.",
        });
      }
      expect(
        [...hoisted.redisValues.keys()].filter((key) =>
          key.startsWith("create_goal_draft_v5:"),
        ),
      ).toEqual([]);
      expect(diagnosticLines(info, "create_goal_setup_skipped")).toEqual([
        expect.objectContaining({ reason: "missing_user" }),
        expect.objectContaining({ reason: "missing_user" }),
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it.each([
    ["regular", internalRoutes.forms.createSubscriberGoalFollowUp],
    ["short", internalRoutes.forms.createSubscriberGoalFollowUp],
    ["tiny", internalRoutes.forms.createSubscribeOnlyFollowUp],
    ["cta", internalRoutes.forms.createCtaOnlyFollowUp],
  ] as const)(
    "blocks revoked manual creation for the %s variant while preserving its draft",
    async (postHeight, route) => {
      seedCreateGoalDraft(postHeight, "en");
      hoisted.reddit.getModerators.mockReturnValue({
        all: vi.fn(async () => []),
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(route)?.(
        { body: {} } as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("Manage Posts"),
      });
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
      expect(hoisted.registerNewSubscribeOnlyPost).not.toHaveBeenCalled();
      expect(hoisted.registerNewCtaOnlyPost).not.toHaveBeenCalled();
      expect(hoisted.redisValues.has(testDraftKey())).toBe(true);
    },
  );

  it("warns without resuming registration after an ambiguous form expires", async () => {
    const creationAttemptId = "create-goal-expired-unknown12";
    seedCreateGoalDraft("regular", "en", { creationAttemptId });
    const routes = createRouteHarness();
    hoisted.redisValues.delete(testDraftKey(creationAttemptId));
    hoisted.redisHashes.set(
      `subscriber_goal_creation_v1:manual-v2:t5_example:t2_mod:${creationAttemptId}`,
      new Map([
        ["status", "submission_unknown"],
        ["submissionMarker", "marker-expired"],
        ["actorUserId", "t2_mod"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
      ]),
    );
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          [`afterSubscribeButtonText__creation_attempt__${creationAttemptId}`]:
            "View the Top Post Today",
        },
      } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast:
        "Your post may already be live. This form has expired. Check the community’s recent posts before creating another.",
    });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
  });

  it("reconciles an ambiguous submission while the original draft is valid", async () => {
    seedCreateGoalDraft("regular", "en");
    const post = {
      id: "t3_recovered",
      subredditName: "ExampleSub",
      subredditId: "t5_example",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      title: "Welcome!",
      approve: vi.fn(),
      highlight: vi.fn(async () => {
        hoisted.highlightedPostIds.push("t3_recovered");
      }),
      isHighlighted: vi.fn(async () => true),
    };
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("response lost"));
    const routes = createRouteHarness();
    const firstJson = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      { json: firstJson } as unknown as Response,
    );
    const operationKey =
      "subscriber_goal_creation_v1:manual-v2:t5_example:t2_mod:create-goal-test123";
    const operation = hoisted.redisHashes.get(operationKey)!;
    const marker = operation.get("submissionMarker");
    operation.set("reconciliationNextAt", "1");
    hoisted.reddit.getNewPosts.mockReturnValue({
      all: vi.fn(async () => [post]),
    });
    hoisted.reddit.getPostData.mockResolvedValue({ submissionMarker: marker });
    hoisted.reddit.getPostById.mockResolvedValue(post);
    const secondJson = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      { json: secondJson } as unknown as Response,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledOnce();
    expect(secondJson).toHaveBeenCalledWith(
      expect.objectContaining({
        navigateTo: "https://reddit.com/r/ExampleSub/comments/t3_recovered",
      }),
    );
  });

  it("keeps the draft through reconciliation after a lost submit response (R-W4-04)", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("response lost"));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        { body: {} } as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("may already be live"),
        showForm: expect.objectContaining({
          name: formNames.createSubscriberGoalFollowUp,
        }),
      });
      expect(hoisted.redisValues.has(testDraftKey())).toBe(true);
      const recoveryOpId = "manual-v2:t5_example:t2_mod:create-goal-test123";
      const recoveryPayloadKey = `manual_goal_creation_recovery_v1:${recoveryOpId}`;
      expect(hoisted.redisValues.has(recoveryPayloadKey)).toBe(true);
      const payloadSetCall = hoisted.redis.set.mock.calls.find(
        ([key]) => key === recoveryPayloadKey,
      );
      const payloadExpiration = (
        payloadSetCall?.[2] as { expiration?: Date } | undefined
      )?.expiration;
      expect(payloadExpiration).toBeInstanceOf(Date);
      expect(payloadExpiration!.getTime() - Date.now()).toBeGreaterThan(
        23 * 60 * 60 * 1000,
      );
      expect(hoisted.redis.zAdd).toHaveBeenCalledWith(
        "manual_goal_creation_recovery_due_v1",
        expect.objectContaining({ member: recoveryOpId }),
      );
      // The schedule's delays (231 minutes) plus the normal 30-minute draft.
      expect(keptDraftLifetimesMinutes()).toEqual([261]);
      expect(
        diagnosticLines(info, "create_goal_draft_kept_for_reconciliation"),
      ).toEqual([expect.objectContaining({ keptForMinutes: 261 })]);
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });

  it("clears the manual creation recovery queue entry after a successful creation (#208)", async () => {
    seedCreateGoalDraft("regular", "en");
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      { json } as unknown as Response,
    );

    const recoveryOpId = "manual-v2:t5_example:t2_mod:create-goal-test123";
    const recoveryPayloadKey = `manual_goal_creation_recovery_v1:${recoveryOpId}`;
    expect(hoisted.redis.zAdd).toHaveBeenCalledWith(
      "manual_goal_creation_recovery_due_v1",
      expect.objectContaining({ member: recoveryOpId }),
    );
    expect(hoisted.redis.zRem).toHaveBeenCalledWith(
      "manual_goal_creation_recovery_due_v1",
      [recoveryOpId],
    );
    expect(hoisted.redisValues.has(recoveryPayloadKey)).toBe(false);
  });

  it("still reports the unknown outcome when the draft cannot be kept (R-W4-04)", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("response lost"));
    const set = hoisted.redis.set.getMockImplementation()!;
    hoisted.redis.set.mockImplementation(async (key, value, options) => {
      if (key === testDraftKey() && isLongDraftWrite(options)) {
        throw new Error("redis down");
      }
      return set(key, value, options);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        { body: {} } as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("may already be live"),
        showForm: expect.objectContaining({
          name: formNames.createSubscriberGoalFollowUp,
        }),
      });
      expect(
        diagnosticLines(warn, "create_goal_draft_extension_failed"),
      ).toHaveLength(1);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("does not extend a draft for an ordinary creation failure (R-W4-04)", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn(async () => []),
    });
    const routes = createRouteHarness();
    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      { json: vi.fn() } as unknown as Response,
    );
    expect(keptDraftLifetimesMinutes()).toEqual([]);
  });

  it("restores a draft that expired while Reddit was answering (R-W4-04)", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.createGoalPost.mockImplementationOnce(async () => {
      // The 30-minute draft runs out while the submit is in flight.
      hoisted.redisValues.delete(testDraftKey());
      throw new Error("response lost");
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        { body: {} } as Request,
        { json: vi.fn() } as unknown as Response,
      );

      const restored = hoisted.redisValues.get(testDraftKey());
      expect(restored).toBeDefined();
      expect(JSON.parse(restored!)).toMatchObject({
        version: 5,
        stage: "follow-up",
        creationAttemptId: "create-goal-test123",
      });
      expect(keptDraftLifetimesMinutes()).toEqual([261]);
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });

  it("logs an unresolved submit when its form arrives after the draft expired (R-W4-04)", async () => {
    const creationAttemptId = "create-goal-expired-log12";
    seedCreateGoalDraft("regular", "en", { creationAttemptId });
    hoisted.redisValues.delete(testDraftKey(creationAttemptId));
    hoisted.redisHashes.set(
      `subscriber_goal_creation_v1:manual-v2:t5_example:t2_mod:${creationAttemptId}`,
      new Map([
        ["status", "submission_unknown"],
        ["submissionMarker", "marker-expired-log"],
        ["actorUserId", "t2_mod"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
      ]),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${creationAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: vi.fn() } as unknown as Response,
      );
      expect(
        diagnosticLines(warn, "create_goal_unresolved_after_draft_expired"),
      ).toEqual([expect.objectContaining({ reason: "draft_expired" })]);
    } finally {
      warn.mockRestore();
    }
  });

  it("names a draft for another post type, not an expiry, when the submit is unresolved (R-W4-04)", async () => {
    const creationAttemptId = "create-goal-mismatch12";
    seedCreateGoalDraft("tiny", "en", { creationAttemptId });
    hoisted.redisHashes.set(
      `subscriber_goal_creation_v1:manual-v2:t5_example:t2_mod:${creationAttemptId}`,
      new Map([
        ["status", "submission_unknown"],
        ["submissionMarker", "marker-mismatch"],
        ["actorUserId", "t2_mod"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
      ]),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${creationAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: vi.fn() } as unknown as Response,
      );
      expect(
        diagnosticLines(warn, "create_goal_unresolved_after_draft_expired"),
      ).toEqual([expect.objectContaining({ reason: "draft_mismatch" })]);
      expect(hoisted.redisValues.has(testDraftKey(creationAttemptId))).toBe(
        true,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("logs a lost submit and an early resubmit as unresolved with the schedule, not as failures (#445)", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.createGoalPost.mockRejectedValueOnce(new Error("response lost"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      for (let submit = 0; submit < 2; submit += 1) {
        await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
          { body: {} } as Request,
          { json: vi.fn() } as unknown as Response,
        );
      }

      const lines = diagnosticLines(warn, "create_goal_submission_unresolved");
      expect(lines).toEqual([
        expect.objectContaining({
          reconciliationStatus: "pending",
          reconciliationAttempts: 0,
          reconciliationNextAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
        expect.objectContaining({
          reconciliationStatus: "pending",
          reconciliationAttempts: 0,
        }),
      ]);
      // The early resubmit reports the same due time and scans nothing.
      expect(lines[1]?.reconciliationNextAt).toBe(
        lines[0]?.reconciliationNextAt,
      );
      expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
      expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
      expect(diagnosticLines(error, "create_goal_failed")).toEqual([]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      info.mockRestore();
    }
  });

  it("shows the unresolved toast when the stored retry date cannot be formatted (#445)", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.redisHashes.set(
      "subscriber_goal_creation_v1:manual-v2:t5_example:t2_mod:create-goal-test123",
      new Map([
        ["status", "submission_unknown"],
        ["submissionMarker", "marker-invalid-retry-date"],
        ["actorUserId", "t2_mod"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
        ["reconciliationStatus", "pending"],
        ["reconciliationAttempts", "2"],
        ["reconciliationNextAt", "8640000000000001"],
      ]),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const json = vi.fn();
    await createRouteHarness().get(
      internalRoutes.forms.createSubscriberGoalFollowUp,
    )?.({ body: {} } as Request, { json } as unknown as Response);

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("may already be live"),
      showForm: expect.objectContaining({
        name: formNames.createSubscriberGoalFollowUp,
      }),
    });
    expect(diagnosticLines(warn, "create_goal_submission_unresolved")).toEqual([
      expect.objectContaining({
        reconciliationStatus: "pending",
        reconciliationAttempts: 2,
        reconciliationNextAt: "invalid",
      }),
    ]);
    expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("logs an exhausted unresolved submit without scanning or resubmitting (#445)", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.redisHashes.set(
      "subscriber_goal_creation_v1:manual-v2:t5_example:t2_mod:create-goal-test123",
      new Map([
        ["status", "submission_unknown"],
        ["submissionMarker", "marker-exhausted"],
        ["actorUserId", "t2_mod"],
        ["subredditId", "t5_example"],
        ["subredditName", "ExampleSub"],
        ["reconciliationStatus", "exhausted"],
        ["reconciliationAttempts", "6"],
      ]),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        { body: {} } as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("may already be live"),
      });
      expect(
        diagnosticLines(warn, "create_goal_submission_unresolved"),
      ).toEqual([
        expect.objectContaining({
          reconciliationStatus: "exhausted",
          reconciliationAttempts: 6,
          reconciliationNextAt: "none",
        }),
      ]);
      expect(hoisted.reddit.getNewPosts).not.toHaveBeenCalled();
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(diagnosticLines(error, "create_goal_failed")).toEqual([]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it.each([
    ["details", "internal_ui_failed"],
    ["follow-up", "create_goal_failed"],
  ] as const)(
    "keeps the %s draft and submits nothing when the draft can't be read, then continues on retry (#445, 5.01)",
    async (stage, failureEvent) => {
      seedCreateGoalDraft("regular", "en", { stage });
      const draftBefore = hoisted.redisValues.get(testDraftKey());
      let failRead = true;
      hoisted.redis.get.mockImplementation(async (key: string) => {
        if (key === testDraftKey() && failRead) {
          failRead = false;
          throw new Error("redis unavailable");
        }
        return hoisted.redisValues.get(key);
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => error.mockRestore());
      const routes = createRouteHarness();
      const route =
        stage === "details"
          ? internalRoutes.forms.createSubscriberGoal
          : internalRoutes.forms.createSubscriberGoalFollowUp;
      const body =
        stage === "details"
          ? {
              postTitle: "A New Goal",
              subscriberGoal: 250,
              colorTheme: ["pink"],
            }
          : {};
      const failedJson = vi.fn();

      await routes.get(route)?.(
        { body } as Request,
        { json: failedJson } as unknown as Response,
      );

      expect(failedJson).toHaveBeenCalledWith({
        showToast: expect.any(String),
      });
      expect(diagnosticLines(error, failureEvent)).toHaveLength(1);
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.redisValues.get(testDraftKey())).toBe(draftBefore);

      const retryJson = vi.fn();
      await routes.get(route)?.(
        { body } as Request,
        { json: retryJson } as unknown as Response,
      );
      if (stage === "details") {
        expect(retryJson).toHaveBeenCalledWith(
          expect.objectContaining({ showForm: expect.anything() }),
        );
      } else {
        expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
      }
    },
  );

  it("rejects a Tiny draft submitted through the subscriber-goal form", async () => {
    seedCreateGoalDraft("tiny", "en");
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      res,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("expired"),
    });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it.each(["draft lease", "creation lock"] as const)(
    "logs a busy %s on the follow-up form as contention and keeps the other owner's lock (#349)",
    async (held) => {
      seedCreateGoalDraft("regular", "en");
      const leaseKey = `${testDraftKey()}:lease`;
      if (held === "draft lease")
        hoisted.redisValues.set(leaseKey, "other-owner");
      const set = hoisted.redis.set.getMockImplementation()!;
      hoisted.redis.set.mockImplementation(async (key, value, options) =>
        held === "creation lock" &&
        options?.nx &&
        /^subscriber_goal_creation_v1:.*:lock$/.test(String(key))
          ? undefined
          : set(key, value, options),
      );
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => {
        info.mockRestore();
        error.mockRestore();
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        { body: {} } as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("already in progress"),
      });
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          held === "draft lease"
            ? /"event":"create_goal_busy".*"reason":"draft_lease_busy"/
            : /"event":"create_goal_busy".*"reason":"lock_busy"/,
        ),
      );
      expect(error).not.toHaveBeenCalledWith(
        expect.stringContaining("create_goal_failed"),
      );
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      if (held === "draft lease")
        expect(hoisted.redisValues.get(leaseKey)).toBe("other-owner");
    },
  );

  it("shows the prohibited message when the subreddit is blacklisted", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.isSubredditBlacklisted.mockResolvedValue(true);
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      res,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: "This content is prohibited",
    });
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
  });

  it("warns moderators that an unresolved submission may already exist", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.createGoalPost.mockRejectedValue(
      new Error("submission response lost"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast:
        "Your post may already be live. Background checks are running automatically—avoid starting over so you don't create a duplicate. You can also submit this form again within 10 minutes to check now.",
      showForm: expect.objectContaining({
        name: formNames.createSubscriberGoalFollowUp,
      }),
    });
    expect(hoisted.createGoalPost).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "regular",
      internalRoutes.forms.createSubscriberGoal,
      internalRoutes.forms.createSubscriberGoalFollowUp,
    ],
    [
      "short",
      internalRoutes.forms.createSubscriberGoal,
      internalRoutes.forms.createSubscriberGoalFollowUp,
    ],
    [
      "tiny",
      internalRoutes.forms.createSubscribeOnly,
      internalRoutes.forms.createSubscribeOnlyFollowUp,
    ],
    [
      "cta",
      internalRoutes.forms.createCtaOnly,
      internalRoutes.forms.createCtaOnlyFollowUp,
    ],
  ] as const)(
    "rejects a 301-character %s title and accepts a corrected 300-character title",
    async (postHeight, detailsRoute, followUpRoute) => {
      seedCreateGoalDraft(postHeight, "en", { stage: "details" });
      const draft = hoisted.redisValues.get(testDraftKey());
      const routes = createRouteHarness();
      const json = vi.fn();
      const submitTitle = (postTitle: string) =>
        routes.get(detailsRoute)!(
          {
            body: { postTitle, subscriberGoal: 200, colorTheme: ["red"] },
          } as Request,
          { json } as unknown as Response,
        );
      const title = "a".repeat(299) + "🎉";

      await submitTitle(title + "b");

      expect(json).toHaveBeenCalledExactlyOnceWith({
        showToast: "Title must be 300 characters or fewer.",
      });
      expect(hoisted.redisValues.get(testDraftKey())).toBe(draft);
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.reddit.submitPost).not.toHaveBeenCalled();

      json.mockClear();
      await submitTitle(`  ${title}  `);

      expect(json).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ showForm: expect.anything() }),
      );
      await routes.get(followUpRoute)!(
        { body: {} } as Request,
        { json } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title, postHeight }),
      );
    },
  );

  it("retains the draft when subscriber-goal validation fails", async () => {
    seedCreateGoalDraft("regular", "en", { stage: "details" });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoal)?.(
      {
        body: {
          subscriberGoal: 100,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          colorTheme: ["red"],
        },
      } as Request,
      res,
    );

    expect(hoisted.redis.del).not.toHaveBeenCalled();
    expect(hoisted.redisValues.has(testDraftKey())).toBe(true);
  });

  it("passes the selected color theme when creating a goal post", async () => {
    seedCreateGoalDraft("short", "es", {
      colorTheme: "blue",
      autoCreateNextGoal: false,
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["blue"],
          postHeight: ["short"],
          language: ["es"],
        },
      } as Request,
      res,
    );

    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
      hoisted.reddit,
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      200,
      false,
      "ExampleSub",
      "blue",
      true,
      "es",
      undefined,
      "short",
      {
        type: "top-post-day",
        buttonText: "Ver la publicación destacada de hoy",
        colorTheme: "blue",
      },
      "top-post-day",
    );
    expect(hoisted.cancelAllAutoCreateNextGoals).toHaveBeenCalledWith(
      hoisted.redis,
    );
    expect(hoisted.redis.del).toHaveBeenCalledWith(testDraftKey());
    expect(hoisted.redisValues.has(testDraftKey())).toBe(false);
  });

  it("persists a trimmed HTTPS follow-up CTA and its secondary Pink color", async () => {
    seedCreateGoalDraft("regular", "en", {
      colorTheme: "red",
      afterSubscribePreset: "web-link",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          afterSubscribeButtonText: "  Join the Discord  ",
          afterSubscribeUrl: " https://discord.com/invite/example ",
          afterSubscribeColorTheme: ["pink"],
        },
      } as Request,
      res,
    );

    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
      hoisted.reddit,
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      200,
      false,
      "ExampleSub",
      "red",
      true,
      "en",
      undefined,
      "regular",
      {
        type: "link",
        buttonText: "Join the Discord",
        url: "https://discord.com/invite/example",
        colorTheme: "pink",
      },
      "web-link",
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ showToast: "Subscriber Goal post created!" }),
    );
  });

  it("returns an actionable error before creating a post when the app lacks Manage Posts", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.getModPermissionsForSubreddit.mockResolvedValue(["flair"]);
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      res,
    );

    expect(hoisted.ensureSubscriberGoalPostFlair).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      showToast:
        "Give u/subscriber-goal Manage Posts permission in r/ExampleSub, then try again.",
    });
  });

  it("creates successfully without flair and warns the moderator when only Posts is granted", async () => {
    seedCreateGoalDraft("regular", "en");
    hoisted.getModPermissionsForSubreddit.mockResolvedValue(["posts"]);
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      { body: {} } as Request,
      res,
    );

    expect(hoisted.ensureSubscriberGoalPostFlair).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).toHaveBeenCalledWith(
      expect.not.objectContaining({ flairId: expect.anything() }),
    );
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        showToast: expect.stringContaining(
          "Post created without flair. Give u/subscriber-goal Manage Flair permission to add it automatically.",
        ),
      }),
    );
  });

  it("uses the localized Discord label and Blue default when only its URL is entered", async () => {
    seedCreateGoalDraft("tiny", "es", {
      colorTheme: "pink",
      afterSubscribePreset: "discord",
    });
    const routes = createRouteHarness();

    await routes.get(internalRoutes.forms.createSubscribeOnlyFollowUp)?.(
      {
        body: {
          afterSubscribeUrl: "https://discord.gg/example",
        },
      } as Request,
      { json: vi.fn() } as unknown as Response,
    );

    expect(hoisted.registerNewSubscribeOnlyPost).toHaveBeenCalledWith(
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      "ExampleSub",
      "pink",
      "es",
      {
        type: "link",
        buttonText: "Únete al Discord",
        url: "https://discord.gg/example",
        colorTheme: "blue",
      },
      "discord",
    );
  });

  it("rejects invalid CTA data and preserves the submitted values", async () => {
    seedCreateGoalDraft("tiny", "en", {
      colorTheme: "blue",
      afterSubscribePreset: "web-link",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscribeOnlyFollowUp)?.(
      {
        body: {
          afterSubscribeButtonText: "No",
          afterSubscribeUrl: "http://insecure.example",
          afterSubscribeColorTheme: ["pink"],
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubscribeOnlyPost).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        showToast: expect.stringContaining(
          "Please enter button text between 5 and 50 characters",
        ),
        showForm: expect.objectContaining({
          form: expect.objectContaining({
            fields: expect.arrayContaining([
              expect.objectContaining({
                name: "afterSubscribeButtonText",
                defaultValue: "No",
              }),
              expect.objectContaining({
                name: "afterSubscribeUrl",
                defaultValue: "http://insecure.example",
              }),
              expect.objectContaining({
                name: "afterSubscribeColorTheme",
                defaultValue: ["pink"],
              }),
            ]),
          }),
        }),
      }),
    );
    expect(hoisted.redisValues.has(testDraftKey())).toBe(true);
  });

  it.each([
    ["web-link", { afterSubscribeButtonText: "Read the rules" }],
    ["discord", {}],
    ["wiki", {}],
  ] as const)(
    "rejects the %s preset when its required URL is missing",
    async (afterSubscribePreset, body) => {
      seedCreateGoalDraft("tiny", "en", {
        colorTheme: "red",
        afterSubscribePreset,
      });
      const routes = createRouteHarness();

      await routes.get(internalRoutes.forms.createSubscribeOnlyFollowUp)?.(
        { body } as Request,
        { json: vi.fn() } as unknown as Response,
      );

      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
      expect(hoisted.registerNewSubscribeOnlyPost).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["create-post", "Create a New Post"],
    ["share-picture", "Share an Image"],
  ] as const)(
    "derives the canonical subreddit submit URL for %s",
    async (afterSubscribePreset, buttonText) => {
      seedCreateGoalDraft("tiny", "en", {
        colorTheme: "pink",
        afterSubscribePreset,
      });
      const routes = createRouteHarness();

      await routes.get(internalRoutes.forms.createSubscribeOnlyFollowUp)?.(
        { body: {} } as Request,
        { json: vi.fn() } as unknown as Response,
      );

      expect(hoisted.registerNewSubscribeOnlyPost).toHaveBeenCalledWith(
        hoisted.redis,
        expect.anything(),
        expect.objectContaining({ id: "t3_newpost" }),
        "ExampleSub",
        "pink",
        "en",
        {
          type: "link",
          buttonText,
          url: "https://www.reddit.com/r/ExampleSub/submit/",
          colorTheme: "blue",
        },
        afterSubscribePreset,
      );
    },
  );

  it.each([
    ["top-post-day", "View the Top Post Today"],
    ["newest-post", "View the Most Recent Post"],
  ] as const)(
    "persists the URL-free %s dynamic action",
    async (afterSubscribePreset, buttonText) => {
      seedCreateGoalDraft("regular", "en", {
        colorTheme: "green",
        afterSubscribePreset,
      });
      const routes = createRouteHarness();

      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        { body: {} } as Request,
        { json: vi.fn() } as unknown as Response,
      );

      expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
        hoisted.reddit,
        hoisted.redis,
        expect.anything(),
        expect.objectContaining({ id: "t3_newpost" }),
        200,
        false,
        "ExampleSub",
        "green",
        true,
        "en",
        undefined,
        "regular",
        { type: afterSubscribePreset, buttonText, colorTheme: "blue" },
        afterSubscribePreset,
      );
    },
  );

  it.each([
    ["top-post-day", true],
    ["newest-post", true],
    ["top-post-day", undefined],
  ] as const)(
    "normalizes a stale %s draft when creating a goal with nsfw=%s",
    async (preset, nsfw) => {
      hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
        id: "t5_example",
        name: "ExampleSub",
        numberOfSubscribers: 100,
        type: "public",
        nsfw,
      });
      seedCreateGoalDraft("regular", "es", {
        colorTheme: "green",
        afterSubscribePreset: preset,
      });
      const routes = createRouteHarness();

      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            afterSubscribeButtonText: "My dynamic button",
            afterSubscribeColorTheme: ["pink"],
          },
        } as Request,
        { json: vi.fn() } as unknown as Response,
      );

      expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
        hoisted.reddit,
        hoisted.redis,
        expect.anything(),
        expect.objectContaining({ id: "t3_newpost" }),
        200,
        false,
        "ExampleSub",
        "green",
        true,
        "es",
        undefined,
        "regular",
        {
          type: "newest-post",
          buttonText:
            preset === "top-post-day"
              ? "Ver la publicación más reciente"
              : "My dynamic button",
          colorTheme: "pink",
        },
        "newest-post",
      );
    },
  );

  it("creates tiny posts without requiring or registering a subscriber goal", async () => {
    seedCreateGoalDraft("tiny", "en");
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscribeOnlyFollowUp)?.(
      {
        body: {
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: true,
          colorTheme: ["red"],
          postHeight: ["tiny"],
          autoCreateNextGoal: true,
          language: ["en"],
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith(
      expect.objectContaining({
        postHeight: "tiny",
      }),
    );
    expect(hoisted.registerNewSubscribeOnlyPost).toHaveBeenCalledWith(
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      "ExampleSub",
      "red",
      "en",
      {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "blue",
      },
      "top-post-day",
    );
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
  });

  it("creates CTA-only posts with the CTA color as the frame theme", async () => {
    seedCreateGoalDraft("cta", "en", {
      afterSubscribePreset: "create-post",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createCtaOnlyFollowUp)?.(
      {
        body: {
          afterSubscribeButtonText: "Start a New Post",
          afterSubscribeColorTheme: ["pink"],
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith(
      expect.objectContaining({ postHeight: "cta" }),
    );
    expect(hoisted.registerNewCtaOnlyPost).toHaveBeenCalledWith(
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      "ExampleSub",
      "pink",
      "en",
      {
        type: "link",
        buttonText: "Start a New Post",
        url: "https://www.reddit.com/r/ExampleSub/submit/",
        colorTheme: "pink",
      },
      "create-post",
    );
    expect(hoisted.registerNewSubscribeOnlyPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ showToast: "CTA post created!" }),
    );
  });

  it("localizes the default post title when Spanish is selected", async () => {
    seedCreateGoalDraft("regular", "es", {
      postTitle: "¡Bienvenido a r/ExampleSub!",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "¡Bienvenido a r/ExampleSub!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["es"],
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      snapshot: {
        ...expectedGoalSnapshot,
        afterSubscribeAction: {
          ...expectedGoalSnapshot.afterSubscribeAction,
          buttonText: "Ver la publicación destacada de hoy",
        },
      },
      title: "¡Bienvenido a r/ExampleSub!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 suscriptores / 200 suscriptores.",
      ),
      postHeight: "regular",
      language: "es",
      flairId: "flair_subgoal",
      submissionMarker: expect.any(String),
    });
  });

  it("passes submitAsUser when the custom developer field is exactly runAs", async () => {
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField: " runAs ",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField: " runAs ",
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      snapshot: expectedGoalSnapshot,
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      flairId: "flair_subgoal",
      submitAsUser: true,
      submissionMarker: expect.any(String),
    });
  });

  it("submits a selfPost to the executing user's personal feed and skips normal goal creation", async () => {
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField: "selfPost",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField: "selfPost",
        },
      } as Request,
      res,
    );

    expect(hoisted.reddit.submitPost).toHaveBeenCalledWith({
      subredditName: "u_ExampleMod",
      title: "Subscriber Goal test for r/ExampleSub",
      text: expect.stringContaining("Source subreddit: r/ExampleSub"),
      runAs: "USER",
    });
    expect(hoisted.reddit.submitPost).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Subscriber count: 100"),
      }),
    );
    expect(hoisted.reddit.submitPost).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Executor: u/ExampleMod"),
      }),
    );
    expect(hoisted.reddit.submitPost).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Target: r/u_ExampleMod"),
      }),
    );
    expect(hoisted.reddit.submitPost).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Created via Devvit runAs: USER."),
      }),
    );
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    expect(hoisted.cancelAllAutoCreateNextGoals).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      showToast: "Experimental selfPost submitted to r/u_ExampleMod.",
      navigateTo:
        "https://reddit.com/user/ExampleMod/comments/selfpost/subscriber_goal_test/",
    });
  });

  it("returns a selfPost failure toast when the executing username is unavailable", async () => {
    hoisted.reddit.getCurrentUsername.mockResolvedValue(undefined);
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField: "selfPost",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField: "selfPost",
        },
      } as Request,
      res,
    );

    expect(hoisted.reddit.submitPost).not.toHaveBeenCalled();
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      showToast:
        "The selfPost developer command requires an authenticated Reddit user.",
    });
  });

  it("returns a selfPost failure toast when submitting to the user feed fails", async () => {
    hoisted.reddit.submitPost.mockRejectedValue(new Error("user feed denied"));
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField: "selfPost",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField: "selfPost",
        },
      } as Request,
      res,
    );

    expect(hoisted.reddit.submitPost).toHaveBeenCalledWith(
      expect.objectContaining({
        subredditName: "u_ExampleMod",
        runAs: "USER",
      }),
    );
    expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    expect(hoisted.registerNewSubGoalPost).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      showToast: "The experimental self-post could not be submitted.",
    });
  });

  it("passes submitAsUser and headerText when multiple developer commands are provided", async () => {
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField:
        'runAs, header="This post uses runAs and Custom Header"',
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField:
            'runAs, header="This post uses runAs and Custom Header"',
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      snapshot: {
        ...expectedGoalSnapshot,
        headerText: "This post uses runAs and Custom Header",
      },
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      flairId: "flair_subgoal",
      submitAsUser: true,
      submissionMarker: expect.any(String),
    });
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
      hoisted.reddit,
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      200,
      false,
      "ExampleSub",
      "red",
      true,
      "en",
      "This post uses runAs and Custom Header",
      "regular",
      {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "blue",
      },
      "top-post-day",
    );
  });

  it("does not pass submitAsUser when the custom developer field is empty", async () => {
    seedCreateGoalDraft("regular", "en", { customDeveloperField: "   " });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField: "   ",
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      snapshot: expectedGoalSnapshot,
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      flairId: "flair_subgoal",
      submissionMarker: expect.any(String),
    });
  });

  it("ignores wrong-case custom developer commands", async () => {
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField: "RunAs",
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField: "RunAs",
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      snapshot: expectedGoalSnapshot,
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      flairId: "flair_subgoal",
      submissionMarker: expect.any(String),
    });
  });

  it("ignores unknown developer commands without blocking creation", async () => {
    seedCreateGoalDraft("regular", "en", {
      customDeveloperField: 'unknown, header="Custom Header"',
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
          customDeveloperField: 'unknown, header="Custom Header"',
        },
      } as Request,
      res,
    );

    expect(hoisted.createGoalPost).toHaveBeenCalledWith({
      snapshot: { ...expectedGoalSnapshot, headerText: "Custom Header" },
      title: "Welcome!",
      subredditName: "ExampleSub",
      textFallback: expect.stringContaining(
        "100 subscribers / 200 subscribers.",
      ),
      postHeight: "regular",
      language: "en",
      flairId: "flair_subgoal",
      submissionMarker: expect.any(String),
    });
    expect(hoisted.registerNewSubGoalPost).toHaveBeenCalledWith(
      hoisted.reddit,
      hoisted.redis,
      expect.anything(),
      expect.objectContaining({ id: "t3_newpost" }),
      200,
      false,
      "ExampleSub",
      "red",
      true,
      "en",
      "Custom Header",
      "regular",
      {
        type: "top-post-day",
        buttonText: "View the Top Post Today",
        colorTheme: "blue",
      },
      "top-post-day",
    );
  });

  it("notifies moderators and returns a partial-success toast when the new goal cannot be highlighted", async () => {
    vi.useFakeTimers();
    seedCreateGoalDraft("regular", "en", {
      afterSubscribePreset: "top-post-day",
    });
    hoisted.createGoalPost.mockResolvedValue({
      id: "t3_newpost",
      subredditName: "ExampleSub",
      subredditId: "t5_example",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      title: "Welcome!",
      permalink: "/r/ExampleSub/comments/newpost/welcome/",
      approve: vi.fn(),
      highlight: vi.fn(),
      isHighlighted: vi.fn(() => false),
    });
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    const responsePromise = routes.get(
      internalRoutes.forms.createSubscriberGoalFollowUp,
    )?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
        },
      } as Request,
      res,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await responsePromise;

    expect(hoisted.reddit.modMail.createModNotification).toHaveBeenCalledWith({
      subredditId: "t5_example",
      subject: "Action Required - SubGoal Not Highlighted in r/ExampleSub",
      bodyMarkdown: expect.stringContaining(
        "The new Subscriber Goal post was created successfully",
      ),
    });
    expect(hoisted.reddit.sendPrivateMessage).toHaveBeenCalledWith({
      to: "ExampleMod",
      subject: "Action Required - SubGoal Not Highlighted in r/ExampleSub",
      text: expect.stringContaining(
        "https://reddit.com/r/ExampleSub/comments/newpost/welcome/",
      ),
    });
    expect(res.json).toHaveBeenCalledWith({
      showToast:
        "Subscriber Goal post created. The goal was created, but Reddit did not confirm it as a Community Highlight.",
      navigateTo: "https://reddit.com/r/ExampleSub/comments/t3_newpost",
    });
  });

  it("logs notification failures without breaking partial-success creation", async () => {
    vi.useFakeTimers();
    seedCreateGoalDraft("regular", "en", {
      afterSubscribePreset: "top-post-day",
    });
    hoisted.createGoalPost.mockResolvedValue({
      id: "t3_newpost",
      subredditName: "ExampleSub",
      subredditId: "t5_example",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      title: "Welcome!",
      approve: vi.fn(),
      highlight: vi.fn(() => {
        throw new Error("highlight slots full");
      }),
      isHighlighted: vi.fn(() => false),
    });
    hoisted.reddit.modMail.createModNotification.mockRejectedValue(
      new Error("modmail unavailable"),
    );
    hoisted.reddit.sendPrivateMessage.mockRejectedValue(
      new Error("dm unavailable"),
    );
    const routes = createRouteHarness();
    const res = { json: vi.fn() } as unknown as Response;

    const responsePromise = routes.get(
      internalRoutes.forms.createSubscriberGoalFollowUp,
    )?.(
      {
        body: {
          subscriberGoal: 200,
          postTitle: "Welcome!",
          subredditDisplayName: "ExampleSub",
          crosspost: false,
          colorTheme: ["red"],
          autoCreateNextGoal: true,
          language: ["en"],
        },
      } as Request,
      res,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await responsePromise;

    expect(hoisted.reddit.modMail.createModNotification).toHaveBeenCalled();
    expect(hoisted.reddit.sendPrivateMessage).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      showToast:
        "Subscriber Goal post created. The goal was created, but Reddit did not confirm it as a Community Highlight.",
      navigateTo: "https://reddit.com/r/ExampleSub/comments/t3_newpost",
    });
  });

  it.each([
    [
      "regular",
      internalRoutes.forms.createSubscriberGoalFollowUp,
      { afterSubscribeButtonText: "View the Top Post Today" },
    ],
    [
      "tiny",
      internalRoutes.forms.createSubscribeOnlyFollowUp,
      { afterSubscribeButtonText: "View the Top Post Today" },
    ],
    [
      "cta",
      internalRoutes.forms.createCtaOnlyFollowUp,
      {
        afterSubscribeButtonText: "Start a New Post",
        afterSubscribeColorTheme: ["pink"],
      },
    ],
  ] as const)(
    "navigates to the created %s post URL and logs success info",
    async (postHeight, route, body) => {
      seedCreateGoalDraft(postHeight, "en", {
        afterSubscribePreset:
          postHeight === "cta" ? "create-post" : "top-post-day",
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        const routes = createRouteHarness();
        const res = { json: vi.fn() } as unknown as Response;
        await routes.get(route)?.({ body } as Request, res);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            navigateTo: "https://reddit.com/r/ExampleSub/comments/t3_newpost",
          }),
        );
        expect(
          info.mock.calls.some((args) =>
            args.map(String).join(" ").includes("t3_newpost"),
          ),
        ).toBe(true);
      } finally {
        info.mockRestore();
      }
    },
  );

  it.each([
    ["follow-up", internalRoutes.forms.createSubscriberGoal],
    ["regular", internalRoutes.forms.createSubscriberGoalFollowUp],
    ["tiny", internalRoutes.forms.createSubscribeOnlyFollowUp],
    ["cta", internalRoutes.forms.createCtaOnlyFollowUp],
  ] as const)(
    "restarts the %s step when userId is missing",
    async (_label, route) => {
      (hoisted.context as { userId?: string | undefined }).userId = undefined;
      const routes = createRouteHarness();
      const res = { json: vi.fn() } as unknown as Response;
      await routes.get(route)?.({ body: {} } as Request, res);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ showToast: expect.any(String) }),
      );
      expect(hoisted.createGoalPost).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["setup", internalRoutes.menu.createGoal],
    ["follow-up", internalRoutes.forms.createSubscriberGoal],
    ["regular", internalRoutes.forms.createSubscriberGoalFollowUp],
    ["tiny", internalRoutes.forms.createSubscribeOnlyFollowUp],
    ["cta", internalRoutes.forms.createCtaOnlyFollowUp],
  ] as const)(
    "reports pre-handler errors through unhandledRequestErrorHandler on %s",
    async (_label, route) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const json = vi.fn();
        const status = vi.fn(() => ({ json }));
        const res = {
          headersSent: false,
          writableEnded: false,
          status,
          json,
        } as unknown as Response;
        await unhandledRequestErrorHandler(
          new Error("pre-handler boom"),
          { path: route, method: "POST" } as Request,
          res,
          vi.fn(),
        );
        expect(status).toHaveBeenCalledWith(200);
        expect(diagnosticLines(errorSpy, "unhandled_request_error")).toEqual([
          expect.objectContaining({ route, status: 500 }),
        ]);
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it("logs create_goal_setup_skipped on missing user and opens setup cleanly when signed in", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      (hoisted.context as { userId?: string | undefined }).userId = undefined;
      const skippedRes = { json: vi.fn() } as unknown as Response;
      await routes.get(internalRoutes.menu.createGoal)?.(
        { body: {} } as Request,
        skippedRes,
      );
      expect(diagnosticLines(info, "create_goal_setup_skipped")).toEqual([
        expect.objectContaining({ reason: "missing_user" }),
      ]);

      hoisted.context.userId = "t2_mod";
      const okRes = { json: vi.fn() } as unknown as Response;
      await routes.get(internalRoutes.menu.createGoal)?.(
        { body: {} } as Request,
        okRes,
      );
      expect(okRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ showForm: expect.any(Object) }),
      );
    } finally {
      info.mockRestore();
    }
  });

  it.each([
    ["setup", internalRoutes.menu.createGoal],
    ["follow-up", internalRoutes.forms.createSubscriberGoal],
  ] as const)(
    "serializes concurrent %s callbacks without corrupting the stored draft",
    async (kind, route) => {
      if (kind === "follow-up") {
        seedCreateGoalDraft("regular", "en");
      }
      const routes = createRouteHarness();
      const resA = { json: vi.fn() } as unknown as Response;
      const resB = { json: vi.fn() } as unknown as Response;
      const body =
        kind === "follow-up"
          ? {
              subscriberGoal: 200,
              postTitle: "Welcome!",
              subredditDisplayName: "ExampleSub",
              crosspost: false,
              colorTheme: ["red"],
              autoCreateNextGoal: true,
              language: ["en"],
            }
          : {};
      await Promise.all([
        routes.get(route)?.({ body } as Request, resA),
        routes.get(route)?.({ body } as Request, resB),
      ]);
      expect(resA.json).toHaveBeenCalledOnce();
      expect(resB.json).toHaveBeenCalledOnce();
      const storedDrafts = [...hoisted.redisValues.entries()].filter(([k]) =>
        k.includes("create_goal_draft"),
      );
      expect(storedDrafts.length).toBeGreaterThan(0);
      for (const [, raw] of storedDrafts) {
        expect(() => JSON.parse(raw)).not.toThrow();
      }
    },
  );

  it("logs internal_ui_failed and returns a failure toast when setup draft save rejects", async () => {
    hoisted.redis.set.mockRejectedValueOnce(new Error("redis unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const routes = createRouteHarness();
      const res = { json: vi.fn() } as unknown as Response;
      await routes.get(internalRoutes.menu.createGoal)?.(
        { body: {} } as Request,
        res,
      );
      expect(diagnosticLines(error, "internal_ui_failed")).toEqual([
        expect.objectContaining({
          workflow: "create_goal",
          phase: "setup_form",
        }),
      ]);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ showToast: expect.any(String) }),
      );
    } finally {
      error.mockRestore();
    }
  });

  describe("fresh-menu retry protection for pending manual creations (#444)", () => {
    const firstAttemptId = "create-goal-first111";
    const secondAttemptId = "create-goal-second222";
    const firstOpId = `manual-v2:t5_example:t2_mod:${firstAttemptId}`;

    async function createLostSubmissionAttempt(
      routes: Map<string, RouteHandler>,
    ): Promise<void> {
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: firstAttemptId,
      });
      hoisted.createGoalPost.mockRejectedValueOnce(
        new Error("submission response lost"),
      );
      const json = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${firstAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining(
            "Background checks are running automatically",
          ),
        }),
      );
    }

    it("warns the same moderator on fresh menu open while a submission is pending, and does not warn other moderators or after exhaustion", async () => {
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      // Same moderator opening a fresh menu gets a warning toast + setup form.
      const modRes = { json: vi.fn() } as unknown as Response;
      await routes.get(internalRoutes.menu.createGoal)?.(
        { body: {} } as Request,
        modRes,
      );
      expect(modRes.json).toHaveBeenCalledWith({
        showToast: expect.stringContaining("checked in the background"),
        showForm: expect.objectContaining({
          name: formNames.createGoalSetup,
        }),
      });

      // Another moderator does not receive the warning.
      hoisted.context.userId = "t2_other_mod";
      const otherRes = { json: vi.fn() } as unknown as Response;
      await routes.get(internalRoutes.menu.createGoal)?.(
        { body: {} } as Request,
        otherRes,
      );
      const otherPayload = (otherRes.json as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[0] as Record<string, unknown>;
      expect(otherPayload.showToast).toBeUndefined();
      expect(otherPayload.showForm).toBeDefined();

      // Exhausted attempt no longer warns the original moderator.
      hoisted.context.userId = "t2_mod";
      const opHash = hoisted.redisHashes.get(
        `subscriber_goal_creation_v1:${firstOpId}`,
      );
      expect(opHash).toBeDefined();
      opHash!.set("reconciliationStatus", "exhausted");
      const afterExhaustRes = { json: vi.fn() } as unknown as Response;
      await routes.get(internalRoutes.menu.createGoal)?.(
        { body: {} } as Request,
        afterExhaustRes,
      );
      const afterExhaustPayload = (
        afterExhaustRes.json as ReturnType<typeof vi.fn>
      ).mock.calls[0]?.[0] as Record<string, unknown>;
      expect(afterExhaustPayload.showToast).toBeUndefined();
      expect(afterExhaustPayload.showForm).toBeDefined();
    });

    it("offers to resume a matching pending attempt on fresh-menu retry and adopts the original post with only one outgoing submission", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse("2026-12-20T01:00:00.000Z"));
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      // Simulate 11 minutes passing (past Reddit's 10-minute form grant).
      // Moderator opens a fresh menu and reaches Step 3 with identical details.
      vi.advanceTimersByTime(11 * 60 * 1000);
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: secondAttemptId,
      });

      // Step 3 submit with fresh attempt ID does NOT submit a second post;
      // it offers to resume the matching pending attempt by default.
      const promptJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: promptJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      const promptResponse = promptJson.mock.calls[0]?.[0] as {
        showToast: string;
        showForm: {
          name: string;
          form: {
            fields: Array<{
              name: string;
              defaultValue?: string[];
              options?: Array<{ value: string }>;
            }>;
          };
        };
      };
      expect(promptResponse.showToast).toContain("matching post submission");
      const resolutionField = promptResponse.showForm.form.fields.find(
        (field) => field.name === "pendingAttemptResolution",
      );
      expect(resolutionField?.defaultValue).toEqual([`resume:${firstOpId}`]);
      expect(resolutionField?.options?.map((o) => o.value)).toEqual([
        `resume:${firstOpId}`,
        `new:${firstOpId}`,
      ]);

      // First resume check while original post is still not visible:
      // still only 1 outgoing submission, and the form keeps the resume option.
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () => []),
      });
      const stillPendingJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [`resume:${firstOpId}`],
          },
        } as Request,
        { json: stillPendingJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      const stillPendingResponse = stillPendingJson.mock.calls[0]?.[0] as {
        showToast: string;
        showForm: {
          form: {
            fields: Array<{ name: string; defaultValue?: string[] }>;
          };
        };
      };
      expect(stillPendingResponse.showToast).toContain(
        "Background checks are running automatically",
      );
      expect(
        stillPendingResponse.showForm.form.fields.find(
          (field) => field.name === "pendingAttemptResolution",
        )?.defaultValue,
      ).toEqual([`resume:${firstOpId}`]);

      // Advance past the next reconciliation window (5 minutes) and make the
      // original post visible with its stored submissionMarker.
      vi.advanceTimersByTime(6 * 60 * 1000);
      const marker = hoisted.redisHashes
        .get(`subscriber_goal_creation_v1:${firstOpId}`)
        ?.get("submissionMarker");
      expect(marker).toBeTruthy();
      hoisted.reddit.getNewPosts.mockReturnValue({
        all: vi.fn(async () => [
          {
            id: "t3_original_adopted",
            title: "Welcome!",
            subredditId: "t5_example",
            subredditName: "ExampleSub",
            createdAt: new Date(Date.parse("2026-12-20T01:00:05.000Z")),
            permalink: "/r/ExampleSub/comments/original_adopted/",
            approve: vi.fn(),
            highlight: vi.fn(async () => {
              hoisted.highlightedPostIds.push("t3_original_adopted");
            }),
            isHighlighted: vi.fn(async () => true),
          },
        ]),
      });
      hoisted.reddit.getPostData.mockResolvedValue({
        submissionMarker: marker,
      });

      const resumeSuccessJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [`resume:${firstOpId}`],
          },
        } as Request,
        { json: resumeSuccessJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(resumeSuccessJson).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining("created"),
          navigateTo:
            "https://reddit.com/r/ExampleSub/comments/t3_original_adopted",
        }),
      );
      // Both the fresh draft and the original draft are cleaned up.
      expect(
        hoisted.redisValues.has(
          `create_goal_draft_v5:t2_mod:${firstAttemptId}`,
        ),
      ).toBe(false);
      expect(
        hoisted.redisValues.has(
          `create_goal_draft_v5:t2_mod:${secondAttemptId}`,
        ),
      ).toBe(false);
    });

    it("preserves deliberate new goals when details differ, when the moderator explicitly chooses new, or when the earlier attempt is exhausted", async () => {
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      // 1. Different goal target proceeds immediately without a pending prompt.
      const diffGoalAttempt = "create-goal-diffgoal3";
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: diffGoalAttempt,
        postTitle: "Help us reach 2,500 subscribers!",
        subscriberGoal: 2500,
      });
      const diffGoalJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${diffGoalAttempt}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: diffGoalJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(2);
      expect(diffGoalJson).toHaveBeenCalledWith(
        expect.objectContaining({ navigateTo: expect.any(String) }),
      );

      // 2. Matching details with explicit "new:<opId>" override proceeds to submit.
      const overrideAttempt = "create-goal-override4";
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: overrideAttempt,
      });
      const overrideJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${overrideAttempt}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [`new:${firstOpId}`],
          },
        } as Request,
        { json: overrideJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(3);
      expect(overrideJson).toHaveBeenCalledWith(
        expect.objectContaining({ navigateTo: expect.any(String) }),
      );

      // 3. Exhausted pending attempt is excluded and proceeds immediately.
      hoisted.redisHashes
        .get(`subscriber_goal_creation_v1:${firstOpId}`)!
        .set("reconciliationStatus", "exhausted");
      const afterExhaustAttempt = "create-goal-exhausted5";
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: afterExhaustAttempt,
      });
      const afterExhaustJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${afterExhaustAttempt}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: afterExhaustJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(4);
      expect(afterExhaustJson).toHaveBeenCalledWith(
        expect.objectContaining({ navigateTo: expect.any(String) }),
      );
    });

    it("never claims absence or invites another submit when a pending attempt exhausts or goes missing before clicking Resume (#444 F4)", async () => {
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      // 1. Mark the pending attempt exhausted (e.g. after ambiguous or unsuccessful scans).
      hoisted.redisHashes
        .get(`subscriber_goal_creation_v1:${firstOpId}`)!
        .set("reconciliationStatus", "exhausted");
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: secondAttemptId,
      });
      const exhaustedJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [`resume:${firstOpId}`],
          },
        } as Request,
        { json: exhaustedJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      const exhaustedResponse = exhaustedJson.mock.calls[0]?.[0] as {
        showToast: string;
        showForm?: unknown;
      };
      expect(exhaustedResponse.showToast).toContain("may already be live");
      expect(exhaustedResponse.showToast).toContain("recent posts");
      expect(exhaustedResponse.showToast).not.toContain("without a live post");
      expect(exhaustedResponse.showForm).toBeUndefined();

      // 2. Missing operation state also returns uncertainty guidance without re-opening the form.
      const missingJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [
              "resume:manual-v2:t5_example:t2_mod:create-goal-missing",
            ],
          },
        } as Request,
        { json: missingJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      const missingResponse = missingJson.mock.calls[0]?.[0] as {
        showToast: string;
        showForm?: unknown;
      };
      expect(missingResponse.showToast).toContain("may already be live");
      expect(missingResponse.showToast).not.toContain("without a live post");
      expect(missingResponse.showForm).toBeUndefined();
    });

    it("navigates to the original post when background recovery completes while the selector is open, and refuses unverifiable completions (#444 F5)", async () => {
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      // Fresh menu reaches Step 3 and receives the pending selector.
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: secondAttemptId,
      });
      const promptJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: promptJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);

      // Background recovery completes op1 before the moderator clicks Resume.
      const opHash = hoisted.redisHashes.get(
        `subscriber_goal_creation_v1:${firstOpId}`,
      )!;
      opHash.set("status", "complete");
      opHash.set("postId", "t3_bg_completed");
      opHash.set(
        "crosspostDispatchResult",
        JSON.stringify({ status: "skipped" }),
      );
      opHash.set(
        "highlightResult",
        JSON.stringify({
          outcome: "highlighted",
          issues: [],
          capacityOutcome: "not_needed",
          cleanupOutcome: "not_needed",
          rollbackOutcome: "not_needed",
        }),
      );
      hoisted.reddit.getPostById.mockResolvedValueOnce({
        id: "t3_bg_completed",
        subredditId: "t5_example",
        subredditName: "ExampleSub",
        title: "Welcome!",
        removed: false,
        spam: false,
      });

      const resumeCompletedJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [`resume:${firstOpId}`],
          },
        } as Request,
        { json: resumeCompletedJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      const completedResponse = resumeCompletedJson.mock.calls[0]?.[0] as {
        showToast: string;
        navigateTo?: string;
        showForm?: unknown;
      };
      expect(completedResponse.navigateTo).toBe(
        "https://reddit.com/r/ExampleSub/comments/t3_bg_completed",
      );
      expect(completedResponse.showToast).toContain("created");
      expect(completedResponse.showForm).toBeUndefined();
      expect(
        hoisted.redisValues.has(
          `create_goal_draft_v5:t2_mod:${secondAttemptId}`,
        ),
      ).toBe(false);

      // Negative control: an unverifiable completion (missing crosspost metadata)
      // must NOT report success or submit a new post.
      opHash.set("crosspostDispatchResult", "not-valid-json");
      const thirdAttemptId = "create-goal-third333";
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: thirdAttemptId,
      });
      hoisted.reddit.getPostById.mockResolvedValueOnce({
        id: "t3_bg_completed",
        subredditId: "t5_example",
        subredditName: "ExampleSub",
        title: "Welcome!",
        removed: false,
        spam: false,
      });
      const uncertainJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${thirdAttemptId}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [`resume:${firstOpId}`],
          },
        } as Request,
        { json: uncertainJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      const uncertainResponse = uncertainJson.mock.calls[0]?.[0] as {
        showToast: string;
        navigateTo?: string;
        showForm?: unknown;
      };
      expect(uncertainResponse.navigateTo).toBeUndefined();
      expect(uncertainResponse.showForm).toBeUndefined();
      expect(uncertainResponse.showToast).toContain("may already be live");
    });

    it("serializes two simultaneously started matching fresh drafts under the community lease so only one outgoing submission runs, while a different goal proceeds (#444 F1/F9)", async () => {
      const routes = createRouteHarness();
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: firstAttemptId,
      });
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: secondAttemptId,
      });

      let enteredFirstSubmit!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        enteredFirstSubmit = resolve;
      });
      let releaseFirstSubmit!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirstSubmit = resolve;
      });
      hoisted.createGoalPost.mockImplementationOnce(async () => {
        enteredFirstSubmit();
        await firstGate;
        throw new Error("submission response lost");
      });

      const firstJson = vi.fn();
      const secondJson = vi.fn();
      // Start BOTH matching Step 3 callbacks simultaneously before either registers.
      const both = Promise.all([
        routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
          {
            body: {
              [`afterSubscribeButtonText__creation_attempt__${firstAttemptId}`]:
                "View the Top Post Today",
            },
          } as Request,
          { json: firstJson } as unknown as Response,
        ),
        routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
          {
            body: {
              [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
                "View the Top Post Today",
            },
          } as Request,
          { json: secondJson } as unknown as Response,
        ),
      ]);
      await firstEntered;
      releaseFirstSubmit();
      await both;

      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      const responses = [
        firstJson.mock.calls[0]?.[0] as { showToast: string },
        secondJson.mock.calls[0]?.[0] as { showToast: string },
      ];
      expect(
        responses.some((r) =>
          r.showToast.includes("Background checks are running automatically"),
        ),
      ).toBe(true);
      expect(
        responses.some((r) => r.showToast.includes("matching post submission")),
      ).toBe(true);

      // A different goal still proceeds cleanly.
      const diffAttemptId = "create-goal-diff-f1";
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: diffAttemptId,
        postTitle: "Reach 5,000 subscribers!",
        subscriberGoal: 5000,
      });
      const diffJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${diffAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: diffJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(2);
      expect(diffJson).toHaveBeenCalledWith(
        expect.objectContaining({ navigateTo: expect.any(String) }),
      );
    });

    it("fails closed on Redis pending-lookup errors and failed recovery registration, then recovers on retry (#444 F2)", async () => {
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      // 1. Reject the pending-match lookup on a matching retry -> must NOT submit.
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: secondAttemptId,
      });
      const origZRange = hoisted.redis.zRange.getMockImplementation()!;
      const origGet = hoisted.redis.get.getMockImplementation()!;
      hoisted.redis.get.mockImplementation(async (key: string) => {
        if (key.startsWith("manual_goal_creation_pending_match_v1:")) {
          throw new Error("redis read failed");
        }
        return origGet(key);
      });
      const failedLookupJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: failedLookupJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(failedLookupJson).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining("Try again"),
        }),
      );

      // Restore Redis -> retry now detects the pending match and offers Resume.
      hoisted.redis.get.mockImplementation(origGet);
      const recoveredLookupJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: recoveredLookupJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(recoveredLookupJson).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining("matching post submission"),
        }),
      );

      // 2. Reject per-user index zAdd during fresh registration -> must NOT submit.
      const freshAttemptId = "create-goal-f2-reg";
      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: freshAttemptId,
        postTitle: "Distinct Goal",
        subscriberGoal: 3000,
      });
      const origZAdd = hoisted.redis.zAdd.getMockImplementation()!;
      hoisted.redis.zAdd.mockImplementation(async (key, entry) => {
        if (key.startsWith("manual_goal_creation_pending_by_user_v1:")) {
          throw new Error("redis zAdd failed");
        }
        return origZAdd(key, entry);
      });
      const failedRegJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${freshAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: failedRegJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);

      // Restore zAdd -> retry succeeds cleanly with confirmed empty match lookup.
      hoisted.redis.zAdd.mockImplementation(origZAdd);
      hoisted.redis.zRange.mockImplementation(origZRange);
      const recoveredRegJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${freshAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: recoveredRegJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(2);
      expect(recoveredRegJson).toHaveBeenCalledWith(
        expect.objectContaining({ navigateTo: expect.any(String) }),
      );
    });

    it("does not allow another moderator's resume request to clear the original moderator's pending recovery", async () => {
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      // Another moderator tries to submit resume:<firstOpId>.
      hoisted.context.userId = "t2_other_mod";
      hoisted.reddit.getCurrentUser.mockResolvedValue({
        id: "t2_other_mod",
        username: "OtherMod",
      });
      hoisted.reddit.getModerators.mockReturnValue({
        all: vi.fn(async () => [
          {
            id: "t2_other_mod",
            username: "OtherMod",
            moderatorInfo: { modPermissions: ["all"] },
          },
        ]),
      });
      const otherAttemptId = "create-goal-other999";
      hoisted.redisValues.set(
        `create_goal_draft_v5:t2_other_mod:${otherAttemptId}`,
        JSON.stringify({
          version: 5,
          stage: "follow-up",
          creationAttemptId: otherAttemptId,
          language: "en",
          postHeight: "regular",
          subredditDisplayName: "ExampleSub",
          customDeveloperField: "",
          details: {
            kind: "subscriber-goal",
            postTitle: "Welcome!",
            subscriberGoal: 1000,
            colorTheme: "red",
            crosspost: true,
            afterSubscribePreset: "top-post-day",
          },
        }),
      );
      const otherJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${otherAttemptId}`]:
              "View the Top Post Today",
            pendingAttemptResolution: [`resume:${firstOpId}`],
          },
        } as Request,
        { json: otherJson } as unknown as Response,
      );

      // Zero new submissions, and the original moderator's recovery payload
      // and due-queue entry remain intact.
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(
        hoisted.redisValues.has(
          `manual_goal_creation_recovery_v1:${firstOpId}`,
        ),
      ).toBe(true);
      expect(
        hoisted.redisSortedSets
          .get("manual_goal_creation_recovery_due_v1")
          ?.has(firstOpId),
      ).toBe(true);
      expect(
        hoisted.redisSortedSets
          .get("manual_goal_creation_pending_by_user_v1:t2_mod")
          ?.has(firstOpId),
      ).toBe(true);
    });

    it("fails closed when a pending submission has a missing or malformed payload, then offers Resume once restored (#444 F6)", async () => {
      const routes = createRouteHarness();
      await createLostSubmissionAttempt(routes);

      const payloadKey = `manual_goal_creation_recovery_v1:${firstOpId}`;
      const savedPayload = hoisted.redisValues.get(payloadKey)!;
      expect(savedPayload).toBeTruthy();

      seedCreateGoalDraft("regular", "en", {
        creationAttemptId: secondAttemptId,
      });

      // 1. Missing payload -> must NOT submit a second post.
      hoisted.redisValues.delete(payloadKey);
      const missingPayloadJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: missingPayloadJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(missingPayloadJson).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining("Try again"),
        }),
      );

      // 2. Malformed JSON payload -> must NOT submit a second post.
      hoisted.redisValues.set(payloadKey, "{not-valid-json");
      const malformedPayloadJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: malformedPayloadJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(malformedPayloadJson).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining("Try again"),
        }),
      );

      // Valid JSON can still lack the fields needed to rule out a duplicate.
      const incomplete = JSON.parse(savedPayload) as {
        options: { postHeight?: string };
      };
      delete incomplete.options.postHeight;
      hoisted.redisValues.set(payloadKey, JSON.stringify(incomplete));
      const incompleteJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: incompleteJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(incompleteJson).toHaveBeenCalledWith({
        showToast: expect.stringContaining("Try again"),
      });

      // 3. Restore payload -> fresh Step 3 now offers Resume.
      hoisted.redisValues.set(payloadKey, savedPayload);
      const restoredJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${secondAttemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: restoredJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(restoredJson).toHaveBeenCalledWith(
        expect.objectContaining({
          showToast: expect.stringContaining("matching post submission"),
        }),
      );
    });

    it("repairs a missing due-queue entry before submitting on retry after a partial enqueue failure (#444 F7)", async () => {
      const routes = createRouteHarness();
      const attemptId = "create-goal-f7-retry";
      const opId = `manual-v2:t5_example:t2_mod:${attemptId}`;
      seedCreateGoalDraft("regular", "en", { creationAttemptId: attemptId });

      // Fail only the due-queue zAdd after the payload write.
      const origZAdd = hoisted.redis.zAdd.getMockImplementation()!;
      hoisted.redis.zAdd.mockImplementation(async (key, entry) => {
        if (key === "manual_goal_creation_recovery_due_v1") {
          throw new Error("due queue zAdd failed");
        }
        return origZAdd(key, entry);
      });
      const firstJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${attemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: firstJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(0);
      expect(
        hoisted.redisValues.has(`manual_goal_creation_recovery_v1:${opId}`),
      ).toBe(true);
      expect(
        hoisted.redisSortedSets
          .get("manual_goal_creation_recovery_due_v1")
          ?.has(opId) ?? false,
      ).toBe(false);

      // Restore Redis and retry the same attempt: verify the due-queue entry
      // ALREADY exists inside createGoalPost before the post is submitted.
      hoisted.redis.zAdd.mockImplementation(origZAdd);
      let duePresentAtSubmit = false;
      const origCreateGoalPost =
        hoisted.createGoalPost.getMockImplementation()!;
      hoisted.createGoalPost.mockImplementationOnce(async (...args) => {
        duePresentAtSubmit = Boolean(
          hoisted.redisSortedSets
            .get("manual_goal_creation_recovery_due_v1")
            ?.has(opId),
        );
        return origCreateGoalPost(...args);
      });
      const retryJson = vi.fn();
      await routes.get(internalRoutes.forms.createSubscriberGoalFollowUp)?.(
        {
          body: {
            [`afterSubscribeButtonText__creation_attempt__${attemptId}`]:
              "View the Top Post Today",
          },
        } as Request,
        { json: retryJson } as unknown as Response,
      );
      expect(hoisted.createGoalPost).toHaveBeenCalledTimes(1);
      expect(duePresentAtSubmit).toBe(true);
      expect(retryJson).toHaveBeenCalledWith(
        expect.objectContaining({ navigateTo: expect.any(String) }),
      );
    });
  });
});
