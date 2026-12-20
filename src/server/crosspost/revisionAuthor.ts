import { reddit, redis } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import { storeProcessedRevision } from "../data/crosspostData";
import { toErrorMessage } from "../utils/crosspostLogs";
import { type WikiPageRevision } from "../utils/redditUtils";
import { type LinkId } from "../types";
import { shouldLogUnexpectedRevision } from "./bookkeeping";

/** The app account's ID, or why it isn't known. */
type AppAccountLookup = () => Promise<
  { id: string } | { id?: undefined; errorMessage: string }
>;

/** What one run knows about revision authors, shared by every page it reads. */
export type RevisionAuthors = {
  getAppAccountId: AppAccountLookup;
  /** Every author the run has read, finished revisions included. */
  seenIds: Set<string>;
};

/** Asks Reddit at most once per run, and only when a revision needs it. */
export function createRevisionAuthors(): RevisionAuthors {
  let result: ReturnType<AppAccountLookup> | undefined;
  return {
    getAppAccountId: () => (result ??= lookupAppAccount()),
    seenIds: new Set(),
  };
}

/** Call for a whole page before checking any of its revisions. */
export function noteRevisionAuthors(
  authors: RevisionAuthors,
  revisions: WikiPageRevision[],
): void {
  for (const { authorId } of revisions)
    if (authorId) authors.seenIds.add(authorId);
}

async function lookupAppAccount(): ReturnType<AppAccountLookup> {
  let failure: unknown;
  try {
    const account = await reddit.getAppUser();
    if (account?.id) return { id: account.id };
  } catch (error) {
    // diagnostic-allow-silent: logged below with the empty answer.
    failure = error;
  }
  logDiagnostic(
    "warn",
    "crosspost_revision_author_unverified",
    { workflow: "crosspost", phase: "app_account_lookup" },
    failure,
  );
  return {
    errorMessage: `revisions deferred: app account unknown${
      failure === undefined ? "" : ` (${toErrorMessage(failure)})`
    }`,
  };
}

/**
 * F-14-5: only the app writes dispatch revisions, so one from any other
 * account is finished without being applied. Reddit doesn't promise an author
 * ID; a revision without one is applied and logged, because dropping it would
 * stop all mirroring. "unverified" means it must be read again later. That
 * includes a run that read nothing by the app account: then the IDs may not
 * match at all, and finishing the revisions would lose them.
 */
export async function checkRevisionAuthor(
  revision: WikiPageRevision,
  sourcePostId: LinkId,
  category: string,
  authors: RevisionAuthors,
): Promise<
  { status: "app" | "foreign" } | { status: "unverified"; errorMessage: string }
> {
  if (!revision.authorId) {
    await logAuthorOnce("info", revision.id, "author_unknown", category);
    return { status: "app" };
  }
  const account = await authors.getAppAccountId();
  if (account.id === undefined)
    return { status: "unverified", errorMessage: account.errorMessage };
  if (revision.authorId === account.id) return { status: "app" };
  if (!authors.seenIds.has(account.id)) {
    await logAuthorOnce("warn", revision.id, "app_author_not_seen", category);
    return {
      status: "unverified",
      errorMessage: "revisions deferred: none read were by the app account",
    };
  }
  await logAuthorOnce("warn", revision.id, "foreign_author", category);
  await storeProcessedRevision(redis, revision.id, sourcePostId);
  return { status: "foreign" };
}

const authorEvents = {
  author_unknown: "crosspost_revision_author_unknown",
  app_author_not_seen: "crosspost_revision_author_unverified",
  foreign_author: "crosspost_revision_skipped",
} as const;

async function logAuthorOnce(
  level: "info" | "warn",
  revisionId: string,
  phase: keyof typeof authorEvents,
  category: string,
): Promise<void> {
  if (!(await shouldLogUnexpectedRevision(redis, revisionId, phase))) return;
  logDiagnostic(level, authorEvents[phase], {
    workflow: "crosspost",
    phase,
    category,
    recordId: revisionId,
  });
}
