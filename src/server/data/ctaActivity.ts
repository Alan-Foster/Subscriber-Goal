import { runWatchedTransaction } from "../utils/watchedTransaction";
import { createHash, randomUUID } from "node:crypto";
import type { AfterSubscribePreset } from "../../shared/afterSubscribeAction";
import type { CompactCtaActivityMetric } from "../../shared/types/api";
import {
  isLinkId,
  type LinkId,
  type RedditClient,
  type RedisClient,
} from "../types";
import { getUtcDayStartMs } from "./subscriberDailyStats";
import { withRedisLock } from "../utils/redisOwnedLock";
import { backgroundLockTtlMs, boundedLockTtlMs } from "../utils/lockTtl";
import { logDiagnostic } from "../../shared/diagnostics";

const utcDayMs = 24 * 60 * 60 * 1000;
const rollingWindowDays = 7;
export const anonymousCtaDailyLimit = 10;
const retainedSeconds = 9 * 24 * 60 * 60;
const recentPostCandidateLimit = 10;
const postBackfillLimit = 1_000;
const postBackfillCompleteKey = "community_post_activity_backfill_v1";
const postBackfillLockKey = "community_post_activity_backfill_lock_v1";
const postBackfillLockTtlMs = boundedLockTtlMs(
  "community_post_activity_backfill",
  backgroundLockTtlMs,
);

const postDayKey = (dayStartMs: number): string =>
  `community_post_activity:${dayStartMs}`;
const clickDayKey = (postId: string, dayStartMs: number): string =>
  `cta_click_activity:${postId}:${dayStartMs}`;

export const clickActivityPresets = new Set<AfterSubscribePreset>([
  "web-link",
  "discord",
  "wiki",
]);

export function isClickActivityPreset(
  preset: AfterSubscribePreset | null,
): boolean {
  return preset !== null && clickActivityPresets.has(preset);
}

export async function recordCommunityPostCreated(
  redis: RedisClient,
  postId: string,
  createdAt: unknown,
): Promise<void> {
  const createdAtMs = normalizeCreatedAtMs(createdAt);
  if (!postId.trim() || createdAtMs === null) {
    logDiagnostic("warn", "community_post_activity_not_recorded", {
      workflow: "post_create",
      phase: "activity_record",
      postId: postId || undefined,
      reason: !postId.trim() ? "post_id_empty" : "created_at_invalid",
      createdAtType: createdAt instanceof Date ? "Date" : typeof createdAt,
      record: "R-S9-09",
    });
    return;
  }
  const dayStartMs = getUtcDayStartMs(createdAtMs);
  const key = postDayKey(dayStartMs);
  await savePostActivity(redis, key, [{ member: postId, score: createdAtMs }]);
}

async function savePostActivity(
  redis: RedisClient,
  key: string,
  entries: { member: string; score: number }[],
) {
  await runWatchedTransaction({
    redis,
    // No read depends on the day. Watching it would make independent posts conflict.
    keys: [],
    attempts: 3,
    prepare: () => ({
      result: undefined,
      write: async (tx) => {
        await tx.zAdd(key, ...entries);
        await tx.expire(key, retainedSeconds);
      },
    }),
    exhaustedError: () =>
      new Error("Community activity transaction did not commit."),
  });
}

export async function getRecentCommunityPostIds(
  redis: RedisClient,
  nowMs = Date.now(),
): Promise<LinkId[]> {
  const today = getUtcDayStartMs(nowMs);
  const ids = new Set<LinkId>();
  // A bucket can remain live into the ninth previous UTC day.
  for (
    let daysAgo = 0;
    daysAgo <= (retainedSeconds * 1000) / utcDayMs;
    daysAgo++
  ) {
    const entries = await redis.zRange(
      postDayKey(today - daysAgo * utcDayMs),
      0,
      recentPostCandidateLimit - 1,
      { by: "rank", reverse: true },
    );
    for (const { member } of entries) {
      if (isLinkId(member)) ids.add(member);
      if (ids.size === recentPostCandidateLimit) return [...ids];
    }
  }
  return [...ids];
}

export async function ensureCommunityPostActivityBackfill(
  reddit: RedditClient,
  redis: RedisClient,
  subredditName: string,
  options: { nowMs?: number } = {},
): Promise<void> {
  if (await redis.get(postBackfillCompleteKey)) return;
  const lock = await withRedisLock(
    redis,
    postBackfillLockKey,
    postBackfillLockTtlMs,
    async () => {
      const posts = await reddit
        .getNewPosts({
          subredditName,
          limit: postBackfillLimit,
          pageSize: 100,
        })
        .all();
      // The listing can span UTC midnight. Classify it when it arrives.
      const nowMs = options.nowMs ?? Date.now();
      const oldestDayStartMs =
        getUtcDayStartMs(nowMs) - (rollingWindowDays - 1) * utcDayMs;
      // One transaction per UTC day instead of one per backfilled post.
      const buckets = new Map<string, { member: string; score: number }[]>();
      const nextDayStartMs = oldestDayStartMs + rollingWindowDays * utcDayMs;
      let invalidCreatedAt = 0;
      let invalidIds = 0;
      for (const post of posts) {
        const createdAtMs = normalizeCreatedAtMs(post.createdAt);
        if (createdAtMs === null || createdAtMs >= nextDayStartMs) {
          invalidCreatedAt++;
          continue;
        }
        if (createdAtMs < oldestDayStartMs) continue;
        if (typeof post.id !== "string" || !isLinkId(post.id)) {
          invalidIds++;
          continue;
        }
        const key = postDayKey(getUtcDayStartMs(createdAtMs));
        const entries = buckets.get(key) ?? [];
        entries.push({ member: post.id, score: createdAtMs });
        buckets.set(key, entries);
      }
      reportSkippedPosts("created_at_invalid", invalidCreatedAt, posts.length);
      reportSkippedPosts("post_id_invalid", invalidIds, posts.length);
      for (const [key, entries] of buckets)
        await savePostActivity(redis, key, entries);
      await redis.set(postBackfillCompleteKey, String(nowMs));
    },
    {
      releaseDiagnostic: {
        event: "cta_activity_cleanup_failed",
        context: { workflow: "cta_activity", phase: "lock_release" },
      },
    },
  );
  if (!lock.acquired) {
    // #348 (R-S7-02): another request is backfilling; this one skips.
    logDiagnostic("info", "community_post_activity_backfill_skipped", {
      workflow: "cta_activity",
      phase: "backfill",
      reason: "lock_busy",
    });
  }
}

