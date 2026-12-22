import { createContext } from "react";
import type { InitResponse } from "../../../shared/types/api";
import {
  createStatisticsEventId,
  statisticsRequestHeaders,
} from "../../analytics/statisticsAnalytics";
import { requestJsonWithRetry } from "../../utils/fetchWithRetry";
import { markInitEnd, markInitStart } from "../../utils/startupPerformance";
import { isWideViewport } from "../useWideViewport";
import { isInitResponse } from "./stateValidation";

function initHeaders(eventId: string) {
  const display =
    typeof window.matchMedia === "function"
      ? isWideViewport()
        ? "wide"
        : "button-only"
      : undefined;
  return {
    ...statisticsRequestHeaders(eventId),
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

export async function requestInit(eventId: string, signal: AbortSignal) {
  const headers = initHeaders(eventId);
  markInitStart();
  const result = await requestJsonWithRetry<InitResponse>(
    "/api/init",
    { signal, headers },
    { ...initRetryOptions, validate: isInitResponse },
  );
  if (!result.aborted && !result.error) markInitEnd();
  return result;
}

// One handoff per React root. Never share a response across posts or viewers.
export function startInitialRequest() {
  const eventId = createStatisticsEventId();
  const controller = new AbortController();
  let response: ReturnType<typeof requestInit> | undefined = requestInit(
    eventId,
    controller.signal,
  );
  // Observe rejection immediately, even when React has not committed yet.
  // The original promise still rejects for the normal loading error handler.
  void response.catch(() => {
    // diagnostic-allow-silent: useSubGoalLoading reports the original rejection.
  });

  let attached = false;
  return {
    eventId,
    attach() {
      if (!response) return undefined;
      attached = true;
      return {
        response,
        release() {
          attached = false;
          // Strict Mode reattaches effects synchronously before this microtask.
          void Promise.resolve().then(() => {
            if (!attached) {
              controller.abort();
              response = undefined;
            }
          });
        },
      };
    },
  };
}

export const InitialRequestContext = createContext<ReturnType<
  typeof startInitialRequest
> | null>(null);
