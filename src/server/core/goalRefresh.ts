import { logDiagnostic } from "../../shared/diagnostics";
import { checkCompletionStatus, getSubGoalData } from "../data/subGoalData";
import { getAppSettings } from "../settings";
import { isLinkId, type LinkId, type RedisClient } from "../types";
import type { CronActionOutcome } from "../utils/cronRun";
import { getJobRetry } from "../jobs/backoff";
import {
  getCanonicalGoalPointer,
  saveCanonicalGoalPointer,
} from "../data/highlightManagement";
import { subscriberGoalPostRegistryKey } from "../data/subscriberGoalPostRegistry";
import {
  classifyPostLookupError,
  retireSubscriberGoalPost,
} from "./postRetirement";
import {
  withCommunityGoalMutationLease,
  CommunityGoalMutationInProgressError,
  type CommunityGoalMutationLease,
} from "./communityGoalMutation";
import { createSubscriberGoal } from "./createSubscriberGoal";
import { ensureExistingSubscriberGoalHighlighted } from "./highlightReconciliation";
import {
  prepareRefresh,
  stillCurrent,
  refreshAgeMs,
  type RefreshInput,
  type RefreshSnapshot,
} from "./goalRefreshEligibility";
import {
  budgetedCreationStepBlocker,
  goalCreationFinishReserveMs,
  submissionReconciliationDelayMs,
  SubscriberGoalCreationInProgressError,
  SubscriberGoalCreationOutcomeUnknownError,
} from "./subscriberGoalCreationModel";
import {
  goalRefreshKey,
  copyRefreshJoin,
  verifyRefreshMarker,
} from "../data/goalRefresh";
import { getPostAvailability } from "../utils/postStatus";

const maxRefreshAttempts = 12;
const maxRefreshSubmissionRetries = 1;
const freshDeleteReserveMs = goalCreationFinishReserveMs + 5000;
const skip = (reason: string): CronActionOutcome => ({
  status: "skipped",
  reason,
});
type Run = RefreshInput & { lease: CommunityGoalMutationLease };

function effectiveMaxRefreshAttempts(state: Record<string, string>): number {
  return Number(state.submissionRetries ?? 0) > 0
    ? maxRefreshAttempts + submissionReconciliationDelayMs.length + 1
    : maxRefreshAttempts;
}

function refreshOperationId(sourceId: LinkId, submissionRetries: number) {
  return submissionRetries > 0
    ? "refresh-v1:" + sourceId + ":r" + submissionRetries
    : "refresh-v1:" + sourceId;
}

async function recordBudgetDeferral(
  redis: RedisClient,
  id: LinkId,
  state: Record<string, string>,
  deadlineMs: number,
): Promise<CronActionOutcome> {
  const nowMs = Date.now();
  const deferrals = Number(state.budgetDeferrals ?? 0) + 1;
  const firstSeenAt =
    state.firstBudgetDeferredAt ?? new Date(nowMs).toISOString();
  const storedPhase = await redis.hGet(goalRefreshKey, "phase");
  const phase = storedPhase ?? state.phase ?? "unknown";
  await redis.hSet(goalRefreshKey, {
    budgetDeferrals: String(deferrals),
    firstBudgetDeferredAt: firstSeenAt,
  });
  logDiagnostic("warn", "goal_refresh_budget_deferred", {
    workflow: "goal_refresh",
    postId: id,
    phase,
    deferrals,
    firstSeenAt,
    remainingMs: Math.max(0, deadlineMs - nowMs),
  });
  return skip("budget");
}

export async function runGoalRefresh(
  input: RefreshInput,
): Promise<CronActionOutcome> {
  try {
    return await dispatchRefresh(input);
  } catch (error) {
    logDiagnostic(
      "error",
      "goal_refresh_dispatch_failed",
      { workflow: "goal_refresh" },
      error,
    );
    throw error;
  }
}
async function dispatchRefresh(
  input: RefreshInput,
): Promise<CronActionOutcome> {
  const { redis } = input;
  const handoff = await readHandoff(redis);
  if (handoff.exhausted) return skip("repair_required");
  const pending = handoff.source;
  const hasInvalidSource = pending !== undefined && !isLinkId(pending);
  const hasPartialHandoff =
    hasInvalidSource || (!pending && Object.keys(handoff).length > 0);
  if (Date.now() + 4000 >= input.deadlineMs) {
    return pending && isLinkId(pending)
      ? recordBudgetDeferral(redis, pending, handoff, input.deadlineMs)
      : skip("budget");
  }
  const resolved = await resolveDispatchTarget(
    input,
    pending,
    hasPartialHandoff,
  );
  if ("skipReason" in resolved) return skip(resolved.skipReason);
  const targetSource = resolved.targetSource;
  try {
    return await withCommunityGoalMutationLease(
      redis,
      (lease) => advance({ ...input, lease }, targetSource),
      undefined,
      undefined,
      "goal_refresh",
    );
  } catch (error) {
    if (error instanceof CommunityGoalMutationInProgressError) {
      logDiagnostic("info", "goal_refresh_deferred", {
        workflow: "goal_refresh",
        ...(targetSource ? { postId: targetSource } : {}),
        reason: "busy",
      });
      return skip("busy");
    }
    throw error;
  }
}

