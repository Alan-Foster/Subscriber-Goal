import { telemetry } from "@devvit/analytics/server/reddit";
import type { Request } from "express";
import {
  createGoalJourneyDetails,
  journeyIdHeader,
} from "../../shared/goalJourneyAnalytics";
import type { SubGoalState } from "../../shared/types/api";
import { logDiagnostic } from "../../shared/diagnostics";

export function getRequestJourneyId(req: Request): string | undefined {
  const value =
    typeof req.header === "function"
      ? req.header(journeyIdHeader)?.trim()
      : undefined;
  return value ? value : undefined;
}

/** Longest a Join response waits for Journey reporting. */
const journeyReportTimeoutMs = 1500;

// The service received these and chose not to record them, so nothing is wrong.
const expectedDenials: readonly string[] = [
  "JOURNEY_RECEIPT_DENIED_DUPLICATE",
  "JOURNEY_RECEIPT_DENIED_PLAYTEST",
  "JOURNEY_RECEIPT_DENIED_DISABLED",
  "JOURNEY_RECEIPT_DENIED_NOT_ALLOWLISTED",
];

type JourneyPhase = "subscribe_result" | "end_journey";

/** Sends one event. Logs its failure or refusal, and never rejects. */
async function sendJourneyEvent(
  phase: JourneyPhase,
  send: () => Promise<{ receipt: { status: string } }>,
): Promise<void> {
  try {
    const { status } = (await send()).receipt;
    if (status === "JOURNEY_RECEIPT_VALID") return;
    if (expectedDenials.includes(status)) {
      logDiagnostic("info", "journey_event_skipped", {
        workflow: "journey_analytics",
        phase,
        reason: status,
      });
      return;
    }
    logDiagnostic("warn", "journey_event_failed", {
      workflow: "journey_analytics",
      phase,
      reason: status,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "journey_event_failed",
      { workflow: "journey_analytics", phase, reason: "request_failed" },
      error,
    );
  }
}

/**
 * Reports an accepted Join to Journeys before the response is sent, because
 * the Devvit docs don't promise that work continues after it. Waits at most
 * `journeyReportTimeoutMs` and never fails the Join. Returns true once
 * reporting was attempted, so the browser doesn't send the same events again.
 */
export async function recordServerSubscribeSuccess(
  journeyId: string | undefined,
  state: SubGoalState,
): Promise<boolean> {
  if (!journeyId) return false;

  const hasFollowupCta =
    (state.postHeight !== "tiny" &&
      state.postHeight !== "cta" &&
      state.moderatorInstallPromoEligible) ||
    (state.afterSubscribeAction !== undefined &&
      state.afterSubscribeAction.type !== "disabled");
  const event = {
    journeyId,
    action: "subscribe_succeeded",
    actionDetails: createGoalJourneyDetails(
      {
        goalSize: state.postHeight,
        entryState: "unsubscribed",
        hasFollowupCta,
      },
      { result: "success" },
    ),
  };

  let timedOut = false;
  let phase: JourneyPhase = "subscribe_result";
  const report = async (): Promise<void> => {
    await sendJourneyEvent(phase, () =>
      hasFollowupCta
        ? telemetry.journeyProgress({ ...event, progress: 0.5 })
        : telemetry.journeyInteraction(event),
    );
    if (hasFollowupCta || timedOut) return;
    phase = "end_journey";
    await sendJourneyEvent(phase, () =>
      telemetry.endJourney({ journeyId, complete: true }),
    );
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      logDiagnostic("warn", "journey_event_failed", {
        workflow: "journey_analytics",
        phase,
        reason: "timeout",
      });
      resolve();
    }, journeyReportTimeoutMs);
  });
  await Promise.race([report(), timeout]);
  clearTimeout(timer);
  return true;
}
