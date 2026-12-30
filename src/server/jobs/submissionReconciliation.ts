import { logDiagnostic } from "../../shared/diagnostics";
import type { SubGoalLanguage } from "../../shared/subGoalPostI18n";
import {
  SubscriberGoalCreationOutcomeUnknownError,
  submissionReconciliationDelayMs,
  type GoalPost,
  type SubmissionReconciliationOutcome,
} from "../core/subscriberGoalCreationModel";
import type { RedditClient } from "../types";
import { getJobRetry } from "./backoff";

const submissionReconciliationListingLimit = 100;
const submissionReconciliationMaxPagesPerSweep = 6;
const submissionStartedAtClockSkewMs = 5 * 60 * 1000;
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

function savedReconciliationOutcome(
  reason: string | undefined,
): SubmissionReconciliationOutcome {
  if (reason === "not_found_complete") return "not_found_complete";
  if (reason === "ambiguous_matches") return "ambiguous";
  return "incomplete";
}

function scanReconciliationOutcome(
  scan: Exclude<MarkerScanResult, { status: "matched" | "ambiguous" }>,
): SubmissionReconciliationOutcome {
  return scan.status === "not_found" && !scan.hitListingLimit
    ? "not_found_complete"
    : "incomplete";
}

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
    outcome?: SubmissionReconciliationOutcome,
  ): never => {
    throw new SubscriberGoalCreationOutcomeUnknownError(language, {
      status,
      attempts,
      ...(nextAt === undefined ? {} : { nextAt }),
      ...(outcome === undefined ? {} : { outcome }),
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
    return throwUnknown("exhausted", undefined, "incomplete");
  }
  if (raw.reconciliationStatus === "exhausted") {
    return throwUnknown(
      "exhausted",
      undefined,
      savedReconciliationOutcome(raw.reconciliationReason),
    );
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
  const startedAtRaw = Number(raw.startedAt || raw.reconciliationStartedAt);
  const minCreatedAtMs =
    Number.isFinite(startedAtRaw) && startedAtRaw > 0
      ? startedAtRaw - submissionStartedAtClockSkewMs
      : undefined;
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
      minCreatedAtMs,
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
      outcome: "ambiguous",
      ...(reservation.nextAt === undefined
        ? {}
        : { nextAt: reservation.nextAt }),
    });
  }
  const outcome = scanReconciliationOutcome(scan);
  await persistScanCursor(
    persist,
    scan.status === "deferred" ? scan.nextAfter : "",
    scan.status === "deferred" ? scan.pagesScanned : 0,
    reservation.status === "exhausted" ? outcome : undefined,
  );
  logReconciliationOutcome(expectedSubredditName, reservation);

  throw new SubscriberGoalCreationOutcomeUnknownError(language, {
    status: reservation.status,
    attempts: reservation.attempts,
    outcome,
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
  exhaustedOutcome?: SubmissionReconciliationOutcome,
): Promise<void> {
  try {
    await persist({
      reconciliationScanAfter: after,
      reconciliationScanPages: String(pagesScanned),
      ...(exhaustedOutcome ? { reconciliationReason: exhaustedOutcome } : {}),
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

function isPostOlderThanCutoff(
  post: { createdAt?: unknown },
  minCreatedAtMs: number | undefined,
): boolean {
  if (minCreatedAtMs === undefined) return false;
  const createdAtMs =
    post.createdAt instanceof Date ? post.createdAt.getTime() : NaN;
  return Number.isFinite(createdAtMs) && createdAtMs < minCreatedAtMs;
}

function isPostInExpectedSubreddit(
  post: { subredditId: string; subredditName: string },
  expectedSubredditId: string,
  expectedSubredditName: string,
): boolean {
  return (
    post.subredditId === expectedSubredditId &&
    post.subredditName.toLowerCase() === expectedSubredditName.toLowerCase()
  );
}

async function readPostMarker(
  reddit: RedditClient,
  postId: `t3_${string}`,
  expectedSubredditName: string,
  resumeAfter: string,
): Promise<{ ok: true; marker: unknown } | { ok: false }> {
  try {
    const postData = await reddit.getPostData(postId);
    return { ok: true, marker: postData?.submissionMarker };
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_submission_reconciliation_failed",
      {
        workflow: "create_subscriber_goal",
        phase: "submission_reconciliation",
        subredditName: expectedSubredditName,
        postId,
        resumeAfter: resumeAfter || "start",
        reason: "incomplete_read",
      },
      error,
    );
    return { ok: false };
  }
}

async function scanListingPage({
  reddit,
  marker,
  expectedSubredditName,
  expectedSubredditId,
  canStart,
  scanDeadlineMs,
  after,
  stopAtPostId,
  minCreatedAtMs,
  stopAtCutoff,
  pagesScanned,
  markersReadRef,
}: {
  reddit: RedditClient;
  marker: string;
  expectedSubredditName: string;
  expectedSubredditId: string;
  canStart: (() => boolean) | undefined;
  scanDeadlineMs: number;
  after: string | undefined;
  stopAtPostId: string | undefined;
  minCreatedAtMs: number | undefined;
  stopAtCutoff: boolean;
  pagesScanned: number;
  markersReadRef: { count: number };
}): Promise<
  | { status: "matched"; post: GoalPost }
  | { status: "ambiguous"; postIds: string[] }
  | {
      status: "deferred";
      nextAfter: string;
      pagesScanned: number;
      reason: "budget_exhausted" | "incomplete_read";
    }
  | {
      status: "page_done";
      postsCount: number;
      lastPostId: string | undefined;
      reachedCutoff: boolean;
    }
> {
  const posts = await reddit
    .getNewPosts({
      subredditName: expectedSubredditName,
      ...(after ? { after } : {}),
      limit: submissionReconciliationListingLimit,
      pageSize: submissionReconciliationListingLimit,
    })
    .all();
  const matches: typeof posts = [];
  let lastInspectedPostId = after ?? "";
  let reachedCutoff = false;
  for (const [index, post] of posts.entries()) {
    if (stopAtPostId && post.id === stopAtPostId) {
      reachedCutoff = true;
      break;
    }
    if (isPostOlderThanCutoff(post, minCreatedAtMs)) {
      reachedCutoff = true;
      if (stopAtCutoff) break;
    }
    const budgetExhausted =
      Date.now() >= scanDeadlineMs || (canStart !== undefined && !canStart());
    // If we already found a match, recheck the page to detect ambiguity.
    const resumeAfter =
      matches.length > 0 ? (after ?? "") : lastInspectedPostId;
    if (markersReadRef.count > 0 && budgetExhausted) {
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
      !isPostInExpectedSubreddit(
        post,
        expectedSubredditId,
        expectedSubredditName,
      )
    ) {
      lastInspectedPostId = post.id;
      continue;
    }
    markersReadRef.count += 1;

    const read = await readPostMarker(
      reddit,
      post.id,
      expectedSubredditName,
      resumeAfter,
    );
    if (!read.ok) {
      return {
        status: "deferred",
        nextAfter: resumeAfter,
        pagesScanned,
        reason: "incomplete_read",
      };
    }
    if (read.marker === marker) matches.push(post);
    lastInspectedPostId = post.id;
  }
  if (matches.length > 1) {
    const postIds = matches.slice(0, 5).map((post) => post.id);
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
  return {
    status: "page_done",
    postsCount: posts.length,
    lastPostId: posts[posts.length - 1]?.id,
    reachedCutoff,
  };
}

async function findSubmissionMarkerMatch({
  reddit,
  marker,
  expectedSubredditName,
  expectedSubredditId,
  canStart,
  after,
  pagesScanned,
  minCreatedAtMs,
}: {
  reddit: RedditClient;
  marker: string;
  expectedSubredditName: string;
  expectedSubredditId: string;
  canStart: (() => boolean) | undefined;
  after: string | undefined;
  pagesScanned: number;
  minCreatedAtMs: number | undefined;
}): Promise<MarkerScanResult> {
  const scanStartMs = Date.now();
  const scanDeadlineMs = scanStartMs + submissionMarkerScanBudgetMs;
  const markersReadRef = { count: 0 };

  // #208: when resuming past page 1, check the newest page first with at most
  // half the scan budget (stopping at `after` or `minCreatedAtMs`) so a delayed
  // or un-filtered post is found quickly without starving the older-page scan
  // when Reddit reads are slow.
  if (after) {
    const newestPageDeadlineMs =
      scanStartMs + Math.floor(submissionMarkerScanBudgetMs / 2);
    const newest = await scanListingPage({
      reddit,
      marker,
      expectedSubredditName,
      expectedSubredditId,
      canStart,
      scanDeadlineMs: newestPageDeadlineMs,
      after: undefined,
      stopAtPostId: after,
      minCreatedAtMs,
      stopAtCutoff: true,
      pagesScanned,
      markersReadRef,
    });
    if (newest.status === "matched" || newest.status === "ambiguous") {
      return newest;
    }
    if (newest.status === "deferred" && newest.reason === "incomplete_read") {
      return {
        status: "deferred",
        nextAfter: after,
        pagesScanned,
        reason: newest.reason,
      };
    }
    if (Date.now() >= scanDeadlineMs || (canStart && !canStart())) {
      return {
        status: "deferred",
        nextAfter: after,
        pagesScanned,
        reason: "budget_exhausted",
      };
    }
  }

  const page = await scanListingPage({
    reddit,
    marker,
    expectedSubredditName,
    expectedSubredditId,
    canStart,
    scanDeadlineMs,
    after,
    stopAtPostId: undefined,
    minCreatedAtMs,
    stopAtCutoff: Boolean(after),
    pagesScanned,
    markersReadRef,
  });
  if (page.status !== "page_done") return page;

  const nextPagesScanned = pagesScanned + 1;
  if (
    !page.reachedCutoff &&
    page.postsCount >= submissionReconciliationListingLimit &&
    page.lastPostId
  ) {
    // #445 (10.02) & #208: a full listing with no match can't rule out an older
    // post; log the page limit and advance the cursor so the next pass resumes
    // past this page (until maxPagesPerSweep resets to the top).
    logDiagnostic("info", "goal_creation_submission_scan_limited", {
      workflow: "create_subscriber_goal",
      phase: "submission_reconciliation",
      subredditName: expectedSubredditName,
      scanned: page.postsCount,
      pagesScanned: nextPagesScanned,
      resumeAfter:
        nextPagesScanned < submissionReconciliationMaxPagesPerSweep
          ? page.lastPostId
          : "start",
      reason: "listing_limit",
    });
    if (nextPagesScanned < submissionReconciliationMaxPagesPerSweep) {
      return {
        status: "deferred",
        nextAfter: page.lastPostId,
        pagesScanned: nextPagesScanned,
        reason: "page_limit",
      };
    }
    return {
      status: "not_found",
      scanned: page.postsCount,
      hitListingLimit: true,
    };
  }
  return {
    status: "not_found",
    scanned: page.postsCount,
    hitListingLimit: false,
  };
}
