import type { RedisClient } from "../types";
import { retirementTombstoneKey } from "../data/postRetirementState";

export {
  retiredSubscriberGoalKeyPrefix,
  retiredSubscriberGoalTtlSeconds,
} from "../data/postRetirementState";
export {
  retireSubscriberGoalPost,
  resumeIncompleteRetirement,
} from "../jobs/postRetirement";

export type PostLookupOutcome =
  | { status: "found" }
  | { status: "missing"; reason: string }
  // S1/S10 (audit/error-shapes.md): Reddit names this post but the answer may
  // be a filtered or removed post. Per D13 it is never proof of deletion.
  | { status: "unavailable"; reason: string }
  | { status: "retryable"; reason: string };

export function classifyPostLookupError(
  error: unknown,
  postId?: string,
): PostLookupOutcome {
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const status = Number(record?.status ?? record?.statusCode);
  const code =
    typeof record?.code === "string" ? record.code.toUpperCase() : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof record?.message === "string"
        ? record.message
        : String(error);
  if (
    status === 404 ||
    status === 410 ||
    code === "NOT_FOUND" ||
    code === "GONE"
  ) {
    return { status: "missing", reason: message };
  }
  const escapedPostId = postId?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (
    escapedPostId &&
    new RegExp(
      `(?:no post\\s+${escapedPostId}|${escapedPostId}\\s+(?:does not exist|was deleted))`,
      "i",
    ).test(message)
  ) {
    return { status: "missing", reason: message };
  }
  if (
    escapedPostId &&
    isPostSpecificUnavailableError(record?.code, message, escapedPostId)
  ) {
    return { status: "unavailable", reason: message };
  }
  return { status: "retryable", reason: message };
}

// S10: `5 NOT_FOUND: post t3_… has been deleted` with numeric gRPC code 5.
// S1: `13 INTERNAL: failed to fetch existing post t3_… from runtime db: post not found`.
// Both must name this post, so an unrelated lookup can't pause or retire it.
function isPostSpecificUnavailableError(
  code: unknown,
  message: string,
  escapedPostId: string,
): boolean {
  if (!new RegExp(`\\b${escapedPostId}\\b`, "i").test(message)) return false;
  return (
    code === 5 ||
    /^\s*5 NOT_FOUND\b/i.test(message) ||
    /\bhas been deleted\b/i.test(message) ||
    /\bpost not found\b/i.test(message)
  );
}

export async function isSubscriberGoalPostRetired(
  redis: RedisClient,
  postId: string,
): Promise<boolean> {
  return (await redis.get(retirementTombstoneKey(postId))) !== undefined;
}
