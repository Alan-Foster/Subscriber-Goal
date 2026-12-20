import { showToast } from "@devvit/web/client";
import { useRef, useState } from "react";
import type {
  AfterSubscribeAction,
  DynamicAfterSubscribeActionType,
} from "../../../shared/afterSubscribeAction";
import { getAfterSubscribePresetMessages } from "../../../shared/subGoalPostI18n";
import type { SubGoalLanguage } from "../../../shared/subGoalPostI18n";
import type {
  AfterSubscribeTargetResponse,
  NavigationTarget,
} from "../../../shared/types/api";
import { apiRoutes } from "../../../shared/routes";
import { isAfterSubscribeTargetResponse } from "./afterSubscribeTargetValidation";
import { SubscriptionButton } from "./SubscriptionButton";
import {
  getAfterSubscribeAnalyticsActionType,
  goalJourneyAnalytics,
} from "../../analytics/goalJourneyAnalytics";
import type {
  GoalJourneyContext,
  GoalJourneyOpenResult,
} from "../../../shared/goalJourneyAnalytics";
import { logDiagnostic } from "../../../shared/diagnostics";
import { requestJsonWithRetry } from "../../utils/fetchWithRetry";
import { localizeError } from "../../../shared/i18n/errors";
import {
  recordStatisticsEvent,
  statisticsRequestHeaders,
} from "../../analytics/statisticsAnalytics";

type ActionableAfterSubscribeAction = Exclude<
  AfterSubscribeAction,
  { type: "disabled" }
>;

/** Two taps on the Post-join link this close together count as one. */
const repeatTapWindowMs = 1000;

/**
 * Tracks one pending click. Buttons shown together share it, so a second click
 * can't end the first one's journey or open a second page.
 */
export function usePendingClick() {
  const ref = useRef(false);
  const [pending, setPending] = useState(false);
  return { ref, pending, setPending };
}

type AfterSubscribeButtonProps = {
  action: ActionableAfterSubscribeAction;
  language: SubGoalLanguage;
  onNavigate: (target: string | NavigationTarget) => void;
  analyticsContext?: GoalJourneyContext;
  trackClicks?: boolean;
  /** Set only for the Post-join button, which is tracked separately. */
  automaticAction?: DynamicAfterSubscribeActionType | "link";
  /** Shared by buttons shown side by side. */
  pendingClick?: ReturnType<typeof usePendingClick>;
};

type AutomaticAction = AfterSubscribeButtonProps["automaticAction"];

function recordCtaActivation(
  action: ActionableAfterSubscribeAction,
  analyticsContext: GoalJourneyContext | undefined,
  automaticAction: AutomaticAction,
) {
  const statisticsEvent = automaticAction ? "post_join_click" : "cta_click";
  try {
    recordStatisticsEvent(statisticsEvent);
  } catch (error) {
    logDiagnostic(
      "warn",
      "statistics_event_failed",
      {
        workflow: "after_subscribe_cta",
        phase: statisticsEvent,
      },
      error,
    );
  }
  const actionType = getAfterSubscribeAnalyticsActionType(action);
  if (analyticsContext) {
    if (automaticAction)
      goalJourneyAnalytics.postJoinCtaActivated(analyticsContext, actionType);
    else
      goalJourneyAnalytics.afterSubscribeCtaActivated(
        analyticsContext,
        actionType,
      );
  }
  return actionType;
}

function trackLinkClick() {
  // Defer identity generation and recording so even synchronous failures
  // cannot interrupt the click-through.
  void Promise.resolve()
    .then(() =>
      fetch(apiRoutes.ctaClick, {
        method: "POST",
        keepalive: true,
        headers: statisticsRequestHeaders(),
      }),
    )
    .then((response) => {
      if (!response.ok) {
        logDiagnostic("warn", "cta_click_tracking_failed", {
          workflow: "after_subscribe_cta",
          phase: "http_error",
          status: response.status,
        });
      }
    })
    .catch((error: unknown) => {
      logDiagnostic(
        "warn",
        "cta_click_tracking_failed",
        { workflow: "after_subscribe_cta", phase: "network" },
        error,
      );
    });
}

function requestDynamicTarget(automaticAction: AutomaticAction) {
  return requestJsonWithRetry<AfterSubscribeTargetResponse>(
    automaticAction
      ? `${apiRoutes.afterSubscribeTarget}?automaticAction=${encodeURIComponent(automaticAction)}`
      : apiRoutes.afterSubscribeTarget,
    undefined,
    {
      // Dynamic CTA resolution historically made one request. Keep that
      // behavior while using the shared structured-error parser.
      maxDurationMs: 0,
      validate: isAfterSubscribeTargetResponse,
    },
  );
}

