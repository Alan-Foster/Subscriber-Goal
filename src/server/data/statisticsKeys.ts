import { hash32 } from "./statisticsMath";

export const hourMs = 3_600_000;
export const retentionHours = 720;
export const retentionSeconds = 2_592_000;
export const dedupeWindowHours = 48;
export type EventType = "load" | "join_click" | "join_confirmed" | "cta";
export type SessionKind =
  | "all"
  | "subscribed"
  | "join_eligible"
  | "secondary_eligible"
  | "post_join_eligible"
  | "cta_only_eligible"
  | "interaction_eligible"
  | "interaction"
  | "join_click"
  | "secondary_click"
  | "post_join_click"
  | "cta_only_click";
export type StatisticsExposure =
  | "join"
  | "secondary_cta"
  // A subscriber on an active regular or short goal also sees the Post-join
  // button, the app's own opposite of the configured CTA.
  | "secondary_and_post_join_cta"
  // A signed-in viewer who has not joined sees Join and the configured
  // follow-up CTA side by side on active regular and short goals.
  | "join_and_secondary_cta"
  | "cta_only"
  | "none";

export const hourStart = (time: number) => Math.floor(time / hourMs) * hourMs;
export const countsKey = (hour: number) => `statistics:v1:counts:${hour}`;
/** Counted events whose visitor and session marks aren't confirmed yet. */
export const pendingMarksKey = "statistics:v1:pending-marks";
export const markExpired = (hour: number, now: number) =>
  hour <= now - retentionSeconds * 1000;
export const visitorKey = (hour: number) => `statistics:v1:visitors:${hour}`;
export const sessionKey = (kind: SessionKind, hour: number) =>
  `statistics:v2:sessions:${kind}:${hour}`;
export const ctaSessionKey = (id: string, hour: number) =>
  `statistics:v2:cta-sessions:${id}:${hour}`;
export type CoverageFamily =
  "traffic" | "sessions" | "ctr-invariants" | "post-join";
export const coverageKey = (family: CoverageFamily) =>
  family === "ctr-invariants"
    ? "statistics:v3:coverage:ctr-invariants"
    : `statistics:v2:coverage:${family}`;

export const labelId = (label: string) =>
  hash32(`cta-label:${label}`).toString(16).padStart(8, "0");
export const sessionMember = (identity: string, postId: string) =>
  `session:${identity}:${postId}`;
