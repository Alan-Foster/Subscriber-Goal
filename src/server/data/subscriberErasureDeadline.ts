// An erasure is a handful of keyed reads and writes. It stops if it runs past
// this budget; the lookup indexes are deleted last, so the next submission
// finds the user again and finishes the erasure (#357).
export const subscriberErasureBudgetMs = 5_000;

export class SubscriberErasureTimeoutError extends Error {
  constructor(readonly phase: string) {
    super("subscriber_erasure_timed_out");
    this.name = "SubscriberErasureTimeoutError";
  }
}

export function assertSubscriberErasureTime(
  deadlineMs: number,
  phase: string,
): void {
  if (Date.now() >= deadlineMs) throw new SubscriberErasureTimeoutError(phase);
}