async function resolveDispatchTarget(
  input: RefreshInput,
  pending: string | undefined,
  hasPartialHandoff: boolean,
): Promise<{ targetSource: LinkId | undefined } | { skipReason: string }> {
  const { redis } = input;
  if (hasPartialHandoff) return { targetSource: undefined };
  if (!pending && !(await input.enabled())) return { skipReason: "disabled" };
  const source =
    pending ?? (await getCanonicalGoalPointer(redis))?.canonicalPostId;
  if (!source || !isLinkId(source)) return { skipReason: "no_active_goal" };
  if (!pending) {
    const created = await redis.zScore(subscriberGoalPostRegistryKey, source);
    if (created !== undefined && Date.now() - created <= refreshAgeMs)
      return { skipReason: "not_due" };
    if (Date.now() + freshDeleteReserveMs >= input.deadlineMs)
      return { skipReason: "budget" };
  }
  return { targetSource: source };
}

function readSnapshot(state: Record<string, string>, id: LinkId) {
  if (
    !state.snapshot ||
    !["attempted", "confirmed", "verified"].includes(state.phase ?? "")
  )
    throw new Error("Invalid Refresh handoff");
  // Retry and deferral counters are written with String(number). Reject
  // malformed values before they can bypass caps or defer recovery indefinitely.
  for (const value of [
    state.attempts,
    state.next,
    state.submissionRetries,
    state.budgetDeferrals,
  ]) {
    if (
      value !== undefined &&
      (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))
    )
      throw new Error("Invalid Refresh retry metadata");
  }
  if (Number(state.submissionRetries ?? 0) > maxRefreshSubmissionRetries)
    throw new Error("Invalid Refresh submission retry count");
  if (Number(state.attempts ?? 0) >= effectiveMaxRefreshAttempts(state))
    throw new Error("Invalid Refresh retry count");
  const snapshot = JSON.parse(state.snapshot) as RefreshSnapshot;
  if (
    snapshot.sourceId !== id ||
    !Number.isSafeInteger(snapshot.settings.goal) ||
    snapshot.settings.goal <= 0 ||
    !snapshot.title ||
    !snapshot.settings.subredditDisplayName ||
    snapshot.settings.completedTime !== 0
  )
    throw new Error("Invalid Refresh snapshot");
  return snapshot;
}
async function advance(
  run: Run,
  id: LinkId | undefined,
): Promise<CronActionOutcome> {
  const state = await readHandoff(run.redis);
  return continueHandoff(run, id, state);
}
async function readHandoff(redis: RedisClient) {
  if ((await redis.hLen(goalRefreshKey)) === 0) return {};
  const state: Record<string, string> = {};
  const fields = [
    "source",
    "snapshot",
    "phase",
    "exhausted",
    "attempts",
    "firstFailedAt",
    "next",
    "ack",
    "replacement",
    "marker",
    "started",
    "copied",
    "submissionRetries",
    "budgetDeferrals",
    "firstBudgetDeferredAt",
  ];
  await Promise.all(
    fields.map(async (field) => {
      const value = await redis.hGet(goalRefreshKey, field);
      if (value !== undefined) state[field] = value;
    }),
  );
  return state;
}
async function continueHandoff(
  run: Run,
  id: LinkId | undefined,
  state: Record<string, string>,
): Promise<CronActionOutcome> {
  const { redis, lease } = run;
  if (state.exhausted) return skip("repair_required");
  if (
    (!state.source && Object.keys(state).length) ||
    (state.source !== undefined && !isLinkId(state.source))
  ) {
    const reason = state.source ? "invalid_source" : "incomplete_record";
    const error = new Error(
      state.source ? "Invalid Refresh source" : "Incomplete Refresh record",
    );
    await redis.hSet(goalRefreshKey, { exhausted: "yes" });
    logDiagnostic(
      "error",
      "goal_refresh_invalid_state",
      {
        workflow: "goal_refresh",
        reason,
        fields: Object.keys(state).sort().join(","),
      },
      error,
    );
    throw error;
  }
  if (!id) return skip("no_active_goal");
  if (state.source && state.source !== id) return skip("source_changed");
  let snapshot: RefreshSnapshot;
  if (state.source) {
    try {
      snapshot = readSnapshot(state, id);
      if (Number(state.next) > Date.now()) return skip("retry_pending");
    } catch (error) {
      await redis.hSet(goalRefreshKey, { exhausted: "yes" });
      logDiagnostic(
        "error",
        "goal_refresh_invalid_state",
        { workflow: "goal_refresh", postId: id },
        error,
      );
      throw error;
    }
  } else {
    const prepared = await prepareRefresh(run, id);
    if (!prepared) return skip("protected_or_unverified");
    snapshot = prepared.snapshot;
    if (
      !(await stillCurrent(run, snapshot)) ||
      Date.now() + freshDeleteReserveMs >= run.deadlineMs
    )
      return skip("changed_or_budget");
    if ((await redis.get(lease.key)) !== lease.token) return skip("lost_lease");
    await redis.hSet(goalRefreshKey, {
      source: id,
      snapshot: JSON.stringify(snapshot),
      phase: "attempted",
      started: String(Date.now()),
    });
    try {
      await prepared.post.delete();
      await redis.hSet(goalRefreshKey, { ack: "yes" });
      state.ack = "yes";
    } catch (error) {
      logDiagnostic(
        "warn",
        "goal_refresh_delete_unconfirmed",
        { workflow: "goal_refresh", postId: id },
        error,
      );
    }
  }
  return resumeReplacement(run, id, state, snapshot);
}

