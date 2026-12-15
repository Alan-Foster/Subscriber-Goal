import { createHash, randomUUID } from "node:crypto";
import type { RedisClient } from "../types";
import { runWatchedTransaction } from "../utils/watchedTransaction";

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
const claimKey = (type: EventType, eventId: string): string =>
  `statistics:v2:dedupe:${type}:${createHash("sha256").update(eventId).digest("base64url")}`;

async function isClaimed(
  redis: RedisClient,
  key: string,
  now: number,
): Promise<boolean> {
  const owner = await redis.get(key);
  return !!owner && Number(owner.split(":", 1)[0]) > now;
}

/**
 * Counts one event once. The marks run first because setting them twice
 * changes nothing. The claim and every counter then commit in one transaction,
 * so a failure leaves neither and the same event can be delivered again.
 * An event that is already claimed writes nothing.
 *
 * Old bitmaps expire on their original schedule. Their bits cannot identify
 * individual events, so pre-upgrade retries may count again during rollout.
 */
async function countEventOnce(
  redis: RedisClient,
  event: {
    type: EventType;
    eventId: string;
    now: number;
    fields: string[];
    ctaLabel?: { id: string; text: string };
  },
  marks: () => Promise<unknown>,
): Promise<boolean> {
  const { now, ctaLabel } = event;
  const key = claimKey(event.type, event.eventId);
  if (await isClaimed(redis, key, now)) return false;
  await marks();

  const counts = countsKey(hourStart(now));
  const expiresAt = now + dedupeWindowHours * hourMs;
  return runWatchedTransaction<boolean>({
    redis,
    keys: [key],
    attempts: 3,
    prepare: async () => {
      if (await isClaimed(redis, key, now)) return { result: false };
      return {
        result: true,
        write: async (tx) => {
          // Devvit rounds SET expiry down to whole seconds. Keep the stored
          // claim briefly past its logical deadline so it cannot disappear
          // early.
          await tx.set(key, `${expiresAt}:${randomUUID()}`, {
            expiration: new Date(expiresAt + 1000),
          });
          if (ctaLabel)
            await tx.hSet(counts, {
              [`cta_label:${ctaLabel.id}`]: ctaLabel.text,
            });
          for (const field of event.fields) await tx.hIncrBy(counts, field, 1);
          await tx.expire(counts, retentionSeconds);
        },
      };
    },
    exhaustedError: () =>
      new Error("Statistics claim changed during every update attempt."),
  });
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
  return countEventOnce(
    redis,
    {
      type: "load",
      eventId: options.eventId,
      now,
      fields: [
        "loads_total",
        options.appTrackedSubscribed
          ? "loads_subscribed"
          : "loads_unsubscribed",
      ],
    },
    () =>
      Promise.all([
        options.visitorIdentity
          ? mark(redis, visitorKey(hour), `visitor:${options.visitorIdentity}`)
          : Promise.resolve(false),
        markSessions(
          redis,
          hour,
          options.visitorIdentity,
          options.postId,
          kinds,
        ),
        ensureCoverage(redis, "traffic", now),
        ensureCoverage(redis, "sessions", now),
        ensureCoverage(redis, "ctr-invariants", now),
      ]),
  );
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
  const hour = hourStart(now);
  return countEventOnce(
    redis,
    {
      type: "join_click",
      eventId: options.eventId,
      now,
      fields: ["join_clicks"],
    },
    () =>
      Promise.all([
        markSessions(redis, hour, options.visitorIdentity, options.postId, [
          "join_eligible",
          "interaction_eligible",
          "join_click",
          "interaction",
        ]),
        ensureCoverage(redis, "sessions", now),
        ensureCoverage(redis, "ctr-invariants", now),
      ]),
  );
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
  const hour = hourStart(now);
  return countEventOnce(
    redis,
    {
      type: "join_confirmed",
      eventId: options.attemptId,
      now,
      fields: ["join_confirmed"],
    },
    () =>
      Promise.all([
        options.secondaryCtaEligible
          ? markSessions(redis, hour, options.visitorIdentity, options.postId, [
              "subscribed",
              "secondary_eligible",
              "interaction_eligible",
            ])
          : Promise.resolve(),
        ensureCoverage(redis, "sessions", now),
        ensureCoverage(redis, "ctr-invariants", now),
      ]),
  );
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
  const hour = hourStart(now);
  const id = labelId(options.label);
  const secondary = options.kind === "secondary";
  return countEventOnce(
    redis,
    {
      type: "cta",
      eventId: options.eventId,
      now,
      fields: [
        "cta_clicks",
        `cta_click:${id}`,
        secondary ? "secondary_cta_clicks" : "cta_only_clicks",
        ...(secondary ? [`secondary_cta_click:${id}`] : []),
      ],
      ctaLabel: { id, text: options.label },
    },
    () =>
      Promise.all([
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
      ]),
  );
}
