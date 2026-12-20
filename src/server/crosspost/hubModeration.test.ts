import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  reddit: {
    getWikiPageRevisions: vi.fn(),
    getPostById: vi.fn(),
    getSubredditInfoById: vi.fn(),
    getNewPosts: vi.fn(),
    getAppUser: vi.fn(),
    crosspost: vi.fn(),
  },
  redis: undefined as RedisClient | undefined,
}));
vi.mock("@devvit/web/server", () => ({
  reddit: hoisted.reddit,
  get redis() {
    return hoisted.redis;
  },
  context: { subredditName: "SubGoal" },
}));

import {
  crosspostBookkeepingCleanupLastRunKey,
  getCrosspostCreateInFlightKey,
} from "./bookkeeping";
import { processCrosspostDispatchQueue } from "./dispatch";
import { getWikiReadStateKey } from "./wikiPageReader";
import {
  crosspostDeletionDueKey,
  crosspostDeletionMarkersKey,
  crosspostWikiPages,
  getPendingCrosspost,
  storeProcessedRevision,
  upsertPendingCrosspost,
} from "../data/crosspostData";
import type { ServerAppSettings } from "../settings";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";

const second = 1_000;
const minute = 60 * second;
const day = 24 * 60 * minute;
const start = Date.parse("2026-12-15T12:00:00Z");
const unavailable = new Error("14 UNAVAILABLE: upstream connect error");
const pages = {
  post: crosspostWikiPages.newPost,
  ...crosspostWikiPages.action,
};
type Page = keyof typeof pages;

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

type Revision = { id: string; reason: string; date?: Date };
type Read = { page: Page; after?: string };
type Line = { level: string; event?: string; [key: string]: unknown };

