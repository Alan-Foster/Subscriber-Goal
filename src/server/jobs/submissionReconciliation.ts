import { logDiagnostic } from "../../shared/diagnostics";
import type { SubGoalLanguage } from "../../shared/subGoalPostI18n";
import {
  SubscriberGoalCreationOutcomeUnknownError,
  submissionReconciliationDelayMs,
  type GoalPost,
} from "../core/subscriberGoalCreationModel";
import type { RedditClient } from "../types";
import { getJobRetry } from "./backoff";

const submissionReconciliationListingLimit = 100;
// Bounds the per-post marker reads within one 30-second request.
export const submissionMarkerScanBudgetMs = 10_000;
type PersistOperation = (fields: Record<string, string>) => Promise<void>;

// Invoked by the parent workflow while it holds the creation operation lock.
export async function reconcileAmbiguousSubmissionUnderLock({
  reddit,
  persist,
  canStart,
  raw,
  language,
  nowMs,
}: {
  reddit: RedditClient;
  persist: PersistOperation;
  canStart: (() => boolean) | undefined;
  raw: Record<string, string>;
  language: SubGoalLanguage;
  nowMs: number;
}): Promise<{
  post: GoalPost;
  reservation: SubmissionReconciliationReservation;
}> {
  const marker = raw.submissionMarker;
  const expectedSubredditName = raw.subredditName;
  const expectedSubredditId = raw.subredditId;
  const attempts = Math.max(0, Number(raw.reconciliationAttempts) || 0);
  const throwUnknown = (
    status: "pending" | "exhausted",
    nextAt?: number,
  ): never => {
    throw new SubscriberGoalCreationOutcomeUnknownError(language, {
      status,
      attempts,
      ...(nextAt === undefined ? {} : { nextAt }),
    });
  };
  if (!marker || !expectedSubredditName || !expectedSubredditId) {
    if (raw.reconciliationStatus !== "exhausted") {
      // Without a marker and subreddit no scan can ever identify the post.
      logDiagnostic("warn", "goal_creation_reconciliation_exhausted", {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation",
        attempts,
        reason: "missing_marker",
      });
    }
    await exhaustUnverifiableSubmission(persist, attempts, nowMs);
    return throwUnknown("exhausted");
  }
  if (raw.reconciliationStatus === "exhausted") {
    return throwUnknown("exhausted");
  }
  const nextAt = await getSubmissionReconciliationDueAt(
    persist,
    raw,
    attempts,
    nowMs,
  );
  if (nowMs < nextAt || (canStart && !canStart())) {
    return throwUnknown("pending", nextAt);
  }
  const reservation = await reserveSubmissionReconciliation(
    persist,
    language,
    attempts,
    nowMs,
  );
  let match: GoalPost | undefined;
  try {
    match = await findSubmissionMarkerMatch({
      reddit,
      marker,
      expectedSubredditName,
      expectedSubredditId,
      canStart,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_submission_reconciliation_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation",
        subredditName: expectedSubredditName,
      },
      error,
    );
  }
  // A match is logged as adopted by the caller, once its post ID is saved.
  if (match) return { post: match, reservation };
  logReconciliationOutcome(expectedSubredditName, reservation);

  throw new SubscriberGoalCreationOutcomeUnknownError(language, {
    status: reservation.status,
    attempts: reservation.attempts,
    ...(reservation.nextAt === undefined ? {} : { nextAt: reservation.nextAt }),
  });
}

function logReconciliationOutcome(
  subredditName: string,
  reservation: SubmissionReconciliationReservation,
): void {
  const context = {
    workflow: "create_subscriber_goal",
    phase: "submission_reconciliation",
    subredditName,
    attempts: reservation.attempts,
  };
  if (reservation.status === "exhausted") {
    logDiagnostic("warn", "goal_creation_reconciliation_exhausted", context);
  } else {
    logDiagnostic("info", "goal_creation_reconciliation_pending", {
      ...context,
      ...(reservation.nextAt === undefined
        ? {}
        : { nextAt: new Date(reservation.nextAt).toISOString() }),
    });
  }
}

async function exhaustUnverifiableSubmission(
  persist: PersistOperation,
  attempts: number,
  nowMs: number,
): Promise<void> {
  try {
    await persist({
      reconciliationStatus: "exhausted",
      reconciliationAttempts: String(attempts),
      reconciliationNextAt: "",
      reconciliationCompletedAt: String(nowMs),
      updatedAt: String(Date.now()),
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_legacy_reconciliation_persistence_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "legacy_submission_reconciliation",
      },
      error,
    );
  }
}

