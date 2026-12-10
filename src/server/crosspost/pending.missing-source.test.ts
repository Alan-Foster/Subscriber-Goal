import { describe, expect, it, vi } from "vitest";

vi.mock("@devvit/web/server", () => ({
  reddit: {},
  redis: {},
  context: {},
}));

import { isMissingSourcePostError } from "./pending";

describe("isMissingSourcePostError", () => {
  const sourcePostId = "t3_1saea32";

  it("detects an answer that names the source post as missing", () => {
    expect(
      isMissingSourcePostError(new Error("no post t3_1saea32"), sourcePostId),
    ).toBe(true);
    expect(
      isMissingSourcePostError(
        Object.assign(new Error("gone"), { status: 404 }),
        sourcePostId,
      ),
    ).toBe(true);
  });

  // #346 (R-S9-11, R-S9-20): generic text can come from Redis or another post.
  it.each([
    "post not found",
    "target does not exist",
    "post has been deleted",
    "post no longer exists",
    "no post t3_other",
  ])("does not treat %j as the source post missing", (message) => {
    expect(isMissingSourcePostError(new Error(message), sourcePostId)).toBe(
      false,
    );
  });

  // D13: S1/S10 mean unavailable, so the crosspost retries instead of ending.
  it.each([
    "5 NOT_FOUND: post t3_1saea32 has been deleted",
    "13 INTERNAL: failed to fetch existing post t3_1saea32 from runtime db: post not found",
  ])("keeps %j retryable", (message) => {
    expect(isMissingSourcePostError(new Error(message), sourcePostId)).toBe(
      false,
    );
  });

  it("does not classify transient/network failures as missing-source", () => {
    expect(
      isMissingSourcePostError(
        new Error("ECONNRESET upstream timeout"),
        sourcePostId,
      ),
    ).toBe(false);
    expect(
      isMissingSourcePostError(
        new Error("503 Service Unavailable"),
        sourcePostId,
      ),
    ).toBe(false);
  });
});