async function resumeReplacement(
  run: Run,
  id: LinkId,
  state: Record<string, string>,
  snapshot: RefreshSnapshot,
): Promise<CronActionOutcome> {
  const { redis, lease } = run;
  try {
    if (!state.phase || state.phase === "attempted") {
      if (!(await confirmed(run, id, state.ack === "yes")))
        throw new Error("Refresh deletion unconfirmed");
      await redis.hSet(goalRefreshKey, { phase: "confirmed" });
    }
    if ((await redis.get(lease.key)) !== lease.token)
      throw new Error("Refresh lease lost");
    // A scheduled run can reach this point with less time than the creation
    // reserve. Yield without spending a retry or issuing a submission, and
    // record a counted warning so repeated deferrals after deletion are visible.
    if (
      !state.replacement &&
      budgetedCreationStepBlocker({ requestDeadlineMs: run.deadlineMs })
    )
      return recordBudgetDeferral(redis, id, state, run.deadlineMs);
    if (state.phase === "verified" && !state.replacement)
      throw new Error("Verified Refresh missing its replacement");
    const replacement = state.replacement ?? (await replace(run, snapshot));
    if (!isLinkId(replacement) || replacement === id)
      throw new Error("Invalid replacement");
    if (state.phase !== "verified")
      await finish(run, id, replacement, snapshot);
    // Once verified, moderator changes to the new post are authoritative.
    // A retry after a lost cleanup acknowledgement may only retire the source.
    await retireSubscriberGoalPost(redis, id, "goal_refresh");
    await redis.del(
      "subscriber_goal_creation_v1:refresh-v1:" + id,
      "subscriber_goal_creation_v1:refresh-v1:" + id + ":r1",
      goalRefreshKey,
    );
    return {
      status: "acted",
      detail: "replaced " + id + " with " + replacement,
    };
  } catch (error) {
    if (
      error instanceof SubscriberGoalCreationInProgressError &&
      budgetedCreationStepBlocker({ requestDeadlineMs: run.deadlineMs })
    ) {
      if ((await redis.hGet(goalRefreshKey, "source")) === id) {
        const nowMs = Date.now();
        const deferrals = Number(state.budgetDeferrals ?? 0) + 1;
        const firstSeenAt =
          state.firstBudgetDeferredAt ?? new Date(nowMs).toISOString();
        const storedPhase = await redis.hGet(goalRefreshKey, "phase");
        const phase = storedPhase ?? state.phase ?? "unknown";
        await redis.hSet(goalRefreshKey, {
          budgetDeferrals: String(deferrals),
          firstBudgetDeferredAt: firstSeenAt,
        });
        logDiagnostic("warn", "goal_refresh_budget_deferred", {
          workflow: "goal_refresh",
          postId: id,
          phase,
          deferrals,
          firstSeenAt,
          remainingMs: Math.max(0, run.deadlineMs - nowMs),
        });
        return skip("budget");
      }
      logDiagnostic("info", "goal_refresh_deferred", {
        workflow: "goal_refresh",
        postId: id,
        reason: "budget",
      });
      return skip("budget");
    }
    // A lost response to the final DEL must not recreate an orphan retry record.
    if ((await redis.hGet(goalRefreshKey, "source")) === id)
      await recordFailure(redis, id, state, error);
    throw error;
  }
}

