import { useCallback, useState, type SetStateAction } from "react";
import { prohibitedContentMessage } from "../../shared/contentPolicy";
import { getSubGoalPostMessages } from "../../shared/subGoalPostI18n";
import type { SubGoalState } from "../../shared/types/api";
import { useSubGoalLoading } from "./subGoal/useSubGoalLoading";
import { useSubGoalNotices } from "./subGoal/useSubGoalNotices";
import { useSubGoalRealtime } from "./subGoal/useSubGoalRealtime";
import { useSubGoalRefresh } from "./subGoal/useSubGoalRefresh";
import { useSubGoalSubscription } from "./subGoal/useSubGoalSubscription";

export { isSubGoalState } from "./subGoal/stateValidation";
export {
  reconcileSubscriptionStatus,
  requestSubscribeJson,
} from "./subGoal/subscriptionRequests";

export const useSubGoal = () => {
  const [state, setGoalState] = useState<SubGoalState | null>(null);
  const setState = useCallback(
    (update: SetStateAction<SubGoalState | null>) => {
      setGoalState((current) =>
        keepNewestSubscriberCount(
          current,
          typeof update === "function" ? update(current) : update,
        ),
      );
    },
    [],
  );
  const [error, setError] = useState<string | null>(null);
  const prohibited = error === prohibitedContentMessage;
  const messages = getSubGoalPostMessages(state?.language);
  const { notice, showNotice, announceSubscriber } = useSubGoalNotices(
    state,
    messages,
  );
  const { submitting, subscribe } = useSubGoalSubscription({
    language: state?.language,
    uncertainToast: messages.subscribeUncertainToast,
    setState,
    setError,
  });
  const { loading, retryInit } = useSubGoalLoading({
    state,
    setState,
    setError,
    prohibited,
    loadError: messages.loadError,
  });
  useSubGoalRealtime(state?.postHeight, announceSubscriber, setState);
  const refresh = useSubGoalRefresh({
    postHeight: state?.postHeight,
    language: state?.language,
    loadError: messages.loadError,
    setState,
    setError,
  });

  return {
    state,
    loading,
    retryInit,
    submitting,
    error,
    refresh,
    subscribe,
    setError,
    notice,
    showNotice,
    prohibited,
  } as const;
};

// Refresh and join responses can finish after a newer realtime observation.
function keepNewestSubscriberCount(
  current: SubGoalState | null,
  next: SubGoalState | null,
): SubGoalState | null {
  if (
    !current ||
    !next ||
    current.postHeight === "tiny" ||
    current.postHeight === "cta" ||
    next.postHeight === "tiny" ||
    next.postHeight === "cta"
  ) {
    return next;
  }
  const currentReadAt = current.subreddit.subscriberCountReadAtMs;
  const nextReadAt = next.subreddit.subscriberCountReadAtMs;
  // A count without a read time is the server's stored fallback (#436), so a
  // count that was actually read stays.
  if (
    next.subreddit.id !== current.subreddit.id ||
    currentReadAt === undefined ||
    (nextReadAt !== undefined && currentReadAt <= nextReadAt)
  ) {
    return next;
  }
  return {
    ...next,
    subreddit: {
      ...next.subreddit,
      subscribers: current.subreddit.subscribers,
      subscriberCountReadAtMs: currentReadAt,
    },
  };
}
