import { reddit, redis } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import { storeProcessedRevision } from "../data/crosspostData";
import { toErrorMessage } from "../utils/crosspostLogs";
import { type WikiPageRevision } from "../utils/redditUtils";
import { type LinkId } from "../types";
import { shouldLogUnexpectedRevision } from "./bookkeeping";

/** The app account's ID, or why it isn't known. */
export type AppAccountLookup = () => Promise<
  { id: string } | { id?: undefined; errorMessage: string }
>;

/** Asks Reddit at most once per run, and only when a revision needs it. */
export function createAppAccountLookup(): AppAccountLookup {
  let result: ReturnType<AppAccountLookup> | undefined;
  return () => (result ??= lookupAppAccount());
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
 * stop all mirroring. "unverified" means it must be read again later.
 */
export async function checkRevisionAuthor(
  revision: WikiPageRevision,
  sourcePostId: LinkId,
  category: string,
  getAppAccountId: AppAccountLookup,
): Promise<
  { status: "app" | "foreign" } | { status: "unverified"; errorMessage: string }
> {
  if (!revision.authorId) {
    await logAuthorOnce("info", revision.id, "author_unknown", category);
    return { status: "app" };
  }
  const account = await getAppAccountId();
  if (account.id === undefined)
    return { status: "unverified", errorMessage: account.errorMessage };
  if (revision.authorId === account.id) return { status: "app" };
  await logAuthorOnce("warn", revision.id, "foreign_author", category);
  await storeProcessedRevision(redis, revision.id, sourcePostId);
  return { status: "foreign" };
}

async function logAuthorOnce(
  level: "info" | "warn",
  revisionId: string,
  phase: "author_unknown" | "foreign_author",
  category: string,
): Promise<void> {
  if (!(await shouldLogUnexpectedRevision(redis, revisionId, phase))) return;
  logDiagnostic(
    level,
    phase === "foreign_author"
      ? "crosspost_revision_skipped"
      : "crosspost_revision_author_unknown",
    { workflow: "crosspost", phase, category, recordId: revisionId },
  );
}
