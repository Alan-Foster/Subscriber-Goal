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
const submissionReconciliationMaxPagesPerSweep = 10;
// Bounds the per-post marker reads within one 30-second request.
export const submissionMarkerScanBudgetMs = 10_000;
type PersistOperation = (fields: Record<string, string>) => Promise<void>;

type MarkerScanResult =
  | { status: "matched"; post: GoalPost }
  | { status: "ambiguous"; postIds: string[] }
  | {
      status: "deferred";
      nextAfter: string;
      pagesScanned: number;
      reason: "budget_exhausted" | "page_limit" | "incomplete_read";
    }
  | { status: "not_found"; scanned: number; hitListingLimit: boolean };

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
  const initialAfter = raw.reconciliationScanAfter || undefined;
  const initialPages = Math.max(0, Number(raw.reconciliationScanPages) || 0);
  let scan: MarkerScanResult;
  try {
    scan = await findSubmissionMarkerMatch({
      reddit,
      marker,
      expectedSubredditName,
      expectedSubredditId,
      canStart,
      after: initialAfter,
      pagesScanned: initialPages,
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
    scan = {
      status: "deferred",
      nextAfter: initialAfter ?? "",
      pagesScanned: initialPages,
      reason: "incomplete_read",
    };
  }
  // A match is logged as adopted by the caller, once its post ID is saved.
  if (scan.status === "matched") return { post: scan.post, reservation };
  if (scan.status === "ambiguous") {
    await persistAmbiguousSubmission(persist, scan.postIds);
    logReconciliationOutcome(expectedSubredditName, reservation);
    throw new SubscriberGoalCreationOutcomeUnknownError(language, {
      status: reservation.status,
      attempts: reservation.attempts,
      ...(reservation.nextAt === undefined
        ? {}
        : { nextAt: reservation.nextAt }),
    });
  }
  await persistScanCursor(
    persist,
    scan.status === "deferred" ? scan.nextAfter : "",
    scan.status === "deferred" ? scan.pagesScanned : 0,
  );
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

async function persistScanCursor(
  persist: PersistOperation,
  after: string,
  pagesScanned: number,
): Promise<void> {
  try {
    await persist({
      reconciliationScanAfter: after,
      reconciliationScanPages: String(pagesScanned),
      updatedAt: String(Date.now()),
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_reconciliation_cursor_persistence_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation",
        resumeAfter: after || "start",
        pagesScanned,
      },
      error,
    );
  }
}

async function persistAmbiguousSubmission(
  persist: PersistOperation,
  postIds: string[],
): Promise<void> {
  try {
    await persist({
      reconciliationReason: "ambiguous_matches",
      reconciliationMatchPostIds: postIds.join(","),
      reconciliationScanAfter: "",
      reconciliationScanPages: "0",
      updatedAt: String(Date.now()),
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_reconciliation_ambiguity_persistence_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation",
        postIds: postIds.join(","),
      },
      error,
    );
  }
}

async function findSubmissionMarkerMatch({
  reddit,
  marker,
  expectedSubredditName,
  expectedSubredditId,
  canStart,
  after,
  pagesScanned,
}: {
  reddit: RedditClient;
  marker: string;
  expectedSubredditName: string;
  expectedSubredditId: string;
  canStart: (() => boolean) | undefined;
  after: string | undefined;
  pagesScanned: number;
}): Promise<MarkerScanResult> {
  const scanDeadlineMs = Date.now() + submissionMarkerScanBudgetMs;
  const posts = await reddit
    .getNewPosts({
      subredditName: expectedSubredditName,
      ...(after ? { after } : {}),
      limit: submissionReconciliationListingLimit,
      pageSize: submissionReconciliationListingLimit,
    })
    .all();
  const matches: typeof posts = [];
  // #396: the caller reserved this attempt only after `canStart` allowed it.
  // Read at least one marker before a deadline may stop the scan, so a
  // reserved attempt (possibly the last) is never spent without scanning.
  let markersRead = 0;
  let lastInspectedPostId = after ?? "";
  for (const [index, post] of posts.entries()) {
    if (
      markersRead > 0 &&
      (Date.now() >= scanDeadlineMs || (canStart && !canStart()))
    ) {
      // If a match was already seen on this page, keep the page start cursor so
      // the next pass still sees it while verifying the rest of the page.
      const resumeAfter =
        matches.length > 0 ? (after ?? "") : lastInspectedPostId;
      logDiagnostic("info", "goal_creation_submission_scan_deferred", {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation",
        subredditName: expectedSubredditName,
        scanned: index,
        remaining: posts.length - index,
        resumeAfter: resumeAfter || "start",
        pagesScanned,
        reason: "budget_exhausted",
      });
      return {
        status: "deferred",
        nextAfter: resumeAfter,
        pagesScanned,
        reason: "budget_exhausted",
      };
    }
    if (
      post.subredditId !== expectedSubredditId ||
      post.subredditName.toLowerCase() !== expectedSubredditName.toLowerCase()
    ) {
      lastInspectedPostId = post.id;
      continue;
    }
    markersRead += 1;
    let postData: Awaited<ReturnType<RedditClient["getPostData"]>>;
    try {
      postData = await reddit.getPostData(post.id);
    } catch (error) {
      const resumeAfter =
        matches.length > 0 ? (after ?? "") : lastInspectedPostId;
      logDiagnostic(
        "warn",
        "goal_creation_submission_reconciliation_failed",
        {
          workflow: "create_subscriber_goal",
          phase: "submission_reconciliation",
          subredditName: expectedSubredditName,
          postId: post.id,
          resumeAfter: resumeAfter || "start",
          reason: "incomplete_read",
        },
        error,
      );
      return {
        status: "deferred",
        nextAfter: resumeAfter,
        pagesScanned,
        reason: "incomplete_read",
      };
    }
    if (postData?.submissionMarker === marker) matches.push(post);
    lastInspectedPostId = post.id;
  }
  if (matches.length > 1) {
    const postIds = matches.slice(0, 5).map((post) => post.id);
    // Several posts carry this operation's marker. Adopting either could register
    // the wrong one, so the operation stays unresolved and both are named.
    logDiagnostic("warn", "goal_creation_submission_ambiguous", {
      workflow: "create_subscriber_goal",
      phase: "submission_reconciliation",
      subredditName: expectedSubredditName,
      matches: matches.length,
      postIds: postIds.join(","),
    });
    return { status: "ambiguous", postIds };
  }
  if (matches.length === 1) {
    return { status: "matched", post: matches[0]! };
  }
  const nextPagesScanned = pagesScanned + 1;
  if (posts.length >= submissionReconciliationListingLimit) {
    const nextAfter = posts[posts.length - 1]!.id;
    // #445 (10.02) & #208: a full listing with no match can't rule out an older
    // post; log the page limit and advance the cursor so the next pass resumes
    // past this page (until maxPagesPerSweep resets to the top).
    logDiagnostic("info", "goal_creation_submission_scan_limited", {
      workflow: "create_subscriber_goal",
      phase: "submission_reconciliation",
      subredditName: expectedSubredditName,
      scanned: posts.length,
      pagesScanned: nextPagesScanned,
      resumeAfter:
        nextPagesScanned < submissionReconciliationMaxPagesPerSweep
          ? nextAfter
          : "start",
      reason: "listing_limit",
    });
    if (nextPagesScanned < submissionReconciliationMaxPagesPerSweep) {
      return {
        status: "deferred",
        nextAfter,
        pagesScanned: nextPagesScanned,
        reason: "page_limit",
      };
    }
    return {
      status: "not_found",
      scanned: posts.length,
      hitListingLimit: true,
    };
  }
  return { status: "not_found", scanned: posts.length, hitListingLimit: false };
}
