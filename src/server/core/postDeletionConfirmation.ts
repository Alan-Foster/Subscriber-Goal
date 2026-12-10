import type { LinkId, RedditClient } from "../types";
import {
  getPostAvailability,
  type TerminalRemovedByCategory,
} from "../utils/postStatus";
import { classifyPostLookupError } from "./postRetirement";

/**
 * D13: a post-specific lookup or edit failure (S1, S6, S10) is a deletion
 * candidate, never proof. Only a fresh read whose own data shows author
 * deletion may retire the goal; anything else pauses it.
 */
export type PostDeletionConfirmation =
  | { confirmed: true; category: TerminalRemovedByCategory }
  | { confirmed: false; reason: string };

export function isPostAbsenceCandidate(
  error: unknown,
  postId: string,
): boolean {
  const { status } = classifyPostLookupError(error, postId);
  return status === "missing" || status === "unavailable";
}

export async function confirmPostDeleted(
  reddit: Pick<RedditClient, "getPostById">,
  postId: LinkId,
): Promise<PostDeletionConfirmation> {
  let post: unknown;
  try {
    post = await reddit.getPostById(postId);
  } catch (error) {
    // diagnostic-allow-silent: the reason is returned and every caller logs it with the post ID.
    return {
      confirmed: false,
      reason: `recheck_${classifyPostLookupError(error, postId).status}`,
    };
  }
  const availability = getPostAvailability(post);
  if (availability.status === "terminal") {
    return { confirmed: true, category: availability.category };
  }
  return {
    confirmed: false,
    reason:
      availability.status === "temporarily_removed"
        ? "recheck_removed_reversible"
        : "recheck_post_visible",
  };
}
