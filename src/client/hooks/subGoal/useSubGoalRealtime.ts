import { connectRealtime, disconnectRealtime } from "@devvit/web/client";
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { RealtimeMessage, SubGoalState } from "../../../shared/types/api";
import { logDiagnostic } from "../../../shared/diagnostics";

const subscriberUpdatesChannel = "subscriber_updates";

export function useSubGoalRealtime(
  postHeight: SubGoalState["postHeight"] | undefined,
  announceSubscriber: (
    username: string | null,
    subscriberCount: number,
  ) => void,
  setState: Dispatch<SetStateAction<SubGoalState | null>>,
): void {
  const realtimeConnectedRef = useRef(false);

  const handleRealtimeMessage = useCallback(
    (data: unknown) => {
      const message = data as Partial<RealtimeMessage>;
      if (
        !message ||
        message.type !== "sub" ||
        typeof message.newSubscriberCount !== "number"
      ) {
        return;
      }
      const { newSubscriberCount, subscriberCountReadAtMs } = message;
      if (!Number.isSafeInteger(newSubscriberCount) || newSubscriberCount < 0) {
        return;
      }
      if (
        subscriberCountReadAtMs !== undefined &&
        (!Number.isSafeInteger(subscriberCountReadAtMs) ||
          subscriberCountReadAtMs < 0)
      ) {
        return;
      }
      const recentSubscriber =
        typeof message.recentSubscriber === "string" &&
        message.recentSubscriber.length > 0
          ? message.recentSubscriber
          : null;
      announceSubscriber(recentSubscriber, newSubscriberCount);
      // Legacy events can announce a join. The regular refresh supplies their count.
      if (subscriberCountReadAtMs === undefined) return;
      setState((prev) => {
        if (!prev || prev.postHeight === "tiny" || prev.postHeight === "cta") {
          return prev;
        }
        // Counts can fall when members leave. Equal read times have no known order.
        if (
          subscriberCountReadAtMs <=
          (prev.subreddit.subscriberCountReadAtMs ?? -1)
        ) {
          return prev;
        }
        const completedTime =
          prev.goal && newSubscriberCount >= prev.goal
            ? (prev.completedTime ?? Date.now())
            : prev.completedTime;
        return {
          ...prev,
          completedTime,
          recentSubscriber,
          subreddit: {
            ...prev.subreddit,
            subscribers: newSubscriberCount,
            subscriberCountReadAtMs,
          },
        };
      });
    },
    [announceSubscriber, setState],
  );

  useEffect(() => {
    if (
      !postHeight ||
      postHeight === "tiny" ||
      postHeight === "cta" ||
      realtimeConnectedRef.current
    ) {
      return;
    }
    realtimeConnectedRef.current = true;

    try {
      connectRealtime({
        channel: subscriberUpdatesChannel,
        onMessage: handleRealtimeMessage,
      });

      return () => {
        try {
          disconnectRealtime(subscriberUpdatesChannel);
        } catch (error) {
          logDiagnostic(
            "warn",
            "realtime_disconnect_failed",
            { workflow: "realtime", phase: "disconnect" },
            error,
          );
        } finally {
          realtimeConnectedRef.current = false;
        }
      };
    } catch (error) {
      realtimeConnectedRef.current = false;
      logDiagnostic(
        "error",
        "realtime_connection_failed",
        { workflow: "realtime", phase: "connect" },
        error,
      );
    }
  }, [handleRealtimeMessage, postHeight]);
}
