import type { SubGoalColorTheme } from "../subGoalColorTheme";
import type { SubGoalPostHeight } from "../subGoalPostHeight";
import type { SubGoalLanguage } from "../subGoalPostI18n";
import type { AfterSubscribeAction } from "../afterSubscribeAction";

export type CompactCtaActivityMetric = {
  kind: "posts" | "clicks";
  count: number;
  period: "today" | "week";
};

export type BasicSubredditData = {
  id: string;
  name: string;
  icon: string;
  subscribers: number;
  /** Server time when the subreddit count request started. */
  subscriberCountReadAtMs?: number;
  isNsfw: boolean;
};

export type BasicUserData = {
  id: string;
  username: string;
};

export type PublicAppSettings = {
  promoSubreddit: string;
};

type SharedPostState = {
  colorTheme: SubGoalColorTheme;
  language: SubGoalLanguage;
  afterSubscribeAction: AfterSubscribeAction;
  trackCtaClicks?: boolean;
};

export type SubscriberGoalState = SharedPostState & {
  automaticAfterSubscribeAction?: AfterSubscribeAction | null;
  postHeight: Exclude<SubGoalPostHeight, "tiny" | "cta">;
  goal: number | null;
  recentSubscriber: string | null;
  completedTime: number | null;
  headerText: string | null;
  subscribed: boolean;
  moderatorInstallPromoEligible: boolean;
  canViewStatistics: boolean;
  user: BasicUserData | null;
  authenticated?: boolean;
  appSettings: PublicAppSettings;
  detailsPending?: true;
  subreddit: Omit<BasicSubredditData, "subscribers"> & {
    subscribers: number | null;
  };
};

export type StatisticsComparisonStatus =
  "increase" | "decrease" | "unchanged" | "new" | "unavailable";

export type StatisticsComparableValue = {
  value: number | null;
  previousValue: number | null;
  absoluteChange: number | null;
  percentChange: number | null;
  comparisonStatus: StatisticsComparisonStatus;
};

export type StatisticsCoveragePeriod = {
  status: "complete" | "partial" | "unavailable";
  coveredHours: number;
  requestedHours: number;
};

export type StatisticsCoverage = {
  firstKnownAt: string | null;
  inferredFromLegacyData: boolean;
  current: StatisticsCoveragePeriod;
  previous: StatisticsCoveragePeriod;
};

export type StatisticsCtaRow = {
  label: string;
  clicks: StatisticsComparableValue;
  uniqueSessions: StatisticsComparableValue;
};

export type StatisticsResponse = {
  schemaVersion: 2;
  subreddit: { name: string };
  period: {
    hours: 24 | 168;
    generatedAt: string;
    start: string;
    end: string;
    previousStart: string;
    previousEnd: string;
    bucketGranularitySeconds: 3600;
  };
  metrics: {
    traffic: {
      impressions: StatisticsComparableValue;
      viewingSessions: StatisticsComparableValue;
    };
    visitors: {
      unique: StatisticsComparableValue;
      new: StatisticsComparableValue;
      returning: StatisticsComparableValue;
      returningRate: StatisticsComparableValue;
    };
    membership: {
      appTrackedSubscribedSessions: StatisticsComparableValue;
      joinEligibleSessions: StatisticsComparableValue;
    };
    joins: {
      clicks: StatisticsComparableValue;
      uniqueClickSessions: StatisticsComparableValue;
      confirmed: StatisticsComparableValue;
      clickSuccessRate: StatisticsComparableValue;
      ctr: StatisticsComparableValue;
    };
    ctas: {
      clicks: StatisticsComparableValue;
      uniqueClickSessions: StatisticsComparableValue;
      eligibleSessions: StatisticsComparableValue;
      ctr: StatisticsComparableValue;
      byLabel: StatisticsCtaRow[];
    };
    postJoin: {
      clicks: StatisticsComparableValue;
      uniqueClickSessions: StatisticsComparableValue;
      eligibleSessions: StatisticsComparableValue;
      ctr: StatisticsComparableValue;
    };
    ctaOnly: {
      clicks: StatisticsComparableValue;
      uniqueClickSessions: StatisticsComparableValue;
      eligibleSessions: StatisticsComparableValue;
      ctr: StatisticsComparableValue;
    };
    interactions: {
      uniqueSessions: StatisticsComparableValue;
      eligibleSessions: StatisticsComparableValue;
      ctr: StatisticsComparableValue;
    };
    legacy: {
      unclassifiedCtaClicks: StatisticsComparableValue;
    };
  };
  coverage: {
    trafficAndVisitors: StatisticsCoverage;
    sessionsAndInteractions: StatisticsCoverage;
    ctrInvariants: StatisticsCoverage;
    postJoin: StatisticsCoverage;
  };
  methodology: {
    formulas: Record<string, string>;
    uniqueCounting: string;
    newVisitorDefinition: string;
    returningVisitorDefinition: string;
    anonymousIdentity: string;
    membership: string;
    retentionDays: 30;
    dedupeWindowHours: 48;
    approximationLimits: string;
    sessionDefinition: string;
    ctrCoverageDefinition: string;
  };
};

