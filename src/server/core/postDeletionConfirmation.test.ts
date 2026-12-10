import { describe, expect, it, vi } from "vitest";
import {
  confirmPostDeleted,
  isPostAbsenceCandidate,
} from "./postDeletionConfirmation";

const postId = "t3_goal" as const;

describe("post deletion confirmation (D13, #346)", () => {
  it.each([
    ["S6", Object.assign(new Error("gone"), { status: 404 })],
    [
      "S10",
      Object.assign(new Error(`5 NOT_FOUND: post ${postId} has been deleted`), {
        code: 5,
      }),
    ],
    [
      "S1",
      new Error(
        `13 INTERNAL: failed to fetch existing post ${postId} from runtime db: post not found`,
      ),
    ],
  ])("treats %s as a candidate", (_shape, error) => {
    expect(isPostAbsenceCandidate(error, postId)).toBe(true);
  });

  it.each([
    ["S3", new Error("transaction not found")],
    ["S7", new Error("13 INTERNAL: upstream unavailable")],
    ["another post", new Error("5 NOT_FOUND: post t3_other has been deleted")],
  ])("does not treat %s as a candidate", (_shape, error) => {
    expect(isPostAbsenceCandidate(error, postId)).toBe(false);
  });

  it.each(["deleted", "author"] as const)(
    "confirms only when the fresh read shows removedByCategory %s",
    async (category) => {
      await expect(
        confirmPostDeleted(
          {
            getPostById: vi.fn(async () => ({ removedByCategory: category })),
          } as never,
          postId,
        ),
      ).resolves.toEqual({ confirmed: true, category });
    },
  );

  it.each([
    ["a visible post", async () => ({ id: postId }), "recheck_post_visible"],
    [
      "a filtered post",
      async () => ({ removedByCategory: "automod_filtered" }),
      "recheck_removed_reversible",
    ],
    [
      "another S10",
      async () => {
        throw Object.assign(
          new Error(`5 NOT_FOUND: post ${postId} has been deleted`),
          { code: 5 },
        );
      },
      "recheck_unavailable",
    ],
    [
      "a transient failure",
      async () => {
        throw new Error("13 INTERNAL: upstream unavailable");
      },
      "recheck_retryable",
    ],
  ])("does not confirm %s", async (_label, read, reason) => {
    await expect(
      confirmPostDeleted({ getPostById: vi.fn(read) } as never, postId),
    ).resolves.toEqual({ confirmed: false, reason });
  });
});
