import type { LinkId, RedisClient, RedditClient } from "../types";
import {
  getSubGoalData,
  subscriberGoalsKey,
  postCompletedTimeSuffix,
  autoCreateNextGoalQueueKey,
  autoCreateNextGoalSuccessorsKey,
  postAutoCreateNextGoalSuffix,
  postKindSuffix,
} from "../data/subGoalData";
import { subscriberGoalPostKind } from "../../shared/postKind";
import { getPostAvailability } from "../utils/postStatus";
import { isKnownSubscriberCount } from "../utils/subscriberCount";
import { retirementTombstoneKey } from "../data/postRetirementState";
import {
  sourcePostDeletionIntentsKey,
  sourcePostDeletionIntentId,
} from "../data/sourcePostDeletion";
import { getSubredditBlacklistStatus } from "../utils/subredditBlacklist";
import { checkAppAccountHealth } from "./appAccountHealth";
import { readOnboardingGoalState } from "./onboardingGoalState";
import { onboardingSubscriberGoalLockKey } from "./onboardingState";
import { getCanonicalGoalPointer } from "../data/highlightManagement";
import { findValidSubscriberGoals } from "./goalDiscovery";
import { selectManagedGoalHighlight } from "./managedGoalHighlightSelection";

export const refreshAgeMs = 7 * 24 * 60 * 60 * 1000;
export type RefreshInput = {
  reddit: RedditClient;
  redis: RedisClient;
  enabled: () => Promise<boolean>;
  deadlineMs: number;
};
type SourcePost = Awaited<ReturnType<RedditClient["getPostById"]>>;

async function available(redis: RedisClient, id: LinkId, subredditId: string) {
  const [
    pointer,
    queue,
    successor,
    retired,
    deleteIntent,
    onboarding,
    busy,
    completion,
    kind,
  ] = await Promise.all([
    getCanonicalGoalPointer(redis),
    redis.zCard(autoCreateNextGoalQueueKey),
    redis.hGet(autoCreateNextGoalSuccessorsKey, id),
    redis.get(retirementTombstoneKey(id)),
    redis.hGet(
      sourcePostDeletionIntentsKey,
      sourcePostDeletionIntentId(subredditId, id),
    ),
    readOnboardingGoalState(redis),
    redis.get(onboardingSubscriberGoalLockKey),
    redis.hGet(subscriberGoalsKey, id + postCompletedTimeSuffix),
    redis.hGet(subscriberGoalsKey, id + postKindSuffix),
  ]);
  return (
    pointer?.canonicalPostId === id &&
    queue === 0 &&
    successor === undefined &&
    retired === undefined &&
    deleteIntent === undefined &&
    !onboarding.malformed &&
    (!onboarding.state || onboarding.state.status === "complete") &&
    busy === undefined &&
    completion === "0" &&
    (kind === undefined || kind === subscriberGoalPostKind)
  );
}

function eligible(post: SourcePost, count: number, goal: number) {
  const age = Date.now() - post.createdAt.getTime();
  return (
    age > refreshAgeMs &&
    post.locked === false &&
    post.removed === false &&
    post.spam === false &&
    getPostAvailability(post).status === "active" &&
    isKnownSubscriberCount(count) &&
    Number.isSafeInteger(count) &&
    goal - count > 25
  );
}

async function selected({ reddit, redis }: RefreshInput, id: LinkId) {
  const inventory = await findValidSubscriberGoals(
    reddit,
    redis,
    Date.now(),
    false,
  );
  if (
    inventory.failed ||
    inventory.unknownPostIds.length ||
    inventory.removedActiveGoals.length ||
    inventory.discoveryIncomplete
  )
    return false;
  const { selected } = await selectManagedGoalHighlight(
    redis,
    inventory.candidates,
    Date.now(),
  );
  return (
    selected?.postId === id &&
    selected.classification === "classic" &&
    !selected.completedTime &&
    !selected.postDataOnly &&
    selected.isHighlighted
  );
}

function canPreserveFlair(post: SourcePost, permissions: readonly string[]) {
  if (!post.flair?.templateId) return !post.flair?.text;
  return permissions.includes("all") || permissions.includes("flair");
}

export async function prepareRefresh(input: RefreshInput, id: LinkId) {
  const { reddit, redis } = input;
  const initial = await reddit.getPostById(id);
  const data = await getSubGoalData(redis, id);
  if (
    !eligible(
      initial,
      (await reddit.getCurrentSubreddit()).numberOfSubscribers,
      data.goal,
    ) ||
    data.completedTime !== 0
  )
    return;
  if (!(await selected(input, id))) return;

  if (
    data.postKind !== subscriberGoalPostKind ||
    data.automaticSuccessorSuppression ||
    !data.subredditDisplayName
  )
    return;
  const auto = await redis.hGet(
    subscriberGoalsKey,
    id + postAutoCreateNextGoalSuffix,
  );
  const app = await reddit.getAppUser();
  if (
    !app?.id ||
    initial.authorId !== app.id ||
    !(await available(redis, id, initial.subredditId))
  )
    return;
  if (
    (await getSubredditBlacklistStatus(redis, initial.subredditName)) !==
    "allowed"
  )
    return;
  const health = await checkAppAccountHealth({
    reddit,
    redis,
    subredditName: initial.subredditName,
    subredditId: initial.subredditId,
    language: data.language,
    scheduleUnknownRetry: false,
  });
  if (!health.healthy) return;
  const [post, sub] = await Promise.all([
    reddit.getPostById(id),
    reddit.getCurrentSubreddit(),
  ]);
  if (
    post.id !== id ||
    post.authorId !== app.id ||
    post.subredditId !== sub.id ||
    !post.title.trim() ||
    !eligible(post, sub.numberOfSubscribers, data.goal) ||
    !(await post.isHighlighted())
  )
    return;
  if (!canPreserveFlair(post, health.permissions)) return;
  const { recentSubscriber: _recent, ...settings } = data;
  return {
    post,
    snapshot: {
      settings,
      title: post.title,
      subredditId: sub.id,
      sourceId: id,
      auto,
      flairId: post.flair?.templateId,
    },
  };
}

export async function stillCurrent(
  input: RefreshInput,
  snapshot: RefreshSnapshot,
) {
  const { redis, reddit } = input;
  const { sourceId: id, subredditId, settings } = snapshot;
  if (!(await available(redis, id, subredditId)) || !(await input.enabled()))
    return false;
  const [sub, post, data] = await Promise.all([
    reddit.getCurrentSubreddit(),
    reddit.getPostById(id),
    getSubGoalData(redis, id),
  ]);
  const { recentSubscriber: _recent, ...current } = data;
  return (
    post.id === id &&
    post.authorId !== undefined &&
    post.authorId === (await reddit.getAppUser())?.id &&
    post.title === snapshot.title &&
    post.flair?.templateId === snapshot.flairId &&
    (snapshot.flairId || !post.flair?.text) &&
    post.subredditId === subredditId &&
    sub.id === subredditId &&
    eligible(post, sub.numberOfSubscribers, settings.goal) &&
    JSON.stringify(current) === JSON.stringify(settings) &&
    (await post.isHighlighted())
  );
}
export type RefreshSnapshot = NonNullable<
  Awaited<ReturnType<typeof prepareRefresh>>
>["snapshot"];
