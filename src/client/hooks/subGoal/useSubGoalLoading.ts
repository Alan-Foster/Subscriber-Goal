import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { prohibitedContentMessage } from "../../../shared/contentPolicy";
import type {
  InitResponse,
  RefreshResponse,
  SubGoalState,
} from "../../../shared/types/api";
import { logDiagnostic } from "../../../shared/diagnostics";
import { localizeError } from "../../../shared/i18n/errors";
import { requestJsonWithRetry } from "../../utils/fetchWithRetry";
import { markInitEnd, markInitStart } from "../../utils/startupPerformance";
import {
  createStatisticsEventId,
  statisticsRequestHeaders,
} from "../../analytics/statisticsAnalytics";
import { isInitResponse, isRefreshResponse } from "./stateValidation";

import { isWideViewport } from "../useWideViewport";

function initHeaders(eventId: string | null) {
  const display =
    typeof window.matchMedia === "function"
      ? isWideViewport()
        ? "wide"
        : "button-only"
      : undefined;
  return {
    ...statisticsRequestHeaders(eventId ?? undefined),
    "X-SG-Goal-Display": "progressive",
    ...(display
      ? { "X-SG-CTA-Display": display, "X-SG-Tiny-Display": display }
      : {}),
  };
}

const initRetryOptions = {
  maxDurationMs: 10_000,
  initialDelayMs: 200,
  delayMultiplier: 2,
  maxDelayMs: 1500,
  attemptTimeoutMs: 5_000,
} as const;

const recoveryWindowMs = 30000;
const recoveryIntervalMs = 5000;