function createOutcomeReporter(
  analyticsContext: GoalJourneyContext | undefined,
  automaticAction: AutomaticAction,
) {
  const reportOpened = (
    actionType: ReturnType<typeof recordCtaActivation>,
    result: GoalJourneyOpenResult = "success",
  ) => {
    if (!analyticsContext) return;
    if (automaticAction)
      goalJourneyAnalytics.postJoinCtaOpened(
        analyticsContext,
        actionType,
        result,
      );
    else
      goalJourneyAnalytics.afterSubscribeCtaOpened(
        analyticsContext,
        actionType,
        result,
      );
  };

  const reportFailed = (
    actionType: ReturnType<typeof recordCtaActivation>,
    result: "target_unavailable" | "target_error",
  ) => {
    if (!analyticsContext) return;
    if (automaticAction)
      goalJourneyAnalytics.postJoinCtaFailed(
        analyticsContext,
        actionType,
        result,
      );
    else
      goalJourneyAnalytics.afterSubscribeCtaFailed(
        analyticsContext,
        actionType,
        result,
      );
  };

  return { reportOpened, reportFailed };
}

export const AfterSubscribeButton = ({
  action,
  language,
  onNavigate,
  analyticsContext,
  trackClicks = false,
  automaticAction,
  pendingClick,
}: AfterSubscribeButtonProps) => {
  const ownPendingClick = usePendingClick();
  const {
    ref: resolvingRef,
    pending: resolving,
    setPending: setResolving,
  } = pendingClick ?? ownPendingClick;
  const lastLinkTapRef = useRef(-Infinity);
  const messages = getAfterSubscribePresetMessages(language);

  const { reportOpened, reportFailed } = createOutcomeReporter(
    analyticsContext,
    automaticAction,
  );

  const reportTargetFailure = (
    result: Awaited<ReturnType<typeof requestDynamicTarget>>,
    actionType: ReturnType<typeof recordCtaActivation>,
  ) => {
    logDiagnostic("warn", "dynamic_target_request_failed", {
      workflow: "after_subscribe_cta",
      phase: result.errorResponse ? "http_error" : "invalid_payload",
      status: result.status,
    });
    showToast(
      localizeError(
        language,
        result.errorResponse,
        result.status === 404
          ? messages.dynamicPostUnavailable
          : messages.dynamicPostError,
      ),
    );
    reportFailed(
      actionType,
      result.status === 404 ? "target_unavailable" : "target_error",
    );
  };

  const handleClick = async () => {
    if (resolvingRef.current) {
      return;
    }
    if (automaticAction && action.type === "link") {
      const now = performance.now();
      if (now - lastLinkTapRef.current < repeatTapWindowMs) return;
      lastLinkTapRef.current = now;
    }
    resolvingRef.current = true;
    const actionType = recordCtaActivation(
      action,
      analyticsContext,
      automaticAction,
    );
    if (action.type === "link") {
      if (trackClicks && !automaticAction) {
        trackLinkClick();
      }
      reportOpened(actionType);
      resolvingRef.current = false;
      onNavigate(action.url);
      return;
    }
    setResolving(true);
    try {
      const result = await requestDynamicTarget(automaticAction);
      if (result.error || !result.data) {
        reportTargetFailure(result, actionType);
        return;
      }
      reportOpened(
        actionType,
        result.data.fallbackAction === "create-post"
          ? "fallback_create_post"
          : "success",
      );
      if (result.data.fallbackAction) {
        showToast(
          result.data.fallbackAction === "create-post"
            ? messages.createNewPost
            : messages.viewMostRecentPostToday,
        );
      }
      onNavigate(result.data.target);
    } catch (error) {
      logDiagnostic(
        "error",
        "dynamic_target_failed",
        { workflow: "after_subscribe_cta", phase: "request" },
        error,
      );
      showToast(messages.dynamicPostError);
      reportFailed(actionType, "target_error");
    } finally {
      resolvingRef.current = false;
      setResolving(false);
    }
  };

  return (
    <SubscriptionButton
      colorTheme={action.colorTheme}
      label={action.buttonText}
      mode={resolving ? "submitting" : "link"}
      onClick={() => {
        void handleClick().catch((error: unknown) => {
          resolvingRef.current = false;
          setResolving(false);
          logDiagnostic(
            "error",
            "client_async_handler_failed",
            { workflow: "after_subscribe_cta", phase: "click_handler" },
            error,
          );
        });
      }}
    />
  );
};
