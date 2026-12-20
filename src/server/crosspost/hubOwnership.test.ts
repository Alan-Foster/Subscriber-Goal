/**
 * #205: what the hub may undo, whose revisions it applies, how long it keeps a
 * deletion, and what a repeated source deletion does. Every case runs the real
 * hub dispatch, and the real mod-action trigger where a moderator acts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  reddit: {
    getWikiPageRevisions: vi.fn(),
    getPostById: vi.fn(),
    getSubredditInfoById: vi.fn(),
    getNewPosts: vi.fn(),
    getAppUser: vi.fn(),
    crosspost: vi.fn(),
    updateWikiPage: vi.fn(),
  },
  redis: undefined as RedisClient | undefined,
}));
vi.mock("@devvit/web/server", () => ({
  reddit: hoisted.reddit,
  get redis() {
    return hoisted.redis;
  },
  scheduler: {},
  context: { subredditName: "SubGoal", subredditId: "t5_hub" },
}));
vi.mock("../core/appAccountRecovery", () => ({
  handleAppAccountModeratorAction: vi.fn(),
}));

import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";
import {
  createSourcePostDeletionJob,
  queueConfirmedSourceDeletionCleanup,
} from "../core/sourcePostDeletion";
import {
  crosspostDeletionDueKey,
  crosspostDeletionMarkersKey,
  crosspostWikiPages,
} from "../data/crosspostData";
import {
  getSourcePostDeletionIntent,
  sourcePostDeletionDueKey,
  sourcePostDeletionIntentId,
  sourcePostDeletionIntentsKey,
} from "../data/sourcePostDeletion";
import { dispatchDueJobs } from "../jobs/runner";
import type { ServerAppSettings } from "../settings";
import { FakeRedisImpl } from "../testing/faultHarness";
import { onModAction } from "../triggers/modAction";
import type { RedditClient, RedisClient } from "../types";
import {
  cleanupDeletionMarkers,
  deletionMarkerCleanupCursorKey,
} from "./deletionMarkerCleanup";
import { processCrosspostDispatchQueue } from "./dispatch";
import { getWikiReadStateKey } from "./wikiPageReader";

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.parse("2026-12-15T12:00:00Z");
const unavailable = new Error("14 UNAVAILABLE: upstream connect error");
const pages = {
  post: crosspostWikiPages.newPost,
  ...crosspostWikiPages.action,
};
type Page = keyof typeof pages;
type Action = Exclude<Page, "post">;

const settings: ServerAppSettings = {
  promoSubreddit: "SubGoal",
  crosspostAuthoritySubreddit: "SubGoal",
  crosspostMaxSourcePostAgeMinutes: 180,
  crosspostIngestionEnabled: true,
  crosspostMaxRevisionAgeMinutes: 180,
  maxCrosspostsPerRun: 5,
  maxCrosspostsPerHour: 30,
  crosspostRetryWindowMinutes: 1440,
  crosspostRetryBaseDelaySeconds: 60,
  crosspostRetryMaxDelayMinutes: 30,
  crosspostPendingBatchSize: 25,
};

type Revision = { id: string; reason: string; date: Date; authorId?: string };
type Mirror = {
  removed: boolean;
  spam: boolean;
  removedBy?: string;
  removedByCategory?: string;
};
type Line = { level: string; event?: string; [key: string]: unknown };

const mirrorId = "t3_amirror";
const markKey = `crosspostMirrorRemovalV1:${mirrorId}`;

describe("hub ownership (#205)", () => {
  let redis: RedisClient;
  let wiki: Record<Page, Revision[]>;
  let lines: Line[];
  let mirror: Mirror;
  let calls: string[];
  let beforeModeration: (action: string) => void;
  let afterModeration: (action: string) => void;

  beforeEach(() => {
    vi.resetAllMocks();
    resetDiagnosticOnceKeys();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    redis = new FakeRedisImpl() as unknown as RedisClient;
    hoisted.redis = redis;
    wiki = { post: [], remove: [], approve: [], delete: [] };
    lines = [];
    calls = [];
    mirror = { removed: false, spam: false };
    beforeModeration = () => undefined;
    afterModeration = () => undefined;
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        const json = /^\[[\w:-]+\] (\{.*\})$/.exec(String(line))?.[1];
        if (json) lines.push({ level, ...(JSON.parse(json) as object) });
      });
    }
    hoisted.reddit.getWikiPageRevisions.mockImplementation(
      ({ page }: { page: string }) => ({
        get: async () =>
          wiki[(Object.keys(pages) as Page[]).find((n) => pages[n] === page)!],
      }),
    );
    const moderate = (action: string, change: () => void) => async () => {
      calls.push(action);
      beforeModeration(action);
      change();
      afterModeration(action);
    };
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      authorId: "t2_app",
      subredditId: "t5_source",
      subredditName: id === mirrorId ? "SubGoal" : "Source",
      createdAt: new Date(start - minute),
      nsfw: false,
      ...mirror,
      remove: moderate("remove", () => {
        // Reddit names the account that took a post down.
        mirror = {
          removed: true,
          spam: false,
          removedBy: "subscriber-goal",
          removedByCategory: "moderator",
        };
      }),
      approve: moderate("approve", () => {
        mirror = { removed: false, spam: false };
      }),
      delete: moderate("delete", () => undefined),
    }));
    hoisted.reddit.getSubredditInfoById.mockResolvedValue({ isNsfw: false });
    hoisted.reddit.getAppUser.mockResolvedValue({
      id: "t2_app",
      username: "subscriber-goal",
    });
    hoisted.reddit.getNewPosts.mockReturnValue({
      get: async () => [],
      async *[Symbol.asyncIterator]() {
        yield* [];
      },
    });
    hoisted.reddit.crosspost.mockImplementation(
      async ({ postId }: { postId: string }) => ({ id: `${postId}mirror` }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const tick = (at = Date.now()) => {
    vi.setSystemTime(at);
    return processCrosspostDispatchQueue(settings, "scheduler_posts_updater");
  };
  const mapMirror = () => redis.hSet("crosspostList", { t3_a: mirrorId });
  const write = (page: Page, id: string, authorId?: string) =>
    wiki[page].unshift({
      id,
      reason:
        page === "post"
          ? "Post t3_a with goal 10"
          : `Dispatch ${page} for t3_a`,
      date: new Date(),
      ...(authorId ? { authorId } : {}),
    });
  const act = (action: Action, id: string = action) =>
    write(action, id, "t2_app");
  const hubAction = (
    action: string,
    moderator?: string,
    agoMs: number | undefined = 0,
  ) =>
    onModAction({
      action,
      actionedAt: new Date(Date.now() - agoMs).toISOString(),
      ...(moderator ? { moderator: { name: moderator } } : {}),
      targetPost: { id: mirrorId, authorId: "t2_app" },
    });
  const processed = (id: string) => redis.hGet("processedRevisions", id);
  const reasons = (reason: string) => lines.filter((l) => l.reason === reason);
  const phases = (phase: string) => lines.filter((l) => l.phase === phase);
  const isDown = () => mirror.removed || mirror.spam;

  describe("approving a hub post (F-14-2)", () => {
    beforeEach(mapMirror);

    it("restores a hub post that the app removed, once", async () => {
      act("remove");
      await tick();
      // Reddit reports the app's own removal to the hub like any other.
      await hubAction("removelink", "Subscriber-Goal");
      expect(isDown()).toBe(true);
      act("approve");
      expect(await tick(start + minute)).toMatchObject({ actionsMirrored: 1 });
      expect(isDown()).toBe(false);
      expect(await redis.get(markKey)).toBeUndefined();
      await tick(start + 2 * minute);
      expect(calls).toEqual(["remove", "approve"]);
    });

    it.each<[string, Mirror]>([
      ["removed", { removed: true, spam: false }],
      ["marked as spam", { removed: false, spam: true }],
      [
        "filtered",
        { removed: false, spam: false, removedByCategory: "automod_filtered" },
      ],
    ])("leaves a hub post alone that the hub %s", async (_label, state) => {
      mirror = state;
      // A source removal of a post that is already down isn't the app's own.
      act("remove");
      await tick();
      act("approve");
      await tick(start + minute);
      expect(calls).toEqual(["remove"]);
      expect(await processed("approve")).toBe("t3_a");
      expect(reasons("action_approve_skipped_hub_removal")).toEqual([
        expect.objectContaining({ level: "info", crosspostId: mirrorId }),
      ]);
      await tick(start + 2 * minute);
      expect(reasons("action_approve_skipped_hub_removal")).toHaveLength(1);
    });

    it("has nothing to restore when the hub post is live", async () => {
      act("approve");
      expect(await tick()).toMatchObject({
        actionsMirrored: 0,
        crosspostsSkipped: 1,
      });
      expect(calls).toEqual([]);
      expect(reasons("action_approve_skipped_not_removed")).toHaveLength(1);
      expect(reasons("action_approve_skipped_hub_removal")).toEqual([]);
    });

    it.each([
      ["removelink", "HubMod"],
      ["spamlink", "HubMod"],
      ["approvelink", "HubMod"],
      ["removelink", undefined],
      ["removelink", "[masked]"],
    ])("keeps the hub's decision after %s by %s", async (action, moderator) => {
      act("remove");
      await tick();
      expect(await redis.get(markKey)).toBeDefined();
      await hubAction(action, moderator);
      act("approve");
      await tick(start + minute);
      expect(calls).toEqual(["remove"]);
      expect(reasons("action_approve_skipped_hub_removal")).toHaveLength(1);
    });

    it.each([
      ["well before", 60_000, true],
      ["just before", 10_000, false],
      ["a moment before", 1_000, false],
    ])(
      "handles a late event from %s the app's removal",
      async (_label, agoMs, restored) => {
        act("remove");
        await tick();
        await hubAction("approvelink", "HubMod", agoMs);
        act("approve");
        await tick(start + minute);
        expect(isDown()).toBe(!restored);
        expect(phases("before_app_removal")).toHaveLength(restored ? 1 : 0);
      },
    );

    it.each([undefined, "not a date"])(
      "counts an event dated %s as a newer decision",
      async (actionedAt) => {
        act("remove");
        await tick();
        await onModAction({
          action: "removelink",
          ...(actionedAt ? { actionedAt } : {}),
          moderator: { name: "HubMod" },
          targetPost: { id: mirrorId, authorId: "t2_app" },
        });
        expect(await redis.get(markKey)).toBeUndefined();
      },
    );

    it("reports a hub removal that names no post", async () => {
      await onModAction({
        action: "removelink",
        moderator: { name: "HubMod" },
      });
      expect(phases("missing_target_post")).toEqual([
        expect.objectContaining({
          level: "warn",
          event: "mod_action_validation_failed",
          category: "removelink",
        }),
      ]);
      // approvelink without a post has its own report, and only that one.
      lines = [];
      await onModAction({
        action: "approvelink",
        moderator: { name: "HubMod" },
      });
      expect(
        lines.filter((l) => l.event === "mod_action_validation_failed"),
      ).toHaveLength(1);
    });

    it("leaves a hub post down when the mark is damaged, and says so", async () => {
      mirror.removed = true;
      await redis.set(markKey, "broken");
      act("approve");
      await tick();
      expect(calls).toEqual([]);
      expect(phases("mirror_removal_decode")).toEqual([
        expect.objectContaining({
          level: "warn",
          event: "persisted_record_shape_invalid",
          recordId: mirrorId,
        }),
      ]);
    });

    it("drops the mark when the hub post is gone", async () => {
      act("remove");
      await tick();
      const getPost = hoisted.reddit.getPostById.getMockImplementation()!;
      hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
        ...((await getPost(id)) as object),
        ...(id === mirrorId ? { subredditName: "Elsewhere" } : {}),
      }));
      act("approve");
      await tick(start + minute);
      expect(calls).toEqual(["remove"]);
      expect(await redis.hGet("crosspostList", "t3_a")).toBeUndefined();
      expect(await redis.get(markKey)).toBeUndefined();
    });

    it("ignores hub actions that don't decide whether the post is up", async () => {
      act("remove");
      await tick();
      await hubAction("editflair", "HubMod");
      expect(await redis.get(markKey)).toBeDefined();
    });

    it.each([
      ["an error", () => Promise.reject(unavailable)],
      ["no account", () => Promise.resolve(undefined)],
    ])(
      "still tells the app from a moderator when the lookup gives %s",
      async (_label, answer) => {
        act("remove");
        await tick();
        hoisted.reddit.getAppUser.mockImplementation(answer);
        await hubAction("removelink", "subscriber-goal");
        expect(await redis.get(markKey)).toBeDefined();
        await hubAction("removelink", "HubMod");
        expect(await redis.get(markKey)).toBeUndefined();
        expect(phases("hub_app_account_lookup")).toHaveLength(2);
      },
    );

    const failRemoval = async () => {
      act("remove");
      beforeModeration = () => {
        throw unavailable;
      };
      expect(await tick()).toMatchObject({ actionsFailed: 1 });
      beforeModeration = () => undefined;
    };

    it.each<[string, Mirror, string]>([
      ["live", { removed: false, spam: false }, "not_removed"],
      ["spam", { removed: false, spam: true }, "hub_removal"],
      [
        "removed by a moderator",
        {
          removed: true,
          spam: false,
          removedBy: "HubMod",
          removedByCategory: "moderator",
        },
        "hub_removal",
      ],
      [
        "filtered",
        { removed: true, spam: false, removedByCategory: "automod_filtered" },
        "hub_removal",
      ],
      [
        "down without a name",
        { removed: true, spam: false, removedByCategory: "moderator" },
        "unconfirmed_removal",
      ],
    ])(
      "doesn't approve a hub post that is %s after the app's removal failed",
      async (_label, state, reason) => {
        await failRemoval();
        mirror = state;
        act("approve");
        await tick(start + minute);
        expect(calls).toEqual(["remove"]);
        expect(mirror).toEqual(state);
        expect(await processed("approve")).toBe("t3_a");
        expect(reasons(`action_approve_skipped_${reason}`)).toEqual([
          expect.objectContaining({
            level: reason === "unconfirmed_removal" ? "warn" : "info",
          }),
        ]);
        // The failed try doesn't allow a later approval either.
        expect(await redis.get(markKey)).toBeUndefined();
      },
    );

    it("restores a lost removal that was never retried", async () => {
      act("remove");
      afterModeration = () => {
        throw unavailable;
      };
      await tick();
      afterModeration = () => undefined;
      act("approve");
      await tick(start + minute);
      expect(calls).toEqual(["remove", "approve"]);
      expect(isDown()).toBe(false);
    });

    it("doesn't take over someone else's removal when it tries again", async () => {
      await failRemoval();
      mirror = { removed: true, spam: false, removedByCategory: "moderator" };
      await tick(start + minute);
      act("approve");
      await tick(start + 2 * minute);
      expect(calls).toEqual(["remove", "remove"]);
      expect(isDown()).toBe(true);
    });

    it.each<[string, Partial<Mirror>, boolean]>([
      ["the app", { removedBy: "Subscriber-Goal" }, true],
      ["nobody", {}, true],
      ["a hub moderator", { removedBy: "HubMod" }, false],
    ])(
      "checks who Reddit names for a confirmed removal: %s",
      async (_label, by, restored) => {
        act("remove");
        await tick();
        // No event about this reached the app yet.
        mirror = {
          removed: true,
          spam: false,
          removedByCategory: "moderator",
          ...by,
        };
        act("approve");
        await tick(start + minute);
        expect(isDown()).toBe(!restored);
      },
    );

    it("doesn't approve a hub post that is live again", async () => {
      act("remove");
      await tick();
      // A hub moderator approved it, and that event hasn't arrived yet.
      mirror = { removed: false, spam: false };
      act("approve");
      await tick(start + minute);
      expect(calls).toEqual(["remove"]);
      expect(reasons("action_approve_skipped_not_removed")).toHaveLength(1);
      expect(await redis.get(markKey)).toBeUndefined();
    });

    it("keeps its own removal when the source removes again", async () => {
      act("remove");
      await tick();
      mirror = { removed: true, spam: false, removedByCategory: "moderator" };
      act("remove", "remove_2");
      await tick(start + minute);
      mirror = { removed: true, spam: false, removedByCategory: "moderator" };
      act("approve");
      await tick(start + 2 * minute);
      expect(calls).toEqual(["remove", "remove", "approve"]);
    });

    it.each(["before", "while"])(
      "keeps a moderator's decision made %s the removal is confirmed",
      async (moment) => {
        const fake = redis as unknown as FakeRedisImpl;
        fake.detectConflicts = true;
        const decide = () => hubAction("approvelink", "HubMod");
        let decided: Promise<unknown> | undefined;
        act("remove");
        if (moment === "before") {
          const getPost = hoisted.reddit.getPostById.getMockImplementation()!;
          hoisted.reddit.getPostById.mockImplementation(async (id: string) => {
            const post = (await getPost(id)) as { remove: () => Promise<void> };
            return {
              ...post,
              remove: async () => {
                await post.remove();
                await (decided ??= decide());
              },
            };
          });
        } else {
          const get = fake.get.bind(fake);
          let armed = false;
          afterModeration = () => {
            armed = true;
          };
          vi.spyOn(fake, "get").mockImplementation(async (key) => {
            const value = await get(key);
            if (armed && key === markKey) {
              armed = false;
              await (decided ??= decide());
            }
            return value;
          });
        }
        await tick();
        expect(decided).toBeDefined();
        expect(fake.strings.get(markKey)).toBeUndefined();
      },
    );

    it("restores a removal whose answer was lost", async () => {
      act("remove");
      afterModeration = () => {
        throw unavailable;
      };
      expect(await tick()).toMatchObject({ actionsFailed: 1 });
      afterModeration = () => undefined;
      await tick(start + minute);
      act("approve");
      await tick(start + 2 * minute);
      expect(calls).toEqual(["remove", "remove", "approve"]);
      expect(isDown()).toBe(false);
    });

    it("doesn't remove a hub post before its mark is saved", async () => {
      const set = FakeRedisImpl.prototype.set;
      const fault = vi
        .spyOn(FakeRedisImpl.prototype, "set")
        .mockImplementation(async function (
          this: FakeRedisImpl,
          ...args: Parameters<typeof set>
        ) {
          if (args[0] === markKey) throw unavailable;
          return await set.apply(this, args);
        });
      act("remove");
      expect(await tick()).toMatchObject({ actionsFailed: 1 });
      expect(calls).toEqual([]);
      fault.mockRestore();
      await tick(start + minute);
      expect(calls).toEqual(["remove"]);
    });

    it("approves again when the approval failed", async () => {
      act("remove");
      await tick();
      act("approve");
      beforeModeration = () => {
        throw unavailable;
      };
      expect(await tick(start + minute)).toMatchObject({ actionsFailed: 1 });
      expect(await redis.get(markKey)).toBeDefined();
      beforeModeration = () => undefined;
      await tick(start + 2 * minute);
      expect(isDown()).toBe(false);
    });

    it("expires the mark, and drops it with the mapping", async () => {
      act("remove");
      await tick();
      const { strings } = redis as unknown as FakeRedisImpl;
      expect(strings.get(markKey)?.expiresAt).toBe(start + 31 * day);
      act("delete");
      await tick(start + minute);
      await tick(start + 2 * minute);
      expect(calls).toEqual(["remove", "delete"]);
      expect(await redis.get(markKey)).toBeUndefined();
    });
  });

  describe("revision authors (F-14-5)", () => {
    /** An app revision that an earlier run finished, still in the listing. */
    const seenBefore = async (page: Page) => {
      write(page, "earlier", "t2_app");
      await redis.hSet("processedRevisions", { earlier: "t3_a" });
    };

    it.each(["post", "remove", "approve", "delete"] as const)(
      "doesn't apply a %s revision from another account",
      async (page) => {
        if (page !== "post") await mapMirror();
        if (page === "approve") {
          mirror.removed = true;
          await redis.set(markKey, `confirmed:${start}`);
        }
        await seenBefore("post");
        write(page, "forged", "t2_stranger");
        expect(await tick()).toMatchObject({ status: "success" });
        await tick(start + minute);
        expect(calls).toEqual([]);
        expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
        expect(
          await redis.hGet(crosspostDeletionMarkersKey, "t3_a"),
        ).toBeUndefined();
        expect(await processed("forged")).toBe("t3_a");
        expect(phases("foreign_author")).toEqual([
          expect.objectContaining({
            level: "warn",
            event: "crosspost_revision_skipped",
            category: page,
            recordId: "forged",
          }),
        ]);
      },
    );

    it("waits when nothing it read is by the app account", async () => {
      // The whole listing has another author, so the IDs may not match at all.
      await mapMirror();
      hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_mismatch" });
      act("remove");
      write("post", "new", "t2_app");
      for (let run = 0; run < 3; run += 1) {
        const result = await tick(start + run * minute);
        expect(result.status).toBe("partial");
        expect(result.errorMessage).toContain("none read were by the app");
      }
      expect(calls).toEqual([]);
      for (const id of ["remove", "new"])
        expect(await processed(id)).toBeUndefined();
      for (const page of [pages.post, pages.remove])
        expect(
          await redis.get(getWikiReadStateKey("SubGoal", page)),
        ).toBeUndefined();
      expect(phases("foreign_author")).toEqual([]);
      // Each waiting revision is named once, not once a minute.
      expect(phases("app_author_not_seen").map((l) => l.recordId)).toEqual([
        "new",
        "remove",
      ]);

      hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_app" });
      expect(await tick(start + 3 * minute)).toMatchObject({
        status: "success",
        newPostsSeen: 1,
        actionsMirrored: 1,
      });
      expect(calls).toEqual(["remove"]);
    });

    it("drops a waiting revision once the app's own ones show up", async () => {
      await mapMirror();
      write("delete", "forged", "t2_stranger");
      expect((await tick()).status).toBe("partial");
      expect(await processed("forged")).toBeUndefined();
      act("remove");
      await tick(start + minute);
      await seenBefore("delete");
      expect((await tick(start + 2 * minute)).status).toBe("success");
      expect(await processed("forged")).toBe("t3_a");
      expect(calls).toEqual(["remove"]);
    });

    it.each<[Page, Page]>([
      ["post", "remove"],
      ["remove", "post"],
      ["approve", "delete"],
      ["delete", "approve"],
    ])(
      "settles a forged %s revision by an app revision on the %s page",
      async (forged, genuine) => {
        await mapMirror();
        write(forged, "forged", "t2_stranger");
        write(genuine, "genuine", "t2_app");
        await redis.hSet("processedRevisions", { genuine: "t3_a" });
        expect(await tick()).toMatchObject({ status: "success" });
        expect(await processed("forged")).toBe("t3_a");
        expect(
          await redis.get(getWikiReadStateKey("SubGoal", pages[forged])),
        ).toBeDefined();
        expect(phases("foreign_author")).toHaveLength(1);
        expect(phases("app_author_not_seen")).toEqual([]);
        expect(calls).toEqual([]);
        expect(hoisted.reddit.crosspost).not.toHaveBeenCalled();
      },
    );

    it("applies a removal and settles a forged post in the same run", async () => {
      await mapMirror();
      write("post", "forged", "t2_stranger");
      act("remove");
      expect(await tick()).toMatchObject({
        status: "success",
        newPostsSeen: 0,
        actionsMirrored: 1,
      });
      expect(await processed("forged")).toBe("t3_a");
      await tick(start + minute);
      expect(calls).toEqual(["remove"]);
    });

    it("separates a forged revision from the app's on the same page", async () => {
      await mapMirror();
      act("remove");
      write("remove", "forged", "t2_stranger");
      expect(await tick()).toMatchObject({
        status: "success",
        actionsMirrored: 1,
      });
      expect(await processed("forged")).toBe("t3_a");
      expect(phases("foreign_author")).toHaveLength(1);
      expect(phases("app_author_not_seen")).toEqual([]);
    });

    it("applies the app's revisions with one account lookup per pass", async () => {
      await mapMirror();
      act("remove");
      act("delete");
      // This entry skips the mapping rebuild, which reads the account too.
      const run = () =>
        processCrosspostDispatchQueue(settings, "mod_action_wikirevise");
      await run();
      expect(hoisted.reddit.getAppUser).toHaveBeenCalledOnce();
      await run();
      expect(calls).toEqual(["remove", "delete"]);
      expect(hoisted.reddit.getAppUser).toHaveBeenCalledOnce();
      expect(phases("author_unknown")).toEqual([]);
    });

    it("applies a revision without an author and says so once", async () => {
      await mapMirror();
      write("remove", "unsigned");
      hoisted.reddit.getAppUser.mockRejectedValue(unavailable);
      expect(await tick()).toMatchObject({ actionsMirrored: 1 });
      await tick(start + minute);
      expect(phases("author_unknown")).toEqual([
        expect.objectContaining({
          level: "info",
          event: "crosspost_revision_author_unknown",
          recordId: "unsigned",
        }),
      ]);
    });

    it.each([
      ["an error", () => Promise.reject(unavailable)],
      ["no account", () => Promise.resolve(undefined)],
    ])(
      "waits while the app account lookup gives %s",
      async (_label, answer) => {
        await mapMirror();
        act("remove");
        write("post", "new", "t2_app");
        hoisted.reddit.getAppUser.mockImplementation(answer);
        const run = await tick();
        expect(run.status).toBe("partial");
        expect(run.errorMessage).toContain("app account unknown");
        expect(calls).toEqual([]);
        expect(await processed("remove")).toBeUndefined();
        for (const page of [pages.post, pages.remove])
          expect(
            await redis.get(getWikiReadStateKey("SubGoal", page)),
          ).toBeUndefined();
        expect(phases("app_account_lookup")).toHaveLength(1);

        hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_app" });
        expect(await tick(start + minute)).toMatchObject({
          status: "success",
          newPostsSeen: 1,
          actionsMirrored: 1,
        });
        expect(calls).toEqual(["remove"]);
      },
    );
  });

  describe("old deletion markers (F-14-6)", () => {
    const marker = (id: string, ageMs: number) => ({
      [id]: JSON.stringify({
        sourcePostId: id,
        firstRevisionId: "rev",
        recordedAtMs: start - ageMs,
      }),
    });
    const stored = async () =>
      Object.keys(await redis.hGetAll(crosspostDeletionMarkersKey)).sort();
    const pageScan = (size: number) =>
      vi
        .spyOn(FakeRedisImpl.prototype, "hScan")
        .mockImplementation(async function (this: FakeRedisImpl, key, cursor) {
          const all = [...(this.hashes.get(key) ?? [])].map(
            ([field, value]) => ({ field, value }),
          );
          const next = cursor + size;
          return {
            cursor: next < all.length ? next : 0,
            fieldValues: all.slice(cursor, next),
          };
        });

    it("drops markers past 30 days and keeps the rest", async () => {
      await redis.hSet(crosspostDeletionMarkersKey, {
        ...marker("t3_old", 30 * day + 1),
        ...marker("t3_edge", 30 * day),
        ...marker("t3_due", 90 * day),
        "not a post": "x",
      });
      await redis.zAdd(crosspostDeletionDueKey, {
        member: "t3_due",
        score: start + day,
      });
      await tick();
      expect(await stored()).toEqual(["t3_due", "t3_edge"]);
      expect(phases("deletion_marker_cleanup")).toEqual([
        expect.objectContaining({ level: "info", count: 2, repaired: 0 }),
      ]);
      // Six hours later there's nothing left to do, and nothing is logged.
      await redis.hDel(crosspostDeletionMarkersKey, ["t3_edge"]);
      await tick(start + 6 * 60 * minute);
      expect(phases("deletion_marker_cleanup")).toHaveLength(1);
    });

    it.each(["{", "{}"])(
      "dates a damaged marker (%s) and drops it 30 days later",
      async (value) => {
        await redis.hSet(crosspostDeletionMarkersKey, { t3_bad: value });
        await tick();
        expect(await stored()).toEqual(["t3_bad"]);
        await tick(start + 30 * day);
        expect(await stored()).toEqual(["t3_bad"]);
        await tick(start + 31 * day);
        expect(await stored()).toEqual([]);
      },
    );

    it("continues a long scan on the next run, not six hours later", async () => {
      pageScan(1);
      await redis.hSet(crosspostDeletionMarkersKey, {
        ...marker("t3_new", day),
        ...marker("t3_old", 31 * day),
      });
      await tick();
      expect(await stored()).toEqual(["t3_new", "t3_old"]);
      expect(await redis.get(deletionMarkerCleanupCursorKey)).toBe("1");
      await tick(start + minute);
      expect(await stored()).toEqual(["t3_new"]);
      // The scan is over, so nothing is read until the next cleanup.
      expect(await redis.get(deletionMarkerCleanupCursorKey)).toBeUndefined();
    });

    it.each([
      [
        "scheduled",
        (fake: FakeRedisImpl) =>
          fake.zAdd(crosspostDeletionDueKey, {
            member: "t3_old",
            score: start,
          }),
      ],
      [
        "stored",
        (fake: FakeRedisImpl) =>
          fake.hSet(crosspostDeletionMarkersKey, marker("t3_old", 0)),
      ],
    ])("keeps a marker %s again during the scan", async (_label, again) => {
      const fake = redis as unknown as FakeRedisImpl;
      fake.detectConflicts = true;
      await redis.hSet(crosspostDeletionMarkersKey, marker("t3_old", 31 * day));
      const zScore = fake.zScore.bind(fake);
      vi.spyOn(fake, "zScore").mockImplementationOnce(async (key, member) => {
        const before = await zScore(key, member);
        await again(fake);
        return before;
      });
      await cleanupDeletionMarkers(redis, start, true);
      expect(await stored()).toEqual(["t3_old"]);
    });

    it("finishes a scan that failed partway through", async () => {
      await redis.hSet(crosspostDeletionMarkersKey, marker("t3_old", 31 * day));
      const fault = vi
        .spyOn(FakeRedisImpl.prototype, "hDel")
        .mockRejectedValueOnce(unavailable);
      await tick();
      expect(await stored()).toEqual(["t3_old"]);
      expect(phases("bookkeeping_cleanup")).toHaveLength(1);
      fault.mockRestore();
      await tick(start + minute);
      expect(await stored()).toEqual([]);
    });

    it("drops a marker once when two runs overlap", async () => {
      (redis as unknown as FakeRedisImpl).detectConflicts = true;
      await redis.hSet(crosspostDeletionMarkersKey, marker("t3_old", 31 * day));
      await Promise.all([
        cleanupDeletionMarkers(redis, start, true),
        cleanupDeletionMarkers(redis, start, true),
      ]);
      expect(await stored()).toEqual([]);
    });
  });

  it("handles a source deletion that was published twice (#391)", async () => {
    await mapMirror();
    const source = new FakeRedisImpl();
    const sourceRedis = source as unknown as RedisClient;
    const sourceReddit = hoisted.reddit as unknown as RedditClient;
    const published = () => wiki.delete.length;
    hoisted.reddit.updateWikiPage.mockImplementation(async () => {
      act("delete", `delete_${published() + 1}`);
    });
    // The hub has the revision, but the source can't save that it was sent.
    const hSet = source.hSet.bind(source);
    let failures = 1;
    vi.spyOn(source, "hSet").mockImplementation(async (key, fields) => {
      if (
        failures > 0 &&
        key === sourcePostDeletionIntentsKey &&
        Object.values(fields).some((v) => v.includes('"status":"dispatched"'))
      ) {
        failures -= 1;
        throw unavailable;
      }
      return await hSet(key, fields);
    });
    const intentId = sourcePostDeletionIntentId("t5_source", "t3_a");
    const intentStatus = async () =>
      (await getSourcePostDeletionIntent(sourceRedis, intentId))?.status;
    const runSourceJob = () =>
      dispatchDueJobs(sourceRedis, [
        createSourcePostDeletionJob(sourceReddit, sourceRedis, settings),
      ]);

    await queueConfirmedSourceDeletionCleanup(
      sourceReddit,
      sourceRedis,
      settings,
      {
        postId: "t3_a",
        subredditId: "t5_source",
        subredditName: "Source",
      },
    );
    expect(failures).toBe(0);
    expect(published()).toBe(1);
    expect(await intentStatus()).toBe("dispatch_pending");

    // The hub finishes the first revision before the source repeats it.
    await tick();
    await tick(start + minute);
    expect(calls).toEqual(["delete"]);
    expect(await redis.hGet("crosspostList", "t3_a")).toBeUndefined();

    // Restarted from what was saved, the source publishes once more and ends.
    await runSourceJob();
    expect(published()).toBe(2);
    expect(await intentStatus()).toBe("dispatched");
    expect(
      await sourceRedis.zScore(sourcePostDeletionDueKey, intentId),
    ).toBeUndefined();

    // Both duplicates are finished, and neither touches anything again.
    act("approve", "late_approve");
    for (let run = 2; run < 6; run += 1) {
      await tick(start + run * minute);
      await runSourceJob();
    }
    expect(calls).toEqual(["delete"]);
    expect(published()).toBe(2);
    expect(await processed("delete_1")).toBe("t3_a");
    expect(await processed("delete_2")).toBe("t3_a");
    expect(await redis.zScore(crosspostDeletionDueKey, "t3_a")).toBeUndefined();
    expect(
      JSON.parse((await redis.hGet(crosspostDeletionMarkersKey, "t3_a"))!),
    ).toMatchObject({ firstRevisionId: "delete_1", recordedAtMs: start });
  });

  it("keeps newer hub decisions on other posts during a repeated deletion (#391)", async () => {
    // The duplicate names only its own source, so a hub post removed by a
    // moderator after the first copy stays exactly as the moderator left it.
    await redis.hSet("crosspostList", { t3_b: mirrorId });
    mirror.removed = true;
    act("delete", "delete_1");
    await tick();
    act("delete", "delete_2");
    await tick(start + minute);
    await tick(start + 2 * minute);
    expect(calls).toEqual([]);
    expect(isDown()).toBe(true);
    expect(await redis.hGet("crosspostList", "t3_b")).toBe(mirrorId);
  });
});