async function recordFailure(
  redis: RedisClient,
  id: LinkId,
  state: Record<string, string>,
  error: unknown,
) {
  const nowMs = Date.now();
  const attempts = Number(state.attempts ?? 0) + 1;
  const firstSeenAt = state.firstFailedAt ?? new Date(nowMs).toISOString();
  const submissionRetries = Number(state.submissionRetries ?? 0);
  const [currentPhase, currentReplacement] = await Promise.all([
    redis.hGet(goalRefreshKey, "phase"),
    redis.hGet(goalRefreshKey, "replacement"),
  ]);
  const phase = currentPhase ?? state.phase ?? "unknown";
  const replacement = currentReplacement ?? state.replacement;
  if (
    error instanceof SubscriberGoalCreationOutcomeUnknownError &&
    error.reconciliationStatus === "exhausted" &&
    error.reconciliationOutcome === "not_found_complete" &&
    submissionRetries < maxRefreshSubmissionRetries
  ) {
    const nextSubmissionRetries = submissionRetries + 1;
    const nextAtMs = nowMs + 60000;
    await redis.hDel(goalRefreshKey, ["marker"]);
    await redis.hSet(goalRefreshKey, {
      attempts: String(attempts),
      firstFailedAt: firstSeenAt,
      submissionRetries: String(nextSubmissionRetries),
      next: String(nextAtMs),
    });
    logDiagnostic(
      "warn",
      "goal_refresh_submission_retry_reset",
      {
        workflow: "goal_refresh",
        postId: id,
        phase,
        attempts,
        firstSeenAt,
        submissionRetries: nextSubmissionRetries,
        nextAt: new Date(nextAtMs).toISOString(),
      },
      error,
    );
    return;
  }
  const retry = getJobRetry(
    {
      baseMs: 60000,
      maxMs: 3600000,
      maxAttempts: effectiveMaxRefreshAttempts(state),
    },
    attempts,
  );
  const reconciliationExhausted =
    error instanceof SubscriberGoalCreationOutcomeUnknownError &&
    error.reconciliationStatus === "exhausted";
  const exhausted = retry.exhausted || reconciliationExhausted;
  let nextAtMs = retry.exhausted ? nowMs : nowMs + retry.delayMs;
  if (
    !exhausted &&
    error instanceof SubscriberGoalCreationOutcomeUnknownError &&
    error.reconciliationNextAt !== undefined &&
    Number.isFinite(error.reconciliationNextAt) &&
    error.reconciliationNextAt > nextAtMs
  ) {
    nextAtMs = error.reconciliationNextAt;
  }
  await redis.hSet(goalRefreshKey, {
    attempts: String(attempts),
    firstFailedAt: firstSeenAt,
    ...(exhausted ? { exhausted: "yes" } : { next: String(nextAtMs) }),
  });
  if (exhausted) {
    logDiagnostic(
      "error",
      "goal_refresh_exhausted",
      {
        workflow: "goal_refresh",
        postId: id,
        phase,
        attempts,
        firstSeenAt,
        ...(replacement ? { replacement } : {}),
      },
      error,
    );
  } else {
    logDiagnostic(
      "warn",
      "goal_refresh_retry_scheduled",
      {
        workflow: "goal_refresh",
        postId: id,
        phase,
        attempts,
        firstSeenAt,
        nextAt: new Date(nextAtMs).toISOString(),
        ...(replacement ? { replacement } : {}),
      },
      error,
    );
  }
}

async function confirmed({ reddit }: Run, id: LinkId, ack: boolean) {
  try {
    const source = await reddit.getPostById(id);
    if (!source) {
      logDiagnostic("warn", "goal_refresh_source_lookup", {
        workflow: "goal_refresh",
        postId: id,
        lookupOutcome: "empty",
      });
      return false;
    }
    return source.id === id && source.removedByCategory === "deleted";
  } catch (error) {
    const status = classifyPostLookupError(error, id).status;
    logDiagnostic(
      "warn",
      "goal_refresh_source_lookup",
      { workflow: "goal_refresh", postId: id, lookupOutcome: status },
      error,
    );
    return ack && status === "missing";
  }
}

