import { createHash, randomUUID } from "node:crypto";
import type { RedisClient } from "../types";
import { execWatchedTransaction } from "../utils/watchedTransaction";

import { bitmapBits, hash32 } from "./statisticsMath";
import {
  hourMs,
  retentionSeconds,
  dedupeWindowHours,
  type EventType,
  type SessionKind,
  hourStart,
  countsKey,
  visitorKey,
  sessionKey,
  ctaSessionKey,
  type CoverageFamily,
  coverageKey,
  labelId,
  sessionMember,
  type StatisticsExposure,
} from "./statisticsKeys";

export { compareStatisticsValues } from "./statisticsMath";
export type { StatisticsExposure } from "./statisticsKeys";
export { getStatisticsReport } from "./statisticsReport";

async function mark(
  redis: RedisClient,
  key: string,
  identity: string,
): Promise<boolean> {
  const [previous = 0] = await redis.bitfield(
    key,
    "set",
    "u1",
    hash32(identity) % bitmapBits,
    1,
  );
  await redis.expire(key, retentionSeconds);
  return previous === 0;
}
async function ensureCoverage(
  redis: RedisClient,
  family: CoverageFamily,
  now: number,
): Promise<void> {
  const key = coverageKey(family);
  await redis.set(key, String(hourStart(now)), { nx: true });
  await redis.expire(key, retentionSeconds);
}
async function claim(
  redis: RedisClient,
  type: EventType,
  eventId: string,
  now: number,
): Promise<boolean> {
  const digest = createHash("sha256").update(eventId).digest("base64url");
  const key = `statistics:v2:dedupe:${type}:${digest}`;
  const expiresAt = now + dedupeWindowHours * hourMs;
  const token = `${expiresAt}:${randomUUID()}`;
  // Devvit rounds SET expiry down to whole seconds. Keep the stored claim
  // briefly past its logical deadline so it cannot disappear early.
  const expiration = new Date(expiresAt + 1000);
  // Old bitmaps expire on their original schedule. Their bits cannot identify
  // individual events, so pre-upgrade retries may count again during rollout.
  await redis.set(key, token, {
    nx: true,
    expiration,
  });
  const owner = await redis.get(key);
  if (owner === token) return true;
  const isLive = (value: string | undefined) =>
    !!value && Number(value.split(":", 1)[0]) > now;
  if (isLive(owner)) return false;

  // Replace a logically expired claim atomically if Redis still holds it,
  // or if it expired between the failed NX write and the ownership read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const transaction = await redis.watch(key);
    let multiStarted = false;
    try {
      if (isLive(await redis.get(key))) {
        await transaction.unwatch();
        return false;
      }
      await transaction.multi();
      multiStarted = true;
      await transaction.set(key, token, { expiration });
      if ((await execWatchedTransaction(transaction)).length > 0) return true;
    } catch (error) {
      try {
        await (multiStarted ? transaction.discard() : transaction.unwatch());
      } catch {
        // diagnostic-allow-silent: preserve the original claim error.
      }
      throw error;
    }
  }
  throw new Error("Statistics claim changed during every update attempt.");
}
async function increment(
  redis: RedisClient,
  hour: number,
  fields: string[],
): Promise<void> {
  const key = countsKey(hour);
  await Promise.all(fields.map((field) => redis.hIncrBy(key, field, 1)));
  await redis.expire(key, retentionSeconds);
}
async function markSessions(
  redis: RedisClient,
  hour: number,
  identity: string | undefined,
  postId: string,
  kinds: SessionKind[],
): Promise<void> {
  if (!identity) return;
  const member = sessionMember(identity, postId);
  await Promise.all(
    kinds.map((kind) => mark(redis, sessionKey(kind, hour), member)),
  );
}

