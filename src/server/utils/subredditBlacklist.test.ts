import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheHelper } from "@devvit/web/server";
import {
  blacklistCacheTtlSeconds,
  blacklistLastKnownKey,
  getSubredditBlacklistStatus,
  isSubredditBlacklisted,
} from "./subredditBlacklist";

const passThroughCache: CacheHelper = async (loader) => await loader();

const createReddit = (content: unknown) => ({
  getWikiPage: vi.fn().mockResolvedValue(content),
});

describe("subreddit blacklist", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("matches names case-insensitively with whitespace and r/ normalization", async () => {
    const reddit = createReddit({
      content: JSON.stringify([{ name: " R/Rape " }, { name: "incest" }]),
    });

    await expect(
      isSubredditBlacklisted(reddit as never, "rape", {
        cacheHelper: passThroughCache,
      }),
    ).resolves.toBe(true);
    await expect(
      isSubredditBlacklisted(reddit as never, "r/INCEST", {
        cacheHelper: passThroughCache,
      }),
    ).resolves.toBe(true);
    await expect(
      isSubredditBlacklisted(reddit as never, "AllowedSub", {
        cacheHelper: passThroughCache,
      }),
    ).resolves.toBe(false);
  });

  it.each([
    ["malformed JSON", { content: "not-json" }],
    ["invalid root schema", { content: JSON.stringify({ name: "rape" }) }],
    ["invalid entry schema", { content: JSON.stringify([{ name: "" }]) }],
    ["missing content", undefined],
  ])("fails open for %s", async (_label, page) => {
    const reddit = createReddit(page);

    await expect(
      isSubredditBlacklisted(reddit as never, "rape", {
        cacheHelper: passThroughCache,
      }),
    ).resolves.toBe(false);
    expect(console.warn).toHaveBeenCalled();
  });

  it("fails open when the wiki request rejects", async () => {
    const reddit = {
      getWikiPage: vi.fn().mockRejectedValue(new Error("unavailable")),
    };

    await expect(
      isSubredditBlacklisted(reddit as never, "rape", {
        cacheHelper: passThroughCache,
      }),
    ).resolves.toBe(false);
  });

  it("fails open when the wiki request times out", async () => {
    const reddit = { getWikiPage: vi.fn(() => new Promise(() => undefined)) };

    await expect(
      isSubredditBlacklisted(reddit as never, "rape", {
        cacheHelper: passThroughCache,
        timeoutMs: 1,
      }),
    ).resolves.toBe(false);
  });

  it("requests a five-minute cache and reuses the cached list", async () => {
    const values = new Map<string, unknown>();
    const cacheHelper: CacheHelper = async (loader, options) => {
      if (!values.has(options.key)) {
        values.set(options.key, await loader());
      }
      return values.get(options.key) as never;
    };
    const reddit = createReddit({
      content: JSON.stringify([{ name: "rape" }]),
    });

    await isSubredditBlacklisted(reddit as never, "rape", { cacheHelper });
    await isSubredditBlacklisted(reddit as never, "rape", { cacheHelper });

    expect(reddit.getWikiPage).toHaveBeenCalledTimes(1);
    expect(reddit.getWikiPage).toHaveBeenCalledWith("SubGoal", "blacklist");
    expect(blacklistCacheTtlSeconds).toBe(300);
  });

  function memoryStore(initial?: string[]) {
    const values = new Map<string, string>();
    if (initial) values.set(blacklistLastKnownKey, JSON.stringify(initial));
    return {
      values,
      get: vi.fn(async (key: string) => values.get(key)),
      set: vi.fn(async (key: string, value: string) => {
        values.set(key, value);
        return "OK";
      }),
    };
  }

  it("saves each successful read as the last known list", async () => {
    const store = memoryStore();
    const reddit = createReddit({
      content: JSON.stringify([{ name: "R/Rape" }]),
    });

    await expect(
      getSubredditBlacklistStatus(reddit as never, "rape", {
        cacheHelper: passThroughCache,
        redisClient: store,
      }),
    ).resolves.toBe("blacklisted");
    expect(store.values.get(blacklistLastKnownKey)).toBe('["rape"]');
    expect(store.set).toHaveBeenCalledWith(blacklistLastKnownKey, '["rape"]', {
      expiration: expect.any(Date),
    });
  });

  it.each([
    [
      "the wiki request rejects",
      { getWikiPage: vi.fn().mockRejectedValue(new Error("unavailable")) },
    ],
    ["the page is malformed", createReddit({ content: "not-json" })],
  ])("uses the last known list when %s", async (_label, reddit) => {
    const store = memoryStore(["rape"]);
    const options = {
      cacheHelper: passThroughCache,
      redisClient: store as never,
    };

    await expect(
      getSubredditBlacklistStatus(reddit as never, "rape", options),
    ).resolves.toBe("blacklisted");
    await expect(
      getSubredditBlacklistStatus(reddit as never, "AllowedSub", options),
    ).resolves.toBe("allowed");
    // A failed read never overwrites the saved list.
    expect(store.set).not.toHaveBeenCalled();
  });

  it("allows every subreddit when no list was ever read", async () => {
    const store = memoryStore();
    const reddit = {
      getWikiPage: vi.fn().mockRejectedValue(new Error("unavailable")),
    };

    await expect(
      getSubredditBlacklistStatus(reddit as never, "rape", {
        cacheHelper: passThroughCache,
        redisClient: store,
      }),
    ).resolves.toBe("allowed");
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('"event":"blacklist_unavailable_allowed"'),
    );
  });

  it("uses the last known list when the cache service rejects", async () => {
    const store = memoryStore(["rape"]);
    const reddit = createReddit({ content: "[]" });
    const cacheHelper: CacheHelper = vi
      .fn()
      .mockRejectedValue(new Error("cache unavailable"));

    await expect(
      isSubredditBlacklisted(reddit as never, "rape", {
        cacheHelper,
        redisClient: store,
      }),
    ).resolves.toBe(true);
  });

  it("fails open when the cache service rejects", async () => {
    const reddit = createReddit({
      content: JSON.stringify([{ name: "rape" }]),
    });
    const cacheHelper: CacheHelper = vi
      .fn()
      .mockRejectedValue(new Error("cache unavailable"));

    await expect(
      isSubredditBlacklisted(reddit as never, "rape", { cacheHelper }),
    ).resolves.toBe(false);
    expect(reddit.getWikiPage).not.toHaveBeenCalled();
  });
});