async function replace(run: Run, snapshot: RefreshSnapshot) {
  const { reddit, redis, lease } = run;
  const { settings, sourceId } = snapshot;
  const storedRetries = await redis.hGet(goalRefreshKey, "submissionRetries");
  const submissionRetries = storedRetries ? Number(storedRetries) : 0;
  const operationId = refreshOperationId(sourceId, submissionRetries);
  const marker = await redis.hGet(goalRefreshKey, "marker");
  const operationKey = "subscriber_goal_creation_v1:" + operationId;
  const sub = await reddit.getCurrentSubreddit();
  if (sub.id !== snapshot.subredditId)
    throw new Error("Refresh subreddit changed");
  const pointer = await getCanonicalGoalPointer(redis);
  if (!marker && pointer && pointer.canonicalPostId !== sourceId)
    throw new Error("A different goal became active");
  if (marker && !(await redis.hGet(operationKey, "status"))) {
    await redis.hSet(operationKey, {
      status: "submission_unknown",
      submissionMarker: marker,
      subredditId: sub.id,
      subredditName: sub.name,
      reconciliationStatus: "pending",
      reconciliationAttempts: "0",
      reconciliationStartedAt:
        (await redis.hGet(goalRefreshKey, "started")) ?? String(Date.now()),
      reconciliationNextAt: String(Date.now()),
    });
  }
  const result = await createSubscriberGoal({
    reddit,
    redis,
    appSettings: getAppSettings(),
    options: {
      title: snapshot.title,
      goal: settings.goal,
      subredditDisplayName: settings.subredditDisplayName!,
      crosspost: false,
      colorTheme: settings.colorTheme,
      postHeight: settings.postHeight,
      language: settings.language,
      autoCreateNextGoal: settings.autoCreateNextGoal,
      ...(settings.headerText ? { headerText: settings.headerText } : {}),
      afterSubscribeAction: settings.afterSubscribeAction,
      ...(settings.afterSubscribePreset
        ? { afterSubscribePreset: settings.afterSubscribePreset }
        : {}),
      operationId,
      mutationLease: lease,
      requestDeadlineMs: run.deadlineMs,
      refresh: { sourceId, flairId: snapshot.flairId, auto: snapshot.auto },
    },
  });
  if (result.outcome !== "created")
    throw new Error("Refresh replacement unavailable");
  await redis.hSet(goalRefreshKey, { replacement: result.post.id });
  return result.post.id;
}

async function finish(
  run: Run,
  id: LinkId,
  replacement: LinkId,
  snapshot: RefreshSnapshot,
) {
  const { redis, reddit, lease } = run;
  const pointer = await getCanonicalGoalPointer(redis);
  if (
    pointer &&
    pointer.canonicalPostId !== id &&
    pointer.canonicalPostId !== replacement
  )
    throw new Error("Moderator changed the active goal during recovery");
  const post = await reddit.getPostById(replacement);
  if (post.id !== replacement || getPostAvailability(post).status !== "active")
    throw new Error("Refresh clone no longer active");
  await verifyRefreshMarker(redis, reddit, replacement);
  const data = await getSubGoalData(redis, replacement);
  const appUsername = (await reddit.getAppUser())?.username
    ?.trim()
    .toLowerCase();
  const postAuthor = post.authorName?.trim().toLowerCase();
  if (
    data.goal !== snapshot.settings.goal ||
    post.title !== snapshot.title ||
    post.subredditId !== snapshot.subredditId ||
    !appUsername ||
    !postAuthor ||
    postAuthor !== appUsername
  )
    throw new Error("Unverified Refresh replacement");
  await copyRefreshJoin(redis, id, replacement);
  if (!(await post.isHighlighted())) {
    const result = await ensureExistingSubscriberGoalHighlighted({
      reddit,
      redis,
      mutationLease: lease,
      reconciliationContext: "repair",
      allowDuringRefresh: true,
    });
    if (result.postId !== replacement || !result.selectedVerifiedHighlighted)
      throw new Error("Refresh pin pending");
  }
  if (
    !data.completedTime &&
    (await reddit.getCurrentSubreddit()).numberOfSubscribers >= data.goal
  ) {
    await checkCompletionStatus(reddit, redis, replacement, {
      mutationLease: lease,
    });
  }
  await saveCanonicalGoalPointer(redis, {
    canonicalPostId: replacement,
    reconciledAt: Date.now(),
  });
  await redis.hSet(goalRefreshKey, { phase: "verified" });
}