describe("hub moderation and Wiki paging (11B)", () => {
  let redis: RedisClient;
  // Newest first, as Reddit lists them.
  let wiki: Record<Page, Revision[]>;
  let reads: Read[];
  let beforeRead: (read: Read) => void;
  let lines: Line[];
  let mirrorFailure: Error | undefined;
  let mirrorState: Record<string, "live" | "removed">;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    redis = new FakeRedisImpl() as unknown as RedisClient;
    hoisted.redis = redis;
    wiki = { post: [], remove: [], approve: [], delete: [] };
    reads = [];
    beforeRead = () => undefined;
    lines = [];
    mirrorFailure = undefined;
    mirrorState = {};
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        const json = /^\[[\w:-]+\] (\{.*\})$/.exec(String(line))?.[1];
        if (json) lines.push({ level, ...(JSON.parse(json) as object) });
      });
    }
    hoisted.reddit.getWikiPageRevisions.mockImplementation(
      (options: { page: string; limit: number; after?: string }) => ({
        get: async () => {
          const page = (Object.keys(pages) as Page[]).find(
            (name) => pages[name] === options.page,
          )!;
          const read = {
            page,
            ...(options.after ? { after: options.after } : {}),
          };
          reads.push(read);
          beforeRead(read);
          const from = options.after
            ? wiki[page].findIndex(({ id }) => id === options.after) + 1
            : 0;
          return wiki[page].slice(from, from + options.limit);
        },
      }),
    );
    const moderate = (id: string, state: "live" | "removed") => async () => {
      if (mirrorFailure) throw mirrorFailure;
      mirrorState[id] = state;
    };
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
      id,
      authorId: "t2_app",
      subredditId: "t5_source",
      subredditName: id.endsWith("mirror") ? "SubGoal" : "Source",
      createdAt: new Date(start - minute),
      nsfw: false,
      removed: mirrorState[id] === "removed",
      remove: moderate(id, "removed"),
      approve: moderate(id, "live"),
    }));
    hoisted.reddit.getSubredditInfoById.mockResolvedValue({ isNsfw: false });
    hoisted.reddit.getAppUser.mockResolvedValue({ id: "t2_app" });
    hoisted.reddit.getNewPosts.mockReturnValue({ get: async () => [] });
    hoisted.reddit.crosspost.mockImplementation(
      async ({ postId }: { postId: string }) => ({ id: `${postId}mirror` }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const tick = (overrides: Partial<ServerAppSettings> = {}) =>
    processCrosspostDispatchQueue(
      { ...settings, ...overrides },
      "scheduler_posts_updater",
    );
  const at = (ms: number) => vi.setSystemTime(ms);
  const line = (event: string) => lines.filter((l) => l.event === event);
  const reasons = (reason: string) => lines.filter((l) => l.reason === reason);
  const processed = (id: string) => redis.hGet("processedRevisions", id);
  const mapMirror = (name: string) =>
    redis.hSet("crosspostList", { [`t3_${name}`]: `t3_${name}mirror` });
  const addAction = (
    action: "remove" | "approve",
    name: string,
    id = `${action}_${name}`,
    dateMs: number | undefined = Date.now(),
  ) =>
    wiki[action].unshift({
      id,
      reason: `Dispatch ${action} for t3_${name}`,
      ...(dateMs === undefined ? {} : { date: new Date(dateMs) }),
    });
  const announce = (name: string) =>
    wiki.post.unshift({
      id: `rev_${name}`,
      reason: `Post t3_${name} with goal 10`,
      date: new Date(),
    });
  /** Unrelated edits, one per second, ending now. They produce no events. */
  const fill = (page: Page, count: number, prefix: string) => {
    for (let i = 0; i < count; i += 1)
      wiki[page].unshift({
        id: `${prefix}_${i}`,
        reason: `Post t3_${prefix}${i} with goal 10`,
        date: new Date(Date.now() - (count - i) * second),
      });
  };
  const readsOf = (page: Page) => reads.filter((read) => read.page === page);
  const failWrite = (
    method: "hSet" | "set" | "zAdd",
    matches: (key: string, value: unknown) => boolean,
  ) => {
    const original = FakeRedisImpl.prototype[method] as (
      ...args: unknown[]
    ) => Promise<never>;
    return vi
      .spyOn(FakeRedisImpl.prototype, method)
      .mockImplementation(async function (
        this: FakeRedisImpl,
        ...args: unknown[]
      ) {
        if (matches(args[0] as string, args[1])) throw unavailable;
        return await original.apply(this, args);
      });
  };

  describe("Wiki paging (R-W7-04, R-W7-05)", () => {
    // An action page that earlier runs have read up to `seen`.
    const readOnce = async () => {
      addAction("remove", "old", "seen");
      fill("remove", 99, "before");
      await tick();
      reads = [];
      lines = [];
    };

    it("reads one page and reports no gap while pages overlap", async () => {
      await readOnce();
      at(start + 10 * minute);
      fill("remove", 60, "later");
      await tick();
      expect(readsOf("remove")).toEqual([{ page: "remove" }]);
      expect(line("crosspost_revision_gap")).toEqual([]);
    });

    it("reads older pages until it reaches the last revision read", async () => {
      await mapMirror("a");
      await readOnce();
      at(start + 10 * minute);
      addAction("remove", "a", "buried", start + minute);
      fill("remove", 120, "burst");
      expect(await tick()).toMatchObject({
        status: "success",
        actionsMirrored: 1,
      });
      expect(readsOf("remove")).toEqual([
        { page: "remove" },
        { page: "remove", after: "burst_20" },
      ]);
      expect(mirrorState.t3_amirror).toBe("removed");
      expect(line("crosspost_revision_gap")).toEqual([]);
      expect(line("crosspost_revision_gap_closed")).toHaveLength(1);

      // The next run is back to one page.
      reads = [];
      await tick();
      expect(readsOf("remove")).toEqual([{ page: "remove" }]);
    });

    it("keeps and reports a range it can't finish, then reads it later", async () => {
      await mapMirror("a");
      await readOnce();
      at(start + 10 * minute);
      addAction("remove", "a", "buried", start + minute);
      fill("remove", 320, "burst");
      await tick();
      expect(readsOf("remove")).toHaveLength(3);
      expect(line("crosspost_revision_gap")).toEqual([
        expect.objectContaining({
          level: "warn",
          page: pages.remove,
          revisionId: "burst_20",
          revisionsFetched: 300,
          attemptCount: 1,
          firstSeenMs: start + 10 * minute,
        }),
      ]);
      expect(await processed("buried")).toBeUndefined();

      at(start + 11 * minute);
      await tick();
      expect(mirrorState.t3_amirror).toBe("removed");
      expect(line("crosspost_revision_gap_closed")).toEqual([
        expect.objectContaining({
          attemptCount: 2,
          firstSeenMs: start + 10 * minute,
        }),
      ]);
    });

    it("covers an old and a new gap with one range", async () => {
      await mapMirror("a");
      await readOnce();
      at(start + 10 * minute);
      addAction("remove", "a", "buried", start + minute);
      fill("remove", 320, "burst");
      await tick();
      at(start + 20 * minute);
      fill("remove", 150, "second");
      for (let i = 0; i < 3 && !mirrorState.t3_amirror; i += 1) {
        at(start + (21 + i) * minute);
        await tick();
      }
      expect(mirrorState.t3_amirror).toBe("removed");
      expect(line("crosspost_revision_gap_closed")).toHaveLength(1);
    });

    it("still reads the range after an older page failed to load", async () => {
      await mapMirror("a");
      await mapMirror("b");
      await readOnce();
      at(start + 10 * minute);
      addAction("remove", "a", "buried", start + minute);
      fill("remove", 120, "burst");
      addAction("remove", "b", "newest");
      beforeRead = ({ after }) => {
        if (after) throw unavailable;
      };
      // The newest page still counts, and the run says it wasn't complete.
      expect((await tick()).status).toBe("partial");
      expect(mirrorState).toEqual({ t3_bmirror: "removed" });
      expect(line("crosspost_revision_gap")).toHaveLength(1);

      beforeRead = () => undefined;
      at(start + 11 * minute);
      expect((await tick()).status).toBe("success");
      expect(mirrorState.t3_amirror).toBe("removed");
    });

    it("leaves older pages for the next run when time runs out", async () => {
      await mapMirror("a");
      await readOnce();
      at(start + 10 * minute);
      addAction("remove", "a", "buried", start + minute);
      fill("remove", 120, "burst");
      // The newest pages alone take 12 seconds of the 20-second budget.
      beforeRead = ({ page }) => {
        if (page === "remove") at(Date.now() + 12 * second);
      };
      await tick();
      expect(readsOf("remove")).toHaveLength(1);
      expect(line("crosspost_revision_gap")).toHaveLength(1);
      beforeRead = () => undefined;
      at(start + 11 * minute);
      await tick();
      expect(mirrorState.t3_amirror).toBe("removed");
    });

    it("starts no Wiki read without time for it, and catches up later", async () => {
      await mapMirror("a");
      addAction("remove", "a");
      beforeRead = ({ page }) => {
        if (page === "post") at(start + 11 * second);
      };
      expect((await tick()).status).toBe("partial");
      expect(reads).toEqual([{ page: "post" }]);
      expect(
        line("wiki_fetch_deferred").map((l) => [l.level, l.page, l.reason]),
      ).toEqual(
        (["remove", "approve", "delete"] as const).map((page) => [
          "info",
          pages[page],
          "deadline",
        ]),
      );
      expect(await processed("remove_a")).toBeUndefined();

      beforeRead = () => undefined;
      at(start + minute);
      expect((await tick()).status).toBe("success");
      expect(mirrorState.t3_amirror).toBe("removed");
    });

    it("reads every page while there is just enough time", async () => {
      beforeRead = ({ page }) => {
        if (page === "post") at(start + 10 * second);
      };
      expect((await tick()).status).toBe("success");
      expect(reads).toHaveLength(4);
    });

    it.each([
      ["no time", 11, 4],
      ["time", 10, 12],
    ])(
      "starts another pass only with time to read the Wiki (%s)",
      async (_label, seconds, expectedReads) => {
        hoisted.reddit.crosspost.mockRejectedValue(unavailable);
        announce("a");
        beforeRead = ({ page }) => {
          if (page === "delete") at(start + seconds * second);
        };
        // The failed create stays pending, which asks for another pass.
        expect((await tick()).status).toBe("partial");
        expect(reads).toHaveLength(expectedReads);
        expect(line("wiki_fetch_deferred")).toEqual([]);
      },
    );

    it("reports a gap once more and stops when it is too old to matter", async () => {
      await readOnce();
      at(start + 10 * minute);
      fill("remove", 120, "burst");
      beforeRead = ({ after }) => {
        if (after) throw unavailable;
      };
      await tick();
      // Undated revisions: age alone can't close the gap.
      at(start + 31 * day);
      for (const revision of wiki.remove) delete revision.date;
      await tick();
      await tick();
      expect(line("crosspost_revision_gap_abandoned")).toEqual([
        expect.objectContaining({ level: "error", attemptCount: 2 }),
      ]);
    });

    it("stops and reports when Reddit returns the same page again", async () => {
      await readOnce();
      at(start + 10 * minute);
      fill("remove", 120, "burst");
      const original = hoisted.reddit.getWikiPageRevisions;
      const list = original.getMockImplementation()!;
      original.mockImplementation((options: object) =>
        list({ ...options, after: undefined }),
      );
      await tick();
      expect(readsOf("remove")).toHaveLength(2);
      expect(line("crosspost_revision_gap")).toHaveLength(1);
    });

    it("takes one page on the very first read and says what it left out", async () => {
      fill("remove", 250, "history");
      await tick();
      expect(readsOf("remove")).toHaveLength(1);
      expect(line("crosspost_revision_gap")).toEqual([
        expect.objectContaining({
          reason: "first_read",
          revisionId: "history_150",
        }),
      ]);
      lines = [];
      await tick();
      expect(line("crosspost_revision_gap")).toEqual([]);
    });

    it("trusts one processed mark on the first run after the update", async () => {
      fill("remove", 250, "history");
      await storeProcessedRevision(redis, "history_170", "t3_x");
      await tick();
      expect(readsOf("remove")).toHaveLength(1);
      expect(line("crosspost_revision_gap")).toEqual([]);
    });

    it("doesn't look for new posts older than the freshness window", async () => {
      announce("old");
      await tick();
      reads = [];
      lines = [];
      at(start + 10 * 60 * minute);
      fill("post", 100, "quiet");
      // The oldest edit on the page is too old to crosspost, so is the rest.
      wiki.post[99]!.date = new Date(Date.now() - 181 * minute);
      await tick();
      expect(readsOf("post").filter(({ after }) => after)).toEqual([]);
      expect(line("crosspost_revision_gap")).toEqual([]);
    });

    it("recognizes the last revision read by its ID when dates are missing", async () => {
      await readOnce();
      fill("remove", 60, "later");
      for (const revision of wiki.remove) delete revision.date;
      await tick();
      expect(readsOf("remove")).toHaveLength(1);
      expect(line("crosspost_revision_gap")).toEqual([]);
    });

    it("recognizes earlier history by date when the last revision read is gone", async () => {
      await readOnce();
      at(start + 10 * minute);
      wiki.remove.shift();
      fill("remove", 60, "later");
      await tick();
      expect(readsOf("remove")).toHaveLength(1);
      expect(line("crosspost_revision_gap")).toEqual([]);
    });

    it.each(["{not json", "{}", '{"through":{"id":1,"ms":2}}'])(
      "starts over from a damaged read position (%s)",
      async (stored) => {
        await mapMirror("a");
        addAction("remove", "a");
        await redis.set(getWikiReadStateKey("SubGoal", pages.remove), stored);
        expect((await tick()).actionsMirrored).toBe(1);
        expect(line("persisted_json_invalid")).toHaveLength(1);
        lines = [];
        await tick();
        expect(line("persisted_json_invalid")).toEqual([]);
      },
    );

    it("reads the range again when its position couldn't be saved", async () => {
      await mapMirror("a");
      await readOnce();
      at(start + 10 * minute);
      addAction("remove", "a");
      const key = getWikiReadStateKey("SubGoal", pages.remove);
      const before = await redis.get(key);
      const fault = failWrite("set", (name) => name === key);
      expect((await tick()).actionsMirrored).toBe(1);
      fault.mockRestore();
      expect(await redis.get(key)).toBe(before);
      expect(
        line("crosspost_phase_failed").filter(
          (l) => l.phase === "wiki_read_state_save",
        ),
      ).toHaveLength(1);
      expect((await tick()).actionsMirrored).toBe(0);
      expect(await redis.get(key)).not.toBe(before);
    });

    it("keeps the position when a new post couldn't be queued", async () => {
      announce("a");
      const key = getWikiReadStateKey("SubGoal", pages.post);
      const fault = failWrite("hSet", (name) =>
        name.startsWith("crosspostPendingByRevision"),
      );
      expect(await tick()).toMatchObject({
        status: "partial",
        crosspostsFailed: 1,
      });
      expect(await redis.get(key)).toBeUndefined();
      expect(reasons("queue_enqueue_failed")).toEqual([
        expect.objectContaining({ level: "error", revisionId: "rev_a" }),
      ]);
      fault.mockRestore();
      at(start + minute);
      expect((await tick()).crosspostsCreated).toBe(1);
      expect(await redis.get(key)).toBeDefined();
    });
  });

  describe("actions waiting for a mapping (R-W7-06)", () => {
    // The hub post was created, but saving its mapping failed.
    const createWithoutMapping = async () => {
      announce("a");
      const fault = failWrite("hSet", (key) => key === "crosspostList");
      await tick();
      fault.mockRestore();
      expect(
        (await getPendingCrosspost(redis, "SubGoal", "rev_a"))!
          .createdCrosspostId,
      ).toBe("t3_amirror");
    };

    it("removes the hub post once its mapping is repaired", async () => {
      await createWithoutMapping();
      addAction("remove", "a");
      at(start + 30 * second);
      await tick();
      expect(await processed("remove_a")).toBeUndefined();
      expect(reasons("action_remove_waiting_for_mapping")).toEqual([
        expect.objectContaining({ level: "info", crosspostId: "t3_amirror" }),
      ]);

      at(start + minute);
      expect((await tick()).actionsMirrored).toBe(1);
      expect(mirrorState.t3_amirror).toBe("removed");
      expect(await processed("remove_a")).toBe("t3_a");
    });

    it("starts the failure count fresh after a wait", async () => {
      await createWithoutMapping();
      addAction("remove", "a");
      at(start + 30 * second);
      await tick();
      mirrorFailure = unavailable;
      at(start + minute);
      await tick();
      expect(reasons("action_remove_mirror_failed")).toEqual([
        expect.objectContaining({
          attemptCount: 1,
          firstSeenMs: start + minute,
        }),
      ]);
    });

    it("finishes the action after it left the Wiki page", async () => {
      await createWithoutMapping();
      addAction("remove", "a");
      at(start + 30 * second);
      await tick();
      wiki.remove = [];
      at(start + minute);
      expect((await tick()).actionsMirrored).toBe(1);
      expect(mirrorState.t3_amirror).toBe("removed");
    });

    it("waits for a create that was killed before it saved anything", async () => {
      // The pointer is the only trace: the entry has no hub post ID.
      const fault = failWrite("hSet", (key, value) =>
        key === "crosspostList"
          ? true
          : JSON.stringify(value).includes("t3_amirror"),
      );
      announce("a");
      await tick();
      fault.mockRestore();
      addAction("remove", "a");
      await tick();
      expect(await processed("remove_a")).toBeUndefined();
    });

    it("gives up with a warning once the pending post ends unmapped", async () => {
      hoisted.reddit.crosspost.mockRejectedValue(unavailable);
      announce("a");
      await tick();
      addAction("remove", "a");
      at(start + 30 * second);
      await tick();
      expect(await processed("remove_a")).toBeUndefined();
      hoisted.reddit.crosspost.mockRejectedValue(new Error("FORBIDDEN"));
      at(start + 5 * minute);
      await tick();
      at(start + 10 * minute);
      await tick();
      expect(reasons("action_remove_missing_mapping")).toEqual([
        expect.objectContaining({ level: "warn", sourcePostId: "t3_a" }),
      ]);
      expect(await processed("remove_a")).toBe("t3_a");
    });

    it("warns at once when nothing pending can own a hub post", async () => {
      addAction("remove", "a");
      await tick();
      expect(reasons("action_remove_missing_mapping")).toEqual([
        expect.objectContaining({ level: "warn" }),
      ]);
      expect(await processed("remove_a")).toBe("t3_a");
      expect(await redis.zCard("crosspostRetainedActionDueV1")).toBe(0);
    });

    describe("with hub posts pending from before the update", () => {
      const pendingBefore = (name: string, nextAttemptMs: number) =>
        upsertPendingCrosspost(redis, "SubGoal", {
          revisionId: `rev_${name}`,
          postId: `t3_${name}`,
          goal: 10,
          firstSeenMs: start - minute,
          nextAttemptMs,
          attemptCount: 1,
          lastError: null,
          status: "crosspost_reconciliation_pending",
          createdCrosspostId: `t3_${name}mirror`,
        });
      const failHScan = (times: number) => {
        const original = FakeRedisImpl.prototype.hScan;
        let left = times;
        return vi
          .spyOn(FakeRedisImpl.prototype, "hScan")
          .mockImplementation(async function (
            this: FakeRedisImpl,
            ...args: Parameters<FakeRedisImpl["hScan"]>
          ) {
            if (args[0].startsWith("crosspostPendingByRevision") && left-- > 0)
              throw unavailable;
            return await original.apply(this, args);
          });
      };

      it.each([
        ["due now", start],
        ["not due yet", start + minute],
      ])("waits for one that is %s", async (_label, nextAttemptMs) => {
        await pendingBefore("a", nextAttemptMs);
        addAction("remove", "a");
        const fault = failWrite("hSet", (key) => key === "crosspostList");
        await tick();
        fault.mockRestore();
        expect(await processed("remove_a")).toBeUndefined();
        at(start + 10 * minute);
        await tick();
        expect(mirrorState.t3_amirror).toBe("removed");
      });

      it("doesn't end an action before every old entry was looked at", async () => {
        await pendingBefore("a", start + minute);
        addAction("remove", "a");
        addAction("remove", "gone");
        const fault = failHScan(99);
        await tick();
        expect(await processed("remove_a")).toBeUndefined();
        expect(await processed("remove_gone")).toBeUndefined();
        expect(reasons("action_remove_waiting_for_backfill")).toHaveLength(2);
        expect(
          line("crosspost_phase_failed").filter(
            (l) => l.phase === "pending_mirror_backfill",
          ),
        ).not.toHaveLength(0);
        fault.mockRestore();
        at(start + 10 * minute);
        await tick();
        expect(mirrorState).toEqual({ t3_amirror: "removed" });
        // Nothing pending ever owned this one, so it ends now.
        expect(await processed("remove_gone")).toBe("t3_gone");
        expect(reasons("action_remove_missing_mapping")).toHaveLength(1);
      });

      it("stops waiting once a mapping would be too old to keep", async () => {
        addAction("remove", "a", "undated", undefined);
        const fault = failHScan(999);
        await tick();
        at(start + 30 * 24 * 60 * minute - minute);
        await tick();
        expect(await processed("undated")).toBeUndefined();
        at(start + 30 * 24 * 60 * minute);
        await tick();
        fault.mockRestore();
        expect(await processed("undated")).toBe("t3_a");
        expect(reasons("action_remove_missing_mapping")).toHaveLength(1);
      });

      it("doesn't wait for an entry that left the queue", async () => {
        await pendingBefore("a", start + minute);
        await redis.zRem("crosspostPendingByTime:subgoal", ["rev_a"]);
        addAction("remove", "a");
        await tick();
        expect(reasons("action_remove_missing_mapping")).toHaveLength(1);
      });

      it("prefers the entry that owns a hub post when a source has two", async () => {
        await upsertPendingCrosspost(redis, "SubGoal", {
          revisionId: "rev_second",
          postId: "t3_a",
          goal: 20,
          firstSeenMs: start - minute,
          nextAttemptMs: start + 5 * minute,
          attemptCount: 1,
          lastError: null,
          status: "crosspost_retrying",
        });
        await pendingBefore("a", start + 5 * minute);
        addAction("remove", "a");
        await tick();
        expect(reasons("action_remove_waiting_for_mapping")[0]).toMatchObject({
          crosspostId: "t3_amirror",
        });
      });

      it("continues a long backfill where the last run stopped", async () => {
        await pendingBefore("a", start + 5 * minute);
        await pendingBefore("b", start + 5 * minute);
        const entries = Object.entries(
          await redis.hGetAll("crosspostPendingByRevision:subgoal"),
        ).map(([field, value]) => ({ field, value }));
        const cursors: number[] = [];
        const original = FakeRedisImpl.prototype.hScan;
        vi.spyOn(FakeRedisImpl.prototype, "hScan").mockImplementation(
          async function (
            this: FakeRedisImpl,
            ...args: Parameters<FakeRedisImpl["hScan"]>
          ) {
            if (!args[0].startsWith("crosspostPendingByRevision"))
              return await original.apply(this, args);
            cursors.push(args[1]);
            return args[1] === 0
              ? { cursor: 7, fieldValues: entries.slice(0, 1) }
              : { cursor: 0, fieldValues: entries.slice(1) };
          },
        );
        for (const name of ["a", "b"]) addAction("remove", name);
        for (let i = 0; i < 12; i += 1) {
          at(start + i * minute);
          await tick();
        }
        expect(cursors).toEqual([0, 7]);
        expect(mirrorState).toEqual({
          t3_amirror: "removed",
          t3_bmirror: "removed",
        });
      });
    });

    it.each(["", "t1_comment"])(
      "clears an unusable mapping (%j) and says so",
      async (mapping) => {
        // A recent cleanup leaves checking the mapping to the mirror pass.
        await redis.set(crosspostBookkeepingCleanupLastRunKey, String(start));
        await redis.hSet("crosspostList", { t3_a: mapping });
        addAction("remove", "a");
        await tick();
        expect(reasons("action_remove_invalid_target")).toEqual([
          expect.objectContaining({ level: "warn" }),
        ]);
        expect(await redis.hGet("crosspostList", "t3_a")).toBeUndefined();
        expect(await processed("remove_a")).toBe("t3_a");
      },
    );
  });

  describe("failing actions (R-W7-07)", () => {
    beforeEach(async () => {
      await mapMirror("a");
      mirrorFailure = unavailable;
    });
    const failures = () => reasons("action_remove_mirror_failed");

    it("counts repeats, backs off and then succeeds", async () => {
      addAction("remove", "a");
      expect((await tick()).actionsFailed).toBe(1);
      at(start + 10 * second);
      expect((await tick()).actionsFailed).toBe(1);
      expect(
        failures().map((l) => [l.level, l.attemptCount, l.firstSeenMs]),
      ).toEqual([
        ["error", 1, start],
        ["error", 2, start],
      ]);
      // Not due yet, so nothing is tried or logged.
      at(start + 20 * second);
      expect((await tick()).actionsFailed).toBe(0);
      expect(failures()).toHaveLength(2);

      mirrorFailure = undefined;
      at(start + 5 * minute);
      expect((await tick()).actionsMirrored).toBe(1);
      expect(mirrorState.t3_amirror).toBe("removed");
      expect(await redis.zCard("crosspostRetainedActionDueV1")).toBe(0);
    });

    it("stops with one exhausted error after the retry window", async () => {
      addAction("remove", "a");
      const short = { crosspostRetryWindowMinutes: 5 };
      for (let i = 0; i <= 12; i += 1) {
        at(start + i * minute);
        await tick(short);
      }
      expect(reasons("action_remove_mirror_exhausted")).toEqual([
        expect.objectContaining({ level: "error", firstSeenMs: start }),
      ]);
      expect(await processed("remove_a")).toBe("t3_a");
      expect(await redis.zCard("crosspostRetainedActionDueV1")).toBe(0);
    });

    it("keeps retrying an action that left the Wiki page", async () => {
      addAction("remove", "a");
      await tick();
      wiki.remove = [];
      mirrorFailure = undefined;
      at(start + minute);
      expect((await tick()).actionsMirrored).toBe(1);
      expect(mirrorState.t3_amirror).toBe("removed");
    });

    it("reads the action again when its retry couldn't be saved", async () => {
      addAction("remove", "a");
      const fault = failWrite("set", (key) =>
        key.startsWith("crosspostRetainedActionV1:"),
      );
      await tick();
      fault.mockRestore();
      expect(failures()).toHaveLength(1);
      expect(reasons("action_remove_retry_not_saved")).toHaveLength(1);
      const key = getWikiReadStateKey("SubGoal", pages.remove);
      expect(await redis.get(key)).toBeUndefined();
      mirrorFailure = undefined;
      at(start + minute);
      expect((await tick()).actionsMirrored).toBe(1);
      expect(await redis.get(key)).toBeDefined();
    });

    it.each(["{not json", "{}"])(
      "treats a damaged retry record (%s) as a first attempt",
      async (stored) => {
        addAction("remove", "a");
        await redis.set("crosspostRetainedActionV1:remove_a", stored);
        await tick();
        expect(failures()).toEqual([
          expect.objectContaining({ attemptCount: 1 }),
        ]);
        expect(line("persisted_json_invalid").length).toBeGreaterThan(0);
      },
    );

    it("drops a due entry whose record is gone and says so", async () => {
      await redis.zAdd("crosspostRetainedActionDueV1", {
        member: "lost",
        score: start - 1,
      });
      await tick();
      expect(line("crosspost_retained_action_missing")).toHaveLength(1);
      expect(await redis.zCard("crosspostRetainedActionDueV1")).toBe(0);
    });
  });

  describe("order of actions on one source", () => {
    beforeEach(() => mapMirror("a"));
    // The app removed the hub post earlier, so an approval may restore it
    // (#205). "live" can then only mean that the approval was applied.
    const removedByApp = async () => {
      mirrorState.t3_amirror = "removed";
      await redis.set("crosspostMirrorRemovalV1:t3_amirror", "confirmed:1");
    };

    it.each([
      ["remove", "approve", "live"],
      ["approve", "remove", "removed"],
    ] as const)("ends %s then %s as %s", async (first, then, state) => {
      if (state === "live") await removedByApp();
      addAction(first, "a", "first", start - 2 * minute);
      addAction(then, "a", "then", start - minute);
      await tick();
      expect(mirrorState.t3_amirror).toBe(state);
      expect(await processed("first")).toBe("t3_a");
      expect(await processed("then")).toBe("t3_a");
    });

    it.each([
      ["remove", "approve", "live"],
      ["approve", "remove", "removed"],
    ] as const)(
      "doesn't let an older %s undo a newer %s when its page loads late",
      async (older, newer, state) => {
        if (state === "live") await removedByApp();
        addAction(older, "a", "older", start - 2 * minute);
        addAction(newer, "a", "newer", start - minute);
        beforeRead = ({ page }) => {
          if (page === older) throw unavailable;
        };
        await tick();
        expect(mirrorState.t3_amirror).toBe(state);
        beforeRead = () => undefined;
        at(start + minute);
        await tick();
        expect(mirrorState.t3_amirror).toBe(state);
        expect(await processed("older")).toBe("t3_a");
        expect(reasons(`action_${older}_superseded`)).toEqual([
          expect.objectContaining({ level: "info" }),
        ]);
      },
    );

    it("keeps an approve over a remove of the same second that failed first", async () => {
      await removedByApp();
      addAction("remove", "a", "first", start - minute);
      addAction("approve", "a", "then", start - minute);
      const getPost = hoisted.reddit.getPostById.getMockImplementation()!;
      hoisted.reddit.getPostById.mockImplementation(async (id: string) => ({
        ...((await getPost(id)) as object),
        remove: async () => {
          if (mirrorFailure) throw mirrorFailure;
          mirrorState[id] = "removed";
        },
        approve: async () => {
          mirrorState[id] = "live";
        },
      }));
      mirrorFailure = unavailable;
      await tick();
      mirrorFailure = undefined;
      at(start + minute);
      await tick();
      at(start + 2 * minute);
      await tick();
      expect(mirrorState.t3_amirror).toBe("live");
      expect(await processed("first")).toBe("t3_a");
      expect(await processed("then")).toBe("t3_a");
    });

    it("applies undated actions instead of judging their order", async () => {
      addAction("approve", "a", "dated", start - minute);
      await tick();
      wiki.remove.unshift({
        id: "undated",
        reason: "Dispatch remove for t3_a",
      });
      await tick();
      expect(mirrorState.t3_amirror).toBe("removed");
      expect(reasons("action_remove_superseded")).toEqual([]);
    });
  });

  describe("interrupted and repeated runs", () => {
    it.each([
      ["a permission error", new Error("403 Forbidden")],
      ["a rate limit", new Error("429 Too Many Requests")],
    ])("loses nothing when the Wiki answers with %s", async (_label, error) => {
      await mapMirror("a");
      announce("b");
      addAction("remove", "a");
      beforeRead = () => {
        throw error;
      };
      expect((await tick()).status).toBe("failed");
      expect(await processed("remove_a")).toBeUndefined();
      beforeRead = () => undefined;
      at(start + minute);
      expect(await tick()).toMatchObject({
        status: "success",
        crosspostsCreated: 1,
        actionsMirrored: 1,
      });
    });

    it("queues a post once when its processed mark fails to save", async () => {
      announce("a");
      const fault = failWrite("hSet", (key) => key === "processedRevisions");
      await tick();
      fault.mockRestore();
      expect(
        await redis.get(getWikiReadStateKey("SubGoal", pages.post)),
      ).toBeUndefined();
      at(start + minute);
      await tick();
      expect(await redis.hGet("crosspostList", "t3_a")).toBe("t3_amirror");
      expect(await getPendingCrosspost(redis, "SubGoal", "rev_a")).toBe(
        undefined,
      );
      expect(
        await redis.get(getWikiReadStateKey("SubGoal", pages.post)),
      ).toBeDefined();
      expect(hoisted.reddit.crosspost).toHaveBeenCalledTimes(1);
    });

    it("repeats a harmless remove when its processed mark fails to save", async () => {
      await mapMirror("a");
      addAction("remove", "a");
      const fault = failWrite("hSet", (key) => key === "processedRevisions");
      expect((await tick()).actionsFailed).toBe(1);
      expect(mirrorState.t3_amirror).toBe("removed");
      fault.mockRestore();
      at(start + minute);
      expect((await tick()).actionsMirrored).toBe(1);
      expect(await processed("remove_a")).toBe("t3_a");
    });

    it("keeps the action when its mapping can't be read", async () => {
      await mapMirror("a");
      addAction("remove", "a");
      const original = FakeRedisImpl.prototype.hGet;
      const fault = vi
        .spyOn(FakeRedisImpl.prototype, "hGet")
        .mockImplementation(async function (this: FakeRedisImpl, key, field) {
          if (key === "crosspostList") throw unavailable;
          return await original.call(this, key, field);
        });
      expect((await tick()).actionsFailed).toBe(1);
      expect(await processed("remove_a")).toBeUndefined();
      fault.mockRestore();
      at(start + minute);
      await tick();
      expect(mirrorState.t3_amirror).toBe("removed");
    });

    it("mirrors an action once when two runs overlap", async () => {
      await mapMirror("a");
      addAction("remove", "a");
      const runs = await Promise.all([tick(), tick()]);
      expect(runs.map((run) => run.actionsMirrored).sort()).toEqual([0, 1]);
      at(start + minute);
      expect((await tick()).actionsMirrored).toBe(0);
    });

    it("shares one read position across spellings of the hub name", () => {
      expect(getWikiReadStateKey("SubGoal", "post")).toBe(
        "crosspostWikiReadStateV1:subgoal:post",
      );
      expect(getWikiReadStateKey("r/subgoal", "post")).toBe(
        getWikiReadStateKey("SubGoal", "post"),
      );
    });
  });

  it("gives every new string key an expiration", async () => {
    await mapMirror("b");
    mirrorFailure = unavailable;
    announce("a");
    addAction("remove", "b");
    await tick();
    const { strings } = redis as unknown as FakeRedisImpl;
    for (const prefix of [
      "crosspostWikiReadStateV1:",
      "crosspostRetainedActionV1:",
      "crosspostLatestActionV1:",
      "crosspostPendingMirrorV1:",
    ]) {
      const found = [...strings].filter(([key]) => key.startsWith(prefix));
      expect(found.length, prefix).toBeGreaterThan(0);
      for (const [, { expiresAt }] of found)
        expect(expiresAt).toBe(start + 31 * day);
    }
  });

  it("reschedules a due deletion marker while source creation is in flight and cleans up once mapped", async () => {
    const inFlightKey = getCrosspostCreateInFlightKey("t3_inflight");
    await redis.hSet(crosspostDeletionMarkersKey, {
      t3_inflight: JSON.stringify({
        sourcePostId: "t3_inflight",
        requestedAtMs: start,
      }),
    });
    await redis.zAdd(crosspostDeletionDueKey, {
      member: "t3_inflight",
      score: start,
    });
    await redis.set(inFlightKey, "1", {
      expiration: new Date(start + 5 * minute),
    });

    const first = await tick();
    expect(first.actionsMirrored).toBe(0);
    expect(await redis.zScore(crosspostDeletionDueKey, "t3_inflight")).toBe(
      start + minute,
    );
    expect(
      await redis.hGet(crosspostDeletionMarkersKey, "t3_inflight"),
    ).toBeDefined();

    // No early replay before the rescheduled due time.
    at(start + 30 * second);
    const early = await tick();
    expect(early.actionsMirrored).toBe(0);
    expect(await redis.zScore(crosspostDeletionDueKey, "t3_inflight")).toBe(
      start + minute,
    );

    // Once mapped and due, the mirror is deleted and marker + mapping are cleaned up.
    await mapMirror("inflight");
    await redis.del(inFlightKey);
    const deleteMirror = vi.fn(async () => undefined);
    const originalGetPostById =
      hoisted.reddit.getPostById.getMockImplementation();
    hoisted.reddit.getPostById.mockImplementation(async (id: string) => {
      if (id === "t3_inflightmirror") {
        return {
          id,
          subredditName: "SubGoal",
          delete: deleteMirror,
        };
      }
      return originalGetPostById ? originalGetPostById(id) : undefined;
    });

    at(start + minute);
    const done = await tick();
    expect(done.actionsMirrored).toBe(1);
    expect(deleteMirror).toHaveBeenCalledOnce();
    expect(
      await redis.zScore(crosspostDeletionDueKey, "t3_inflight"),
    ).toBeUndefined();
    expect(
      await redis.hGet(crosspostDeletionMarkersKey, "t3_inflight"),
    ).toBeDefined();
    expect(await redis.hGet("crosspostList", "t3_inflight")).toBeUndefined();
  });

  it("skips crosspost ingestion and moderation mirroring outside the authority install", async () => {
    const summary = await processCrosspostDispatchQueue(
      { ...settings, crosspostAuthoritySubreddit: "OtherHub" },
      "scheduler_posts_updater",
    );
    expect(summary.status).toBe("success");
    expect(reads).toEqual([]);
    expect(line("crosspost_retry_started")).toHaveLength(1);
    expect(line("crosspost_retry_skipped")).toEqual([
      expect.objectContaining({
        level: "info",
        reason: "non_authority",
      }),
    ]);
  });

  it("logs start and completion summary on the authority install for ingestion and moderation mirroring", async () => {
    await mapMirror("a");
    addAction("remove", "a");
    const summary = await tick();
    expect(summary.status).toBe("success");
    expect(summary.actionsMirrored).toBe(1);
    expect(line("crosspost_retry_started")).toHaveLength(1);
    expect(line("crosspost_retry_succeeded")).toEqual([
      expect.objectContaining({
        level: "info",
        status: "success",
        actionsMirrored: 1,
      }),
    ]);
  });
});
