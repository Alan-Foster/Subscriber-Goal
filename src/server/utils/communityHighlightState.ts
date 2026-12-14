import type { HighlightLabelType, HighlightedPostInfo } from "@devvit/reddit";
import { logDiagnostic } from "../../shared/diagnostics";
import type { LinkId, RedditClient } from "../types";
import { deadlineFrom, remainingMs } from "./timeBudget";
import { withTimeout } from "./redditUtils";

export const communityHighlightLimit = 6;

export const rollbackReserveMs = 2_000;

export const budgetError = "Community Highlight verification ran out of time.";

export type HighlightFailureCategory =
  | "permission"
  | "post_state"
  | "capacity"
  | "write"
  | "verification"
  | "cleanup"
  | "rollback"
  | "concurrency";

export type HighlightIssue = {
  category: HighlightFailureCategory;
  message: string;
  postId?: LinkId;
};

export type HighlightResult = {
  status: "highlighted" | "not_highlighted";
  selectedPostId: LinkId;
  verifiedHighlighted: boolean;
  selectedPosition?: number;
  failureCategory?: HighlightFailureCategory;
  errorMessage?: string;
  issues: HighlightIssue[];
  capacityOutcome:
    | "not_needed"
    | "slot_available"
    | "managed_slot_freed"
    | "blocked"
    | "concurrent_change";
  cleanupOutcome: "not_needed" | "completed" | "failed";
  removedManagedHighlightIds: LinkId[];
  preservedHighlightIds: LinkId[];
  rollbackOutcome: "not_needed" | "restored" | "expired" | "failed";
};

export type HighlightVerificationOptions = {
  maxWaitMs: number;
  intervalMs: number;
  deadlineMs?: number;
  boundReads?: boolean;
};

export type HighlightablePost = {
  id: LinkId;
  archived?: boolean;
  locked?: boolean;
  highlight: (options?: {
    highlightUntil?: Date;
    highlightLabelType?: HighlightLabelType;
  }) => Promise<void>;
  unhighlight?: () => Promise<void>;
  isHighlighted?: () => Promise<boolean>;
};

export type HighlightableSubreddit = {
  name: string;
  getHighlightedPosts: () => Promise<HighlightedPostInfo[]>;
};

export type RemovedHighlight = {
  info: HighlightedPostInfo;
  post: HighlightablePost;
};

export type TimedHighlightOptions = HighlightVerificationOptions & {
  budget: { deadlineMs: number; snapshot: HighlightedPostInfo[] };
};

export function canContinue(
  options: TimedHighlightOptions,
  reserveMs = 0,
): boolean {
  return remainingMs(options.budget.deadlineMs, reserveMs) > 0;
}

export function requireTime(options: TimedHighlightOptions): void {
  if (!canContinue(options)) throw new Error(budgetError);
}

export async function readSnapshot(
  subreddit: HighlightableSubreddit,
  options: TimedHighlightOptions,
): Promise<HighlightedPostInfo[]> {
  if (canContinue(options)) {
    options.budget.snapshot = await readWithBudget(
      subreddit.getHighlightedPosts(),
      options,
    );
  }
  return options.budget.snapshot;
}

function readWithBudget<T>(
  read: Promise<T>,
  options: TimedHighlightOptions,
  reserveMs = 0,
): Promise<T> {
  return options.boundReads
    ? withTimeout(
        read,
        remainingMs(options.budget.deadlineMs, reserveMs),
        budgetError,
      )
    : read;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function idsOf(snapshot: HighlightedPostInfo[]): LinkId[] {
  return snapshot.map(({ postId }) => postId);
}

export function resultWithIssues(
  result: Omit<HighlightResult, "failureCategory" | "errorMessage">,
): HighlightResult {
  const firstIssue = result.issues[0];
  return {
    ...result,
    ...(firstIssue
      ? {
          failureCategory: firstIssue.category,
          errorMessage: result.issues.map(({ message }) => message).join(" "),
        }
      : {}),
  };
}

export async function pollForState(
  subreddit: HighlightableSubreddit,
  post: HighlightablePost,
  expectedHighlighted: boolean,
  options: TimedHighlightOptions,
  reserveMs = 0,
): Promise<{
  matches: boolean;
  listed: boolean;
  snapshot: HighlightedPostInfo[];
  errorMessage?: string;
}> {
  if (typeof post.isHighlighted !== "function") {
    const snapshot = await readSnapshot(subreddit, options);
    return {
      matches: false,
      listed: snapshot.some(({ postId }) => postId === post.id),
      snapshot,
      errorMessage:
        "Reddit did not provide post.isHighlighted(), so the Community Highlight state could not be independently verified.",
    };
  }
  const waitDeadline = deadlineFrom(Date.now(), options.maxWaitMs);
  let lastError: string | undefined;
  while (canContinue(options, reserveMs)) {
    try {
      const snapshot = await readSnapshot(subreddit, options);
      if (!canContinue(options, reserveMs)) break;
      const listed = snapshot.some(({ postId }) => postId === post.id);
      const postState = await readWithBudget(
        post.isHighlighted(),
        options,
        reserveMs,
      );
      if (listed === expectedHighlighted && postState === expectedHighlighted) {
        return { matches: true, listed, snapshot };
      }
    } catch (error) {
      lastError = toErrorMessage(error);
      logDiagnostic(
        "warn",
        "highlight_operation_failed",
        {
          workflow: "community_highlights",
          phase: expectedHighlighted ? "verification" : "removal_verification",
          postId: post.id,
        },
        error,
      );
    }
    const wait = Math.min(
      remainingMs(waitDeadline),
      remainingMs(options.budget.deadlineMs, reserveMs),
    );
    if (wait === 0) break;
    await sleep(Math.min(Math.max(1, options.intervalMs), wait));
  }
  const snapshot = options.budget.snapshot;
  return {
    matches: false,
    listed: snapshot.some(({ postId }) => postId === post.id),
    snapshot,
    ...(!canContinue(options, reserveMs)
      ? { errorMessage: budgetError }
      : lastError
        ? { errorMessage: lastError }
        : {}),
  };
}

export async function fetchHighlightablePost(
  reddit: RedditClient,
  postId: LinkId,
): Promise<HighlightablePost> {
  return await reddit.getPostById(postId);
}

export type HighlightAttemptOptions = Partial<HighlightVerificationOptions> & {
  removableManagedPostIds?: readonly LinkId[];
  rollbackUnverifiedReplacement?: boolean;
};

export type HighlightAttempt = {
  reddit: RedditClient;
  subreddit: HighlightableSubreddit;
  post: HighlightablePost & Required<Pick<HighlightablePost, "isHighlighted">>;
  options: HighlightAttemptOptions & TimedHighlightOptions;
  initialIds: LinkId[];
  removableIds: ReadonlySet<LinkId>;
  removed: RemovedHighlight[];
  issues: HighlightIssue[];
  capacityOutcome: HighlightResult["capacityOutcome"];
  cleanupOutcome: HighlightResult["cleanupOutcome"];
  rollbackOutcome: HighlightResult["rollbackOutcome"];
};
