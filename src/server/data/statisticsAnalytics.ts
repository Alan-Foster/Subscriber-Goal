import { createHash, randomUUID } from "node:crypto";
import type { RedisClient } from "../types";
import { runWatchedTransaction } from "../utils/watchedTransaction";

import {
  finishEventMarks,
  serializePendingMarks,
  statisticsMark,
  type StatisticsMark,
} from "./statisticsMarks";
import {
  hourMs,
  retentionSeconds,
  dedupeWindowHours,
  type EventType,
  type SessionKind,
  hourStart,
  countsKey,
  visitorKey,
  pendingMarksKey,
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

type Transaction = Awaited<ReturnType<RedisClient["watch"]>>;

async function ensureCoverage(
  tx: Transaction,
  family: CoverageFamily,
  now: number,
) {
  const key = coverageKey(family);
  await tx.set(key, String(hourStart(now)), { nx: true });
  await tx.expire(key, retentionSeconds);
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
 * Counts one event once. The claim, counters, coverage and a pending record of
 * the event's marks commit together, so a failure leaves none of them.
 *
 * Devvit 0.15 has no BITFIELD inside a transaction, so the marks are set right
 * after it. If that is interrupted, the pending record survives and the next
 * report finishes it in the event's own hour. Setting a mark twice is harmless.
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
  marks: StatisticsMark[],
): Promise<boolean> {
  const { now, ctaLabel } = event;
  const key = claimKey(event.type, event.eventId);
  if (await isClaimed(redis, key, now)) return false;

  const counts = countsKey(hourStart(now));
  const expiresAt = now + dedupeWindowHours * hourMs;
  const counted = await runWatchedTransaction<boolean>({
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
          if (marks.length > 0) {
            await tx.hSet(pendingMarksKey, {
              [key]: serializePendingMarks({ hour: hourStart(now), marks }),
            });
            await tx.expire(pendingMarksKey, retentionSeconds);
          }
          if (event.type === "load") await ensureCoverage(tx, "traffic", now);
          await ensureCoverage(tx, "sessions", now);
          await ensureCoverage(tx, "ctr-invariants", now);
          await ensureCoverage(tx, "post-join", now);
        },
      };
    },
    exhaustedError: () =>
      new Error("Statistics claim changed during every update attempt."),
  });
  if (counted && marks.length > 0) await finishEventMarks(redis, key, marks);
  return counted;
}
function sessionMarks(
  hour: number,
  identity: string | undefined,
  postId: string,
  kinds: SessionKind[],
): StatisticsMark[] {
  if (!identity) return [];
  const member = sessionMember(identity, postId);
  return kinds.map((kind) => statisticsMark(sessionKey(kind, hour), member));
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
    options.exposure === "secondary_and_post_join_cta" ||
    options.exposure === "join_and_secondary_cta"
  )
    kinds.push("secondary_eligible");
  if (options.exposure === "secondary_and_post_join_cta")
    kinds.push("post_join_eligible");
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
    [
      ...(options.visitorIdentity
        ? [
            statisticsMark(
              visitorKey(hour),
              `visitor:${options.visitorIdentity}`,
            ),
          ]
        : []),
      ...sessionMarks(hour, options.visitorIdentity, options.postId, kinds),
    ],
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
    sessionMarks(hour, options.visitorIdentity, options.postId, [
      "join_eligible",
      "interaction_eligible",
      "join_click",
      "interaction",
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
    /** The Post-join button replaces Join, beside the configured CTA. */
    postJoinCtaEligible?: boolean;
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
    options.secondaryCtaEligible
      ? sessionMarks(hour, options.visitorIdentity, options.postId, [
          "subscribed",
          "secondary_eligible",
          ...(options.postJoinCtaEligible
            ? ["post_join_eligible" as const]
            : []),
          "interaction_eligible",
        ])
      : [],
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
    [
      ...(options.visitorIdentity && secondary
        ? [
            statisticsMark(
              ctaSessionKey(id, hour),
              sessionMember(options.visitorIdentity, options.postId),
            ),
          ]
        : []),
      ...sessionMarks(hour, options.visitorIdentity, options.postId, [
        secondary ? "secondary_eligible" : "cta_only_eligible",
        "interaction_eligible",
        secondary ? "secondary_click" : "cta_only_click",
        "interaction",
      ]),
    ],
  );
}

/**
 * Counts a click on the Post-join button. It stays out of `cta_clicks` and the
 * CTA labels, which describe only buttons a moderator configured.
 */
export async function recordStatisticsPostJoinClick(
  redis: RedisClient,
  options: {
    eventId: string;
    postId: string;
    visitorIdentity?: string;
    nowMs?: number;
  },
): Promise<boolean> {
  const now = options.nowMs ?? Date.now();
  return countEventOnce(
    redis,
    {
      type: "cta",
      eventId: options.eventId,
      now,
      fields: ["post_join_clicks"],
    },
    sessionMarks(hourStart(now), options.visitorIdentity, options.postId, [
      "post_join_eligible",
      "interaction_eligible",
      "post_join_click",
      "interaction",
    ]),
  );
}