function reportSkippedPosts(
  reason: "created_at_invalid" | "post_id_invalid",
  skipped: number,
  scanned: number,
) {
  if (skipped === 0) return;
  logDiagnostic("warn", "community_post_activity_backfill_skipped", {
    workflow: "cta_activity",
    phase: "backfill",
    reason,
    skipped,
    scanned,
  });
}

type CtaClickOutcome =
  | { status: "counted" }
  | {
      status: "not_counted";
      reason:
        | "no_identity"
        | "already_claimed"
        | "anonymous_limit"
        | "claim_unconfirmed";
    };

export async function recordCtaClick(
  redis: RedisClient,
  postId: string,
  viewerIdentity: string,
  options: { nowMs?: number } = {},
): Promise<CtaClickOutcome> {
  if (!viewerIdentity) return { status: "not_counted", reason: "no_identity" };
  const dayStartMs = getUtcDayStartMs(options.nowMs ?? Date.now());
  // Scope the digest to this post and day, and expire the claim atomically.
  // No raw viewer identifiers or durable cross-day visitor history are stored.
  const digest = createHash("sha256")
    .update(JSON.stringify([postId, dayStartMs, viewerIdentity]))
    .digest("hex");
  const token = `${digest}:${randomUUID()}`;
  const anonymous = viewerIdentity.startsWith("visitor:");
  let claimed = false;
  // Anonymous identities are client supplied. A fixed number of daily slots
  // bounds both their contribution and storage even if IDs rotate endlessly.
  for (let slot = 0; slot < (anonymous ? anonymousCtaDailyLimit : 1); slot++) {
    const claimKey = anonymous
      ? `cta_click_anonymous_slot_v1:${postId}:${dayStartMs}:${slot}`
      : `cta_click_claim_v1:${digest}`;
    await redis.set(claimKey, token, {
      nx: true,
      expiration: new Date(dayStartMs + 2 * utcDayMs),
    });
    const owner = await redis.get(claimKey);
    if (owner === token) {
      claimed = true;
      break;
    }
    // An unreadable owner could be this viewer's earlier claim. Do not
    // allocate another slot or increment when its ownership is unknown.
    if (!owner) return { status: "not_counted", reason: "claim_unconfirmed" };
    // The claim is retained even if the earlier increment failed.
    if (owner.startsWith(`${digest}:`))
      return { status: "not_counted", reason: "already_claimed" };
  }
  if (!claimed)
    return {
      status: "not_counted",
      reason: anonymous ? "anonymous_limit" : "claim_unconfirmed",
    };
  const key = clickDayKey(postId, dayStartMs);
  // Retain the claim if incrementing fails: a retry must never double-count an
  // increment whose response was lost. Public activity is best-effort.
  await redis.incrBy(key, 1);
  await redis.expire(key, retainedSeconds);
  return { status: "counted" };
}

export async function getCtaActivityMetric(
  redis: RedisClient,
  postId: string,
  preset: AfterSubscribePreset | null,
  options: { nowMs?: number } = {},
): Promise<CompactCtaActivityMetric> {
  const todayStartMs = getUtcDayStartMs(options.nowMs ?? Date.now());
  if (isClickActivityPreset(preset)) {
    const values = await redis.mGet(
      rollingDayStarts(todayStartMs).map((day) => clickDayKey(postId, day)),
    );
    return {
      kind: "clicks",
      count: values.reduce((sum, value) => sum + parseCount(value), 0),
      period: "week",
    };
  }

  const counts = await Promise.all(
    rollingDayStarts(todayStartMs).map((day) => redis.zCard(postDayKey(day))),
  );
  const week = counts.reduce((sum, count) => sum + count, 0);
  return week >= rollingWindowDays
    ? { kind: "posts", count: Math.max(1, counts[0] ?? 0), period: "today" }
    : { kind: "posts", count: Math.max(1, week), period: "week" };
}

const rollingDayStarts = (todayStartMs: number): number[] =>
  Array.from(
    { length: rollingWindowDays },
    (_, offset) => todayStartMs - offset * utcDayMs,
  );

const parseCount = (value: string | null): number => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
};

const normalizeCreatedAtMs = (value: unknown): number | null => {
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1_000_000_000_000 ? value * 1_000 : value;
    return Number.isFinite(new Date(ms).getTime()) ? ms : null;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};