export async function recordStatisticsLoad(
  redis: RedisClient,
  options: {
    eventId: string;
    postId: string;
    visitorIdentity?: string;
    appTrackedSubscribed: boolean;
    exposure: StatisticsExposure;
    nowMs?: number;
  },
): Promise<boolean> {
  const now = options.nowMs ?? Date.now();
  if (!(await claim(redis, "load", options.eventId, now))) return false;
  const hour = hourStart(now);
  const kinds: SessionKind[] = ["all"];
  if (options.appTrackedSubscribed) kinds.push("subscribed");
  if (
    options.exposure === "join" ||
    options.exposure === "join_and_secondary_cta"
  )
    kinds.push("join_eligible");
  if (
    options.exposure === "secondary_cta" ||
    options.exposure === "join_and_secondary_cta"
  )
    kinds.push("secondary_eligible");
  if (options.exposure === "cta_only") kinds.push("cta_only_eligible");
  if (options.exposure !== "none") kinds.push("interaction_eligible");
  await Promise.all([
    increment(redis, hour, [
      "loads_total",
      options.appTrackedSubscribed ? "loads_subscribed" : "loads_unsubscribed",
    ]),
    options.visitorIdentity
      ? mark(redis, visitorKey(hour), `visitor:${options.visitorIdentity}`)
      : Promise.resolve(false),
    markSessions(redis, hour, options.visitorIdentity, options.postId, kinds),
    ensureCoverage(redis, "traffic", now),
    ensureCoverage(redis, "sessions", now),
    ensureCoverage(redis, "ctr-invariants", now),
  ]);
  return true;
}

export async function recordStatisticsJoinClick(
  redis: RedisClient,
  options: {
    eventId: string;
    postId: string;
    visitorIdentity?: string;
    nowMs?: number;
  },
): Promise<boolean> {
  const now = options.nowMs ?? Date.now();
  if (!(await claim(redis, "join_click", options.eventId, now))) return false;
  const hour = hourStart(now);
  await Promise.all([
    increment(redis, hour, ["join_clicks"]),
    markSessions(redis, hour, options.visitorIdentity, options.postId, [
      "join_eligible",
      "interaction_eligible",
      "join_click",
      "interaction",
    ]),
    ensureCoverage(redis, "sessions", now),
    ensureCoverage(redis, "ctr-invariants", now),
  ]);
  return true;
}

export async function recordStatisticsConfirmedJoin(
  redis: RedisClient,
  options: {
    attemptId: string;
    postId: string;
    visitorIdentity?: string | undefined;
    secondaryCtaEligible?: boolean;
    nowMs?: number;
  },
): Promise<boolean> {
  const now = options.nowMs ?? Date.now();
  await recordStatisticsJoinClick(redis, {
    eventId: options.attemptId,
    postId: options.postId,
    ...(options.visitorIdentity
      ? { visitorIdentity: options.visitorIdentity }
      : {}),
    nowMs: now,
  });
  if (!(await claim(redis, "join_confirmed", options.attemptId, now)))
    return false;
  const hour = hourStart(now);
  await Promise.all([
    increment(redis, hour, ["join_confirmed"]),
    options.secondaryCtaEligible
      ? markSessions(redis, hour, options.visitorIdentity, options.postId, [
          "subscribed",
          "secondary_eligible",
          "interaction_eligible",
        ])
      : Promise.resolve(),
    ensureCoverage(redis, "sessions", now),
    ensureCoverage(redis, "ctr-invariants", now),
  ]);
  return true;
}

export async function recordStatisticsCtaClick(
  redis: RedisClient,
  options: {
    eventId: string;
    postId: string;
    label: string;
    kind: "secondary" | "cta_only";
    visitorIdentity?: string;
    nowMs?: number;
  },
): Promise<boolean> {
  const now = options.nowMs ?? Date.now();
  if (!(await claim(redis, "cta", options.eventId, now))) return false;
  const hour = hourStart(now);
  const id = labelId(options.label);
  const secondary = options.kind === "secondary";
  await redis.hSet(countsKey(hour), { [`cta_label:${id}`]: options.label });
  await Promise.all([
    increment(redis, hour, [
      "cta_clicks",
      `cta_click:${id}`,
      secondary ? "secondary_cta_clicks" : "cta_only_clicks",
      ...(secondary ? [`secondary_cta_click:${id}`] : []),
    ]),
    options.visitorIdentity && secondary
      ? mark(
          redis,
          ctaSessionKey(id, hour),
          sessionMember(options.visitorIdentity, options.postId),
        )
      : Promise.resolve(false),
    markSessions(redis, hour, options.visitorIdentity, options.postId, [
      secondary ? "secondary_eligible" : "cta_only_eligible",
      "interaction_eligible",
      secondary ? "secondary_click" : "cta_only_click",
      "interaction",
    ]),
    ensureCoverage(redis, "sessions", now),
    ensureCoverage(redis, "ctr-invariants", now),
  ]);
  return true;
}
