import { subscriberGoalAppUsername } from "../core/appAccountHealth";
import {
  clearMirrorRemoval,
  getMirrorRemoval,
  markMirrorRemoval,
} from "../data/crosspostActions";
import type { RedditClient, RedisClient } from "../types";
import { getPostAvailability } from "../utils/postStatus";

export type MirrorPost = Awaited<ReturnType<RedditClient["getPostById"]>>;

const isLive = (post: MirrorPost): boolean =>
  getPostAvailability(post).status === "active";

/** Who took this hub post down, as far as Reddit says. */
function getRemovalOwner(post: MirrorPost): "app" | "other" | "unknown" {
  // The app never removes as spam.
  if (post.spam) return "other";
  const removedBy = post.removedBy?.trim().toLowerCase();
  if (removedBy)
    return removedBy === subscriberGoalAppUsername ? "app" : "other";
  const category = post.removedByCategory?.trim();
  return category && category !== "moderator" ? "other" : "unknown";
}

/**
 * F-14-2: call before removing a hub post. A post that is already down keeps
 * its mark only if the app took it down: a try that failed may never have
 * reached Reddit, and someone else may have removed the post since.
 */
export async function prepareMirrorRemoval(
  redis: RedisClient,
  post: MirrorPost,
): Promise<void> {
  if (isLive(post)) {
    await markMirrorRemoval(redis, post.id);
    return;
  }
  const removal = await getMirrorRemoval(redis, post.id);
  if (removal && !isOwnRemoval(post, removal.confirmed))
    await clearMirrorRemoval(redis, post.id);
}

/**
 * Why a source approval must not restore this hub post, if it must not. The
 * mark is dropped then, so it can't allow a later approval either.
 */
export async function getRestoreRefusal(
  redis: RedisClient,
  post: MirrorPost,
): Promise<
  | "skipped_not_removed"
  | "skipped_hub_removal"
  | "skipped_unconfirmed_removal"
  | undefined
> {
  const removal = await getMirrorRemoval(redis, post.id);
  const live = isLive(post);
  if (removal && !live && isOwnRemoval(post, removal.confirmed))
    return undefined;
  if (removal) await clearMirrorRemoval(redis, post.id);
  if (live) return "skipped_not_removed";
  return removal && getRemovalOwner(post) === "unknown"
    ? "skipped_unconfirmed_removal"
    : "skipped_hub_removal";
}

/** An unconfirmed removal needs Reddit to name the app. */
function isOwnRemoval(post: MirrorPost, confirmed: boolean): boolean {
  const owner = getRemovalOwner(post);
  return owner === "app" || (confirmed && owner === "unknown");
}