export type StatisticsEventRequest = {
  type: "join_click" | "cta_click" | "post_join_click";
  eventId: string;
};

export type StatisticsEventResponse = { status: "ok" };

export type SubscribeOnlyState = SharedPostState & {
  postHeight: "tiny";
  promoSubreddit: string;
  subscribed: boolean;
  authenticated: boolean;
  ctaActivity?: CompactCtaActivityMetric;
  subreddit:
    | {
        display: "wide" | "button-only";
        name: string;
        subscribers: number | null;
        growth: null;
      }
    | (Pick<BasicSubredditData, "name" | "subscribers"> & {
        growth: {
          count: number;
          period: "today" | "week";
        };
      });
};

export type CtaOnlyState = SharedPostState & {
  postHeight: "cta";
  promoSubreddit: string;
  ctaActivity?: CompactCtaActivityMetric;
  subreddit:
    | { name: string; subscribers: null; growth: null }
    | {
        name: string;
        display: "wide";
        subscribers: number | null;
        growth: null;
      }
    | (Pick<BasicSubredditData, "name" | "subscribers"> & {
        growth: {
          count: number;
          period: "today" | "week";
        };
      });
};

export type SubGoalState =
  SubscriberGoalState | SubscribeOnlyState | CtaOnlyState;

export type InitResponse = {
  type: "init";
  postId: string;
  state: SubGoalState;
};

export type RefreshResponse = {
  type: "refresh";
  postId: string;
  state: SubGoalState;
  subscriptionAttemptConfirmed?: boolean;
};

export type SubscribeResponse = {
  type: "subscribe";
  postId: string;
  state: SubGoalState;
  journeyTelemetryHandled?: boolean;
};

export type SubscribeRequest = {
  shareUsername?: boolean;
  attemptId?: string;
};

export type NavigationTarget = { url: string; permalink?: string };

export type AfterSubscribeTargetResponse = {
  target: NavigationTarget;
  fallbackAction?: "newest-post" | "create-post";
};

export type RecordCtaClickResponse = {
  status: "ok";
};

export type NotificationSettingsRequest = {
  enabled: boolean;
};

export type NotificationSettingsResponse = {
  type: "notification-settings";
  authenticated: boolean;
  enabled: boolean;
};

export type MilestoneNotificationJob = {
  campaign: "milestone-completed";
  postId: `t3_${string}`;
  completedTime: number;
  cursor: string;
  attemptedRecipients: number;
};

export type RealtimeMessage = {
  type: "sub";
  newSubscriberCount: number;
  /** Absent when the count is a last-known one, not read from Reddit now. */
  subscriberCountReadAtMs?: number;
  recentSubscriber?: string | null;
};

export type ErrorResponse = {
  status: "error";
  message: string;
  messageKey?: import("../i18n/catalog").MessageKey;
  messageParams?: Record<string, string | number>;
};

export type CreateGoalSetupFormValues = {
  postHeight?: string[];
  language?: string[];
  subredditDisplayName?: string;
};

type CreateGoalDetailsFormValues = {
  postTitle?: string;
  colorTheme?: string[];
  afterSubscribePreset?: string[];
};

export type CreateSubscriberGoalFormValues = CreateGoalDetailsFormValues & {
  subscriberGoal?: number;
  crosspost?: boolean;
};

export type CreateSubscribeOnlyFormValues = CreateGoalDetailsFormValues;

export type CreateCtaOnlyFormValues = Pick<
  CreateGoalDetailsFormValues,
  "postTitle" | "afterSubscribePreset"
>;

type CreateAfterSubscribeFormValues = {
  afterSubscribeButtonText?: string;
  afterSubscribeUrl?: string;
  afterSubscribeColorTheme?: string[];
  customDeveloperField?: string;
  pendingAttemptResolution?: string[];
};

export type CreateSubscriberGoalFollowUpFormValues =
  CreateAfterSubscribeFormValues;

export type CreateSubscribeOnlyFollowUpFormValues =
  CreateAfterSubscribeFormValues;

export type CreateCtaOnlyFollowUpFormValues = CreateAfterSubscribeFormValues;

export type DeleteGoalFormValues = {
  confirm?: boolean;
};

export type EraseDataFormValues = {
  username?: string;
  userId?: string;
  confirm?: boolean;
};

export type EraseMyDataFormValues = {
  confirm?: boolean;
};
