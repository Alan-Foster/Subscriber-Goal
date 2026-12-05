import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSubGoalLanguage } from "../../shared/subGoalPostI18n";

const hoisted = vi.hoisted(() => ({
  reddit: { getCurrentSubreddit: vi.fn() },
}));

vi.mock("@devvit/web/server", () => ({
  context: {},
  reddit: hoisted.reddit,
}));

import { resolveCurrentSubredditLanguage } from "./internalUi.common";

afterEach(() => vi.restoreAllMocks());

describe("resolveCurrentSubredditLanguage", () => {
  it("still falls back to the default language when Reddit fails, and logs the failure (R-S9-03)", async () => {
    hoisted.reddit.getCurrentSubreddit.mockRejectedValueOnce(
      new Error("reddit unavailable"),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(resolveCurrentSubredditLanguage()).resolves.toBe(
      defaultSubGoalLanguage,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /moderator_language_lookup_failed.*"record":"R-S9-03".*reddit unavailable/,
      ),
    );
  });

  it("uses the subreddit's language and logs nothing when Reddit answers", async () => {
    hoisted.reddit.getCurrentSubreddit.mockResolvedValueOnce({
      language: "de",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(resolveCurrentSubredditLanguage()).resolves.toBe("de");
    expect(warn).not.toHaveBeenCalled();
  });
});