export function useSubGoalLoading({
  state,
  setState,
  setError,
  prohibited,
  loadError,
}: {
  state: SubGoalState | null;
  setState: Dispatch<SetStateAction<SubGoalState | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  prohibited: boolean;
  loadError: string;
}) {
  // A loaded post can change the language. Its translation must not restart init.
  const initialLoadError = useRef(loadError);
  const [phase, setPhase] = useState<"loading" | "settled" | "exhausted">(
    "loading",
  );
  const loading = phase === "loading";
  const initResponse = useRef<InitResponse | undefined>(undefined);
  const loadEventIdRef = useRef<string | null>(null);
  loadEventIdRef.current ??= createStatisticsEventId();

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    const { signal } = controller;
    let cancelled = false;

    const runInit = async () => {
      markInitStart();
      const result = await requestJsonWithRetry<InitResponse>(
        "/api/init",
        {
          signal,
          headers: initHeaders(loadEventIdRef.current),
        },
        { ...initRetryOptions, validate: isInitResponse },
      );
      if (cancelled || result.aborted) {
        return;
      }
      if (result.error) {
        setError(localizeError(undefined, result.errorResponse, result.error));
        setPhase("settled");
        return;
      }
      markInitEnd();
      initResponse.current = result.data ?? undefined;
      setState(result.data?.state ?? null);
      setError(null);
      setPhase("settled");
    };

    void runInit().catch((error: unknown) => {
      if (cancelled) return;
      setError(initialLoadError.current);
      setPhase("settled");
      logDiagnostic(
        "error",
        "client_async_handler_failed",
        { workflow: "init", phase: "unhandled" },
        error,
      );
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [loading, setError, setState]);

  useEffect(() => {
    if (phase !== "settled" || state !== null || prohibited) {
      return;
    }

    const controller = new AbortController();
    let timeoutId: number | null = null;
    const startedAt = Date.now();

    function retryOrStop() {
      if (Date.now() - startedAt < recoveryWindowMs) {
        scheduleRecovery();
        return;
      }
      setPhase("exhausted");
      logDiagnostic("warn", "client_init_recovery_exhausted", {
        workflow: "init_recovery",
        phase: "exhausted",
      });
    }

    const runRecovery = async () => {
      if (controller.signal.aborted || state !== null) {
        return;
      }

      const result = await requestJsonWithRetry<InitResponse>(
        "/api/init",
        {
          signal: controller.signal,
          headers: initHeaders(loadEventIdRef.current),
        },
        { ...initRetryOptions, validate: isInitResponse },
      );
      if (controller.signal.aborted || result.aborted) {
        return;
      }
      const nextState = result.data?.state ?? null;
      if (result.error || !nextState) {
        const message = result.error
          ? localizeError(undefined, result.errorResponse, result.error)
          : loadError;
        setError(message);
        if (message !== prohibitedContentMessage) retryOrStop();
        return;
      }

      markInitEnd();
      initResponse.current = result.data ?? undefined;
      setState(nextState);
      setError(null);
    };

    function scheduleRecovery(): void {
      timeoutId = window.setTimeout(() => {
        void runRecovery().catch((error: unknown) => {
          if (controller.signal.aborted) return;
          logDiagnostic(
            "error",
            "client_async_handler_failed",
            { workflow: "init_recovery", phase: "unhandled" },
            error,
          );
          retryOrStop();
        });
      }, recoveryIntervalMs);
    }

    scheduleRecovery();

    return () => {
      controller.abort();
      if (timeoutId) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [phase, loadError, prohibited, setError, setState, state]);

  useDeferredDetails(state, setState, initResponse);

  return {
    loading,
    retryInit:
      phase === "exhausted" && !prohibited && state === null
        ? () => setPhase("loading")
        : undefined,
  };
}

function needsDetails(state: SubGoalState) {
  if (state.postHeight !== "cta" && state.postHeight !== "tiny")
    return state.detailsPending === true;
  if (!("display" in state.subreddit) || state.subreddit.display !== "wide")
    return false;
  const showsActivity =
    state.postHeight === "cta" ||
    (state.subscribed && state.afterSubscribeAction.type !== "disabled");
  return (
    state.subreddit.subscribers === null || !showsActivity || !state.ctaActivity
  );
}

function useDeferredDetails(
  state: SubGoalState | null,
  setState: Dispatch<SetStateAction<SubGoalState | null>>,
  initResponse: { current: InitResponse | undefined },
) {
  useEffect(() => {
    const initial = initResponse.current;
    if (!initial || state !== initial.state || !needsDetails(state)) return;
    const controller = new AbortController();
    void fillDeferredDetails(initial, controller.signal, setState).catch(
      (error: unknown) => {
        logDiagnostic(
          "warn",
          "client_async_handler_failed",
          { workflow: "refresh", phase: "deferred_details" },
          error,
        );
      },
    );
    return () => controller.abort();
  }, [state, setState, initResponse]);
}

// One optional read after the button mounts. Never replace the validated action,
// undo a Join, or compete with a newer poll. Normal polling handles failures.
async function fillDeferredDetails(
  initial: InitResponse,
  signal: AbortSignal,
  setState: Dispatch<SetStateAction<SubGoalState | null>>,
) {
  const result = await requestJsonWithRetry<RefreshResponse>(
    "/api/refresh",
    { signal },
    { maxDurationMs: 0, validate: isRefreshResponse },
  );
  const data = result.data;
  if (
    signal.aborted ||
    !data ||
    data.postId !== initial.postId ||
    data.state.postHeight !== initial.state.postHeight
  )
    return;
  const fresh = data.state;
  setState((current) => {
    if (current !== initial.state) return current;
    if (current.postHeight !== "tiny" && current.postHeight !== "cta") {
      if (
        fresh.postHeight !== current.postHeight ||
        fresh.subreddit.id !== current.subreddit.id ||
        fresh.authenticated !== current.authenticated ||
        fresh.subreddit.isNsfw !== current.subreddit.isNsfw
      )
        return current;
      const { detailsPending, ...goal } = current;
      return {
        ...goal,
        goal: current.goal ?? fresh.goal,
        completedTime: fresh.completedTime,
        user: fresh.user,
        canViewStatistics: fresh.canViewStatistics,
        moderatorInstallPromoEligible: fresh.moderatorInstallPromoEligible,
        subreddit: {
          ...fresh.subreddit,
          name: current.subreddit.name,
          subscribers:
            fresh.subreddit.subscribers || current.subreddit.subscribers,
        },
      };
    }
    if (!("display" in current.subreddit)) return current;
    const count = fresh.subreddit.subscribers;
    if (current.postHeight === "tiny") {
      if (fresh.postHeight !== "tiny") return current;
      return {
        ...current,
        ...(!current.ctaActivity && fresh.ctaActivity
          ? { ctaActivity: fresh.ctaActivity }
          : {}),
        subreddit:
          count && fresh.subreddit.growth
            ? {
                name: current.subreddit.name,
                subscribers: count,
                growth: fresh.subreddit.growth,
              }
            : current.subreddit,
      };
    }
    if (fresh.postHeight !== "cta") return current;
    return {
      ...current,
      ...(!current.ctaActivity && fresh.ctaActivity
        ? { ctaActivity: fresh.ctaActivity }
        : {}),
      subreddit: {
        ...current.subreddit,
        subscribers:
          current.subreddit.subscribers ?? (count && count > 0 ? count : null),
      },
    };
  });
}