async function getSubmissionReconciliationDueAt(
  persist: PersistOperation,
  raw: Record<string, string>,
  attempts: number,
  nowMs: number,
): Promise<number> {
  const persistedNextAt = Number(raw.reconciliationNextAt);
  if (!Number.isFinite(persistedNextAt) || persistedNextAt <= 0) {
    const submissionStartedAt = Number(raw.updatedAt);
    const nextAt =
      (Number.isFinite(submissionStartedAt) && submissionStartedAt > 0
        ? submissionStartedAt
        : nowMs) + submissionReconciliationDelayMs[0];
    if (nowMs < nextAt) {
      try {
        await persist({
          reconciliationStatus: "pending",
          reconciliationAttempts: String(attempts),
          reconciliationStartedAt:
            raw.reconciliationStartedAt || String(submissionStartedAt || nowMs),
          reconciliationNextAt: String(nextAt),
          updatedAt: String(Date.now()),
        });
      } catch (error) {
        logDiagnostic(
          "warn",
          "goal_creation_reconciliation_schedule_persistence_failed",
          {
            workflow: "create_subscriber_goal",
            phase: "submission_reconciliation_schedule",
          },
          error,
        );
      }
    }
    return nextAt;
  }
  return persistedNextAt;
}

async function reserveSubmissionReconciliation(
  persist: PersistOperation,
  language: SubGoalLanguage | undefined,
  attempts: number,
  nowMs: number,
): Promise<SubmissionReconciliationReservation> {
  const reservation = createSubmissionReconciliationReservation(
    attempts + 1,
    nowMs,
  );
  try {
    await persist({
      reconciliationStatus: reservation.status,
      reconciliationAttempts: String(reservation.attempts),
      reconciliationNextAt: String(reservation.nextAt ?? ""),
      ...(reservation.status === "exhausted"
        ? { reconciliationCompletedAt: String(nowMs) }
        : {}),
      updatedAt: String(Date.now()),
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_reconciliation_reservation_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation_reservation",
        reconciliationAttempts: reservation.attempts,
      },
      error,
    );
    const safeNextAt =
      reservation.nextAt ?? nowMs + submissionReconciliationDelayMs[0];
    throw new SubscriberGoalCreationOutcomeUnknownError(language, {
      status: "pending",
      attempts: reservation.attempts,
      nextAt: safeNextAt,
    });
  }
  return reservation;
}

type SubmissionReconciliationReservation = {
  status: "pending" | "exhausted";
  attempts: number;
  nextAt?: number;
};

function createSubmissionReconciliationReservation(
  attempts: number,
  nowMs: number,
): SubmissionReconciliationReservation {
  // The first delay is the wait before any scan has run.
  const retry = getJobRetry(
    { delaysMs: submissionReconciliationDelayMs },
    attempts + 1,
  );
  return retry.exhausted
    ? { status: "exhausted", attempts }
    : { status: "pending", attempts, nextAt: nowMs + retry.delayMs };
}

async function findSubmissionMarkerMatch({
  reddit,
  marker,
  expectedSubredditName,
  expectedSubredditId,
  canStart,
}: {
  reddit: RedditClient;
  marker: string;
  expectedSubredditName: string;
  expectedSubredditId: string;
  canStart: (() => boolean) | undefined;
}): Promise<GoalPost | undefined> {
  const scanDeadlineMs = Date.now() + submissionMarkerScanBudgetMs;
  const posts = await reddit
    .getNewPosts({
      subredditName: expectedSubredditName,
      limit: submissionReconciliationListingLimit,
      pageSize: submissionReconciliationListingLimit,
    })
    .all();
  const matches: typeof posts = [];
  // #396: the caller reserved this attempt only after `canStart` allowed it.
  // Read at least one marker before a deadline may stop the scan, so a
  // reserved attempt (possibly the last) is never spent without scanning.
  let markersRead = 0;
  for (const [index, post] of posts.entries()) {
    if (
      markersRead > 0 &&
      (Date.now() >= scanDeadlineMs || (canStart && !canStart()))
    ) {
      // An unfinished scan proves nothing: the operation stays pending and the
      // next attempt scans the newest posts again.
      logDiagnostic("info", "goal_creation_submission_scan_deferred", {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation",
        subredditName: expectedSubredditName,
        scanned: index,
        remaining: posts.length - index,
        reason: "budget_exhausted",
      });
      return undefined;
    }
    if (
      post.subredditId !== expectedSubredditId ||
      post.subredditName.toLowerCase() !== expectedSubredditName.toLowerCase()
    ) {
      continue;
    }
    markersRead += 1;
    const postData = await reddit.getPostData(post.id);
    if (postData?.submissionMarker === marker) matches.push(post);
  }
  if (matches.length > 1) {
    // Several posts carry this operation's marker. Adopting either could register
    // the wrong one, so the operation stays unresolved and both are named.
    logDiagnostic("warn", "goal_creation_submission_ambiguous", {
      workflow: "create_subscriber_goal",
      phase: "submission_reconciliation",
      subredditName: expectedSubredditName,
      matches: matches.length,
      // The listing holds at most 100 posts; the first five are enough to act.
      postIds: matches
        .slice(0, 5)
        .map((post) => post.id)
        .join(","),
    });
  }
  if (
    matches.length === 0 &&
    posts.length >= submissionReconciliationListingLimit
  ) {
    // #445 (10.02): only the newest posts are listed, so a full listing with no
    // match can't tell an older post apart from no post at all.
    logDiagnostic("info", "goal_creation_submission_scan_limited", {
      workflow: "create_subscriber_goal",
      phase: "submission_reconciliation",
      subredditName: expectedSubredditName,
      scanned: posts.length,
      reason: "listing_limit",
    });
  }
  return matches.length === 1 ? matches[0] : undefined;
}
