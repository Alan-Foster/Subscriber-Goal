import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import { getSubGoalData } from "../data/subGoalData";
import { createSubscriberGoal } from "./createSubscriberGoal";

export type AutoCreateNextGoalSummary = {
  due: number;
  created: number;
  skipped: number;
  failed: number;
  rescheduled: number;
  exhausted: number;
  unresolved?: number;
  reconciliationRescheduled?: number;
  reconciliationExhausted?: number;
};

export type AutoGoalRun = {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  nowMs: number;
  summary: AutoCreateNextGoalSummary;
  canStart: (() => boolean) | undefined;
};

export type AutoGoalAttempt = AutoGoalRun & {
  sourcePostId: string;
  operationId: string;
  language?: unknown;
  scheduledAt?: number;
  creationAttempted: boolean;
  creationFinished: boolean;
};

export type SourceGoalData = Awaited<ReturnType<typeof getSubGoalData>>;
export type CurrentSubreddit = Awaited<
  ReturnType<RedditClient["getCurrentSubreddit"]>
>;
export type GoalCreation = Awaited<ReturnType<typeof createSubscriberGoal>>;
export type BatchOutcome = "continue" | "stop";
