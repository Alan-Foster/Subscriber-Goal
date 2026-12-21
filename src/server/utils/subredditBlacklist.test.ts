import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import {
  blacklistLastKnownKey as key,
  blacklistLastKnownTtlMs,
  blacklistRefreshMs,
  getSubredditBlacklistStatus,
  isSubredditBlacklisted,
  refreshSubredditBlacklist,
} from "./subredditBlacklist";

describe("subreddit blacklist", () => {
  let store: FakeRedisImpl;
  const wiki = vi.fn<RedditClient["getWikiPage"]>();
  const reddit = { getWikiPage: wiki } as unknown as RedditClient;
  const refresh = (budget = 20000) =>
    refreshSubredditBlacklist(
      reddit,
      store as unknown as RedisClient,
      Date.now() + budget,
    );
  const page = (content: string) =>
    ({ content }) as Awaited<ReturnType<typeof wiki>>;
  const blocked = page(
    '[{"name":" R/Rape "},{"name":"incest"},{"name":"rape"}]',
  );
  const stale = async () => {
    await store.set(key, '["rape"]', {
      expiration: new Date(
        Date.now() + blacklistLastKnownTtlMs - blacklistRefreshMs - 1,
      ),
    });
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    store = new FakeRedisImpl();
    store.detectConflicts = true;
    wiki.mockReset().mockResolvedValue(blocked);
  });

  it("matches names case-insensitively with whitespace and r/ normalization", async () => {
    await refresh();
    expect(await isSubredditBlacklisted(store, "rape")).toBe(true);
    expect(await isSubredditBlacklisted(store, "r/INCEST")).toBe(true);
    expect(await isSubredditBlacklisted(store, "AllowedSub")).toBe(false);
    expect(wiki).toHaveBeenCalledTimes(1);
    expect(wiki).toHaveBeenCalledWith("SubGoal", "blacklist");
  });

  it("saves each successful read as the last known list", async () => {
    const now = Date.now();
    await refresh();
    expect(await store.get(key)).toBe('["rape","incest"]');
    expect(store.strings.get(key)?.expiresAt).toBeGreaterThanOrEqual(
      now + blacklistLastKnownTtlMs,
    );
    expect(await refresh()).toEqual({ status: "idle" });
    expect(wiki).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, "now").mockReturnValue(now + blacklistRefreshMs + 5000);
    wiki.mockResolvedValueOnce(page("[]"));
    await refresh();
    expect(await getSubredditBlacklistStatus(store, "rape")).toBe("allowed");
    expect(await store.get(key)).toBe("[]");
    expect(wiki).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["malformed JSON", page("not-json")],
    ["invalid root schema", page('{"name":"rape"}')],
    ["invalid entry schema", page('[{"name":""}]')],
    ["missing content", undefined],
    ["empty response", page("  ")],
  ] as const)("uses the last known list when %s", async (_, value) => {
    wiki.mockResolvedValue(value!);
    await expect(refresh()).rejects.toThrow();
    expect(await isSubredditBlacklisted(store, "rape")).toBe(false);
    await stale();
    await expect(refresh()).rejects.toThrow();
    expect(await isSubredditBlacklisted(store, "rape")).toBe(true);
    expect(await isSubredditBlacklisted(store, "AllowedSub")).toBe(false);
    expect(await store.get(key)).toBe('["rape"]');
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("blacklist_check_degraded"),
    );
  });

  it("allows every subreddit when no list was ever read", async () => {
    wiki.mockRejectedValueOnce(new Error("unavailable"));
    await expect(refresh()).rejects.toThrow("unavailable");
    expect(await getSubredditBlacklistStatus(store, "rape")).toBe("allowed");
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("blacklist_unavailable_allowed"),
    );
    expect(await store.get(key)).toBeUndefined();
  });

  it.each(["not-json", "{}", "[42]"])(
    "distinguishes damaged data %s from a Redis outage and repairs it",
    async (raw) => {
      await store.set(key, raw, {
        expiration: new Date(Date.now() + blacklistLastKnownTtlMs),
      });
      expect(await isSubredditBlacklisted(store, "rape")).toBe(false);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('"reason":"last_known_invalid"'),
      );
      await refresh();
      expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain(
        "not-json",
      );
      vi.mocked(console.warn).mockClear();
      vi.spyOn(store, "get").mockRejectedValueOnce(new Error("redis offline"));
      expect(await isSubredditBlacklisted(store, "rape")).toBe(false);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("last_known_read_failed"),
      );
      expect(await isSubredditBlacklisted(store, "rape")).toBe(true);
    },
  );

  it("does not let an older response undo a concurrent block", async () => {
    let release!: (p: ReturnType<typeof page>) => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    wiki.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          release = resolve;
          started();
        }),
    );
    const first = refresh();
    await reading;
    await refresh();
    release(page("[]"));
    expect(await first).toEqual({
      status: "skipped",
      reason: "already_refreshed",
    });
    expect(await isSubredditBlacklisted(store, "rape")).toBe(true);
  });

  it("preserves a block through a failed save and retries the next tick", async () => {
    await stale();
    wiki.mockResolvedValue(page("[]"));
    vi.spyOn(store, "set").mockRejectedValueOnce(new Error("redis offline"));
    await expect(refresh()).rejects.toThrow("redis offline");
    expect(await isSubredditBlacklisted(store, "rape")).toBe(true);
    await refresh();
    expect(await isSubredditBlacklisted(store, "rape")).toBe(false);
  });

  it("bounds the Wiki wait and skips when the job has no budget", async () => {
    vi.useFakeTimers();
    try {
      await stale();
      expect(await refresh(10)).toEqual({
        status: "skipped",
        reason: "budget_exhausted",
      });
      expect(wiki).not.toHaveBeenCalled();
      wiki.mockReturnValueOnce(new Promise(() => {}));
      const result = expect(refresh()).rejects.toThrow(
        "Blacklist request timed out",
      );
      await vi.advanceTimersByTimeAsync(3000);
      await result;
      expect(await isSubredditBlacklisted(store, "rape")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
