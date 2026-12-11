import { reddit } from "@devvit/web/server";
import { classifyPostLookupError } from "../core/postRetirement";
import type { LinkId } from "../types";

export async function lookupCrosspostMirror(mirrorId: LinkId) {
  try {
    const post = await reddit.getPostById(mirrorId);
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
