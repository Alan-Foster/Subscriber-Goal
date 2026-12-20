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

/** A revision by another account, for `settleForeignRevisions`. */
export type ForeignRevision = {
  revisionId: string;
  sourcePostId: LinkId;
  category: string;
};

/**
 * F-14-5: only the app writes dispatch revisions, so one from any other
 * account isn't applied. Reddit doesn't promise an author ID; a revision
 * without one is applied and logged, because dropping it would stop all
 * mirroring. "unverified" means it must be read again later.
 */
export async function checkRevisionAuthor(
  revision: WikiPageRevision,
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
  return { status: revision.authorId === account.id ? "app" : "foreign" };
}

/**
 * Finishes other accounts' revisions. Call once every page of the run is read:
 * if none of them has a revision by the app account, the IDs may not match at
 * all, and finishing these would lose them. Then they must be read again, and
 * the result says why.
 */
export async function settleForeignRevisions(
  authors: RevisionAuthors,
  foreign: ForeignRevision[],
): Promise<string | undefined> {
  if (foreign.length === 0) return undefined;
  const { id } = await authors.getAppAccountId();
  const appSeen = id !== undefined && authors.seenIds.has(id);
  for (const { revisionId, sourcePostId, category } of foreign) {
    const phase = appSeen ? "foreign_author" : "app_author_not_seen";
    await logAuthorOnce("warn", revisionId, phase, category);
    if (appSeen) await storeProcessedRevision(redis, revisionId, sourcePostId);
  }
  return appSeen
    ? undefined
    : "revisions deferred: none read were by the app account";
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
