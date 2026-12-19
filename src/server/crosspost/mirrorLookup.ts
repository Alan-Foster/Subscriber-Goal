import { reddit } from "@devvit/web/server";
import { classifyPostLookupError } from "../core/postRetirement";
import type { LinkId, RedditClient } from "../types";
import { getPostAvailability } from "../utils/postStatus";

export async function lookupCrosspostMirror(
  mirrorId: LinkId,
  redditClient: Pick<RedditClient, "getPostById"> = reddit,
) {
  try {
    const post = await redditClient.getPostById(mirrorId);
    return { status: "found", post } as const;
  } catch (error) {
    const result = classifyPostLookupError(error, mirrorId);
    // Generic 404s can refer to other resources. Require the full mirror ID.
    if (
      result.status === "missing" &&
      new RegExp(`\\b${mirrorId}\\b`, "i").test(result.reason)
    ) {
      return result;
    }
    throw error;
  }
}

/** True only when Reddit confirms the mirror is gone; a failed lookup throws. */
export async function isCrosspostMirrorGone(
  mirrorId: LinkId,
  redditClient: Pick<RedditClient, "getPostById"> = reddit,
): Promise<boolean> {
  const mirror = await lookupCrosspostMirror(mirrorId, redditClient);
  return (
    mirror.status === "missing" ||
    getPostAvailability(mirror.post).status === "terminal"
  );
}
