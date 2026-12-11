// An erasure is a handful of keyed reads and writes. It stops if it runs past
// this budget; the lookup indexes are deleted last, so the next submission
// finds the user again and finishes the erasure (#357).
export const subscriberErasureBudgetMs = 5_000;

// Named reserves inside that one deadline (#382). A step starts only while
// its reserve is left, so a slow step cannot eat into the steps after it.
// The docs give no per-command latency; these are sized, not measured.
/** Time kept after the order sweep for the keyed steps that follow it. */
export const subscriberErasureFinishReserveMs = 1_000;
/** One order-sweep page: an hScan, two hMGet reads and a transaction. */
export const recentOrderPageReserveMs = 750;
/** One per-post recent-subscriber transaction attempt. */
export const recentPostStepReserveMs = 250;
/** The final index deletes, kept after the per-post recent cleanup. */
export const subscriberErasureIndexReserveMs = 250;

export class SubscriberErasureTimeoutError extends Error {
  constructor(readonly phase: string) {
    super("subscriber_erasure_timed_out");
    this.name = "SubscriberErasureTimeoutError";
  }
}

export function assertSubscriberErasureTime(
  deadlineMs: number,
  phase: string,
  reserveMs = 0,
): void {
  if (Date.now() + reserveMs >= deadlineMs)
    throw new SubscriberErasureTimeoutError(phase);
}
