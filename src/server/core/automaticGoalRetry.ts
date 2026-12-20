import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import { getJobBackoffDelay } from "../jobs/backoff";
import type { RedditClient, RedisClient } from "../types";

export const automaticGoalPrerequisiteRetriesKey =
  "automatic_goal_prerequisite_retries_v1";

export const automaticGoalPrerequisiteMaxAgeMs = 48 * 60 * 60 * 1000;
export const automaticGoalRetryGenerationsKey =
  "automatic_goal_retry_generations_v1";
const prerequisiteBackoff = { baseMs: 5 * 60_000, maxMs: 60 * 60_000 };

const causeField = (operationId: string): string => operationId + ":cause";
const mixedCause = "mixed";

// Uncertain prerequisites have capped backoff, separate from submission attempts.
// With a `cause`, the window also records whether every deferral had that cause.
// A window that started before causes were recorded counts as mixed.
export async function nextAutomaticGoalPrerequisiteRetry(
  redis: RedisClient,
  operationId: string,
  nowMs: number,
  scheduledAt?: number,
  cause?: string,
): Promise<{
  attempts: number;
  retryAt: number | null;
  singleCause?: boolean;
}> {
  const firstField = operationId + ":firstDeferredAt";
  const previous = Number(
    await redis.hGet(automaticGoalPrerequisiteRetriesKey, operationId),
  );
  const rawFirst = await redis.hGet(
    automaticGoalPrerequisiteRetriesKey,
    firstField,
  );
  const previousFirst =
    rawFirst !== undefined && Number.isFinite(Number(rawFirst))
      ? Number(rawFirst)
      : nowMs;
  // Error retries never schedule past their deadline. An older queued wait
  // can still have a failure window left over from before waits cleared it.
  const followedWait =
    scheduledAt !== undefined &&
    scheduledAt > previousFirst + automaticGoalPrerequisiteMaxAgeMs;
  const first = followedWait ? nowMs : previousFirst;
  const attempts =
    (followedWait || !Number.isFinite(previous) ? 0 : Math.max(0, previous)) +
    1;
  const startsWindow = rawFirst === undefined || followedWait;
  const singleCause =
    cause !== undefined &&
    (startsWindow ||
      (await redis.hGet(
        automaticGoalPrerequisiteRetriesKey,
        causeField(operationId),
      )) === cause);
  await redis.hSet(automaticGoalPrerequisiteRetriesKey, {
    [operationId]: String(attempts),
    [firstField]: String(first),
    ...(cause === undefined
      ? {}
      : { [causeField(operationId)]: singleCause ? cause : mixedCause }),
  });
  const deadline = first + automaticGoalPrerequisiteMaxAgeMs;
  return {
    attempts,
    ...(cause === undefined ? {} : { singleCause }),
    retryAt:
      nowMs >= deadline
        ? null
        : Math.min(
            deadline,
            nowMs + getJobBackoffDelay(prerequisiteBackoff, attempts),
          ),
  };
}

/** The prerequisite-retry fields one operation owns. */
export const automaticGoalPrerequisiteRetryFields = (
  operationId: string,
): string[] => [
  operationId,
  operationId + ":firstDeferredAt",
  causeField(operationId),
];

export async function resetAutomaticGoalPrerequisiteRetry(
  redis: RedisClient,
  operationId: string,
): Promise<void> {
  await redis.hDel(
    automaticGoalPrerequisiteRetriesKey,
    automaticGoalPrerequisiteRetryFields(operationId),
  );
}

/**
 * The hash writes a re-arm makes. Both the client and a transaction fit, so a
 * caller can queue a re-arm in the same MULTI as its own state (R-S7-04).
 */
export type AutomaticGoalHashWriter = {
  hSet(key: string, fields: Record<string, string>): Promise<unknown>;
  hDel(key: string, fields: string[]): Promise<unknown>;
};

export type AutomaticGoalRearmWrite = (
  writer: AutomaticGoalHashWriter,
) => Promise<void>;

// Reads the current generation; the returned write advances it by one.
export async function prepareAutomaticGoalRetryGeneration(
  redis: RedisClient,
  operationId: string,
): Promise<AutomaticGoalRearmWrite> {
  const generation =
    Number(await redis.hGet(automaticGoalRetryGenerationsKey, operationId)) ||
    0;
  return async (writer) => {
    await writer.hSet(automaticGoalRetryGenerationsKey, {
      [operationId]: String(generation + 1),
    });
    await writer.hDel(
      automaticGoalPrerequisiteRetriesKey,
      automaticGoalPrerequisiteRetryFields(operationId),
    );
  };
}

// Called only for an actual lifecycle re-arm while the community lease is held.
export async function beginAutomaticGoalRetryGeneration(
  redis: RedisClient,
  operationId: string,
): Promise<void> {
  const write = await prepareAutomaticGoalRetryGeneration(redis, operationId);
  await write(redis);
}

export function isAutomaticGoalPrerequisiteError(error: unknown): boolean {
  return (
    error instanceof Error &&
    [
      "AutomaticGoalPrerequisiteError",
      "SubscriberGoalPermissionVerificationError",
      "SubscriberGoalModeratorPermissionError",
      "SubscriberGoalCreationInProgressError",
    ].includes(error.name)
  );
}

export class AutomaticGoalPrerequisiteError extends Error {
  constructor(cause: unknown) {
    super("Automatic goal prerequisites could not be verified.", { cause });
    this.name = "AutomaticGoalPrerequisiteError";
  }
}

// Lifecycle callers hold the community mutation lease, just like creation.
// Only restart lookup; the ambiguous status and original marker stay intact.
export async function rearmAutomaticGoalReconciliation(
  redis: RedisClient,
  operationId: string,
  nowMs: number,
  restartPrerequisites = false,
): Promise<boolean> {
  const write = await prepareAutomaticGoalReconciliationRearm(
    redis,
    operationId,
    nowMs,
    restartPrerequisites,
  );
  if (!write) return false;
  await write(redis);
  return true;
}

// Undefined when the operation can't be re-armed. Otherwise the returned
// write restarts reconciliation (it writes nothing when already pending).
export async function prepareAutomaticGoalReconciliationRearm(
  redis: RedisClient,
  operationId: string,
  nowMs: number,
  restartPrerequisites = false,
): Promise<AutomaticGoalRearmWrite | undefined> {
  const key = `subscriber_goal_creation_v1:${operationId}`;
  const raw = await redis.hGetAll(key);
  if (
    (raw.status !== "submitting" && raw.status !== "submission_unknown") ||
    !raw.submissionMarker ||
    !raw.subredditId ||
    !raw.subredditName
  )
    return undefined;
  if (raw.reconciliationStatus !== "exhausted" && !restartPrerequisites)
    return () => Promise.resolve();
  const advanceGeneration = await prepareAutomaticGoalRetryGeneration(
    redis,
    operationId,
  );
  return async (writer) => {
    await advanceGeneration(writer);
    await writer.hSet(key, {
      reconciliationStatus: "pending",
      reconciliationAttempts: "0",
      reconciliationNextAt: String(nowMs),
      reconciliationCompletedAt: "",
    });
  };
}

// Reserve delivery before Modmail: a lost response must not send a second
// notice when an upgrade re-arms the same operation.
export async function notifyAutomaticGoalExhausted({
  reddit,
  redis,
  operationId,
  unresolved,
  language,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  operationId: string;
  unresolved: boolean;
  language?: unknown;
}): Promise<void> {
  try {
    const generation = await redis.hGet(
      automaticGoalRetryGenerationsKey,
      operationId,
    );
    // Generation zero keeps compatibility with reservations written before generations.
    const key =
      `automatic_goal_exhaustion_notices_v1:${operationId}` +
      (generation ? `:${generation}` : "");
    const subreddit = await reddit.getCurrentSubreddit();
    const token = crypto.randomUUID();
    await redis.set(key, token, { nx: true });
    if ((await redis.get(key)) !== token) return;
    await reddit.modMail.createModNotification({
      subredditId: subreddit.id,
      subject: translate(
        language ?? subreddit.language,
        "outbound.automaticGoal.exhaustedSubject",
      ),
      bodyMarkdown: translate(
        language ?? subreddit.language,
        unresolved
          ? "outbound.automaticGoal.unresolvedBody"
          : "outbound.automaticGoal.exhaustedBody",
        { operationId },
      ),
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "automatic_goal_exhaustion_notification_failed",
      {
        workflow: "automatic_goal_creation",
        phase: "exhaustion_notification",
        operationId,
      },
      error,
    );
  }
}
