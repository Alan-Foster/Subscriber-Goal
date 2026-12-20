import { redis } from "@devvit/web/server";
import { type ServerAppSettings } from "../settings";
import {
  crosspostWikiPages,
  isProcessedRevision,
  parseNewPostDispatchReason,
  parsePostActionDispatchReason,
} from "../data/crosspostData";
import { isLinkId, type LinkId } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  shouldLogUnexpectedRevision,
  isTerminalRevisionMarked,
} from "./bookkeeping";
import {
  checkRevisionAuthor,
  noteRevisionAuthors,
  type ForeignRevision,
  type RevisionAuthors,
} from "./revisionAuthor";
import { withErrorMessage } from "./summary";
import {
  readWikiPage,
  type WikiPageRead,
  type WikiReadOptions,
} from "./wikiPageReader";

export type NewPostEvent = {
  postId: LinkId;
  revisionId: string;
  goal: number;
  revisionDateMs?: number;
};

export type PostActionEvent = {
  postId: LinkId;
  revisionId: string;
  action: "remove" | "approve" | "delete";
  revisionDateMs?: number;
};

export type WikiEvents<Event> = Omit<WikiPageRead, "revisions"> & {
  events: Event[];
  /** To settle once the whole run is read; commit only if that succeeds. */
  foreign: ForeignRevision[];
};
type RevisionReadOptions = WikiReadOptions & {
  /** Shared by every page of a run. */
  authors: RevisionAuthors;
};

/**
 * Revisions whose author couldn't be checked stay unread: the batch isn't
 * complete and its Wiki read position doesn't move.
 */
function toWikiEvents<Event>(
  result: WikiPageRead,
  events: Event[],
  foreign: ForeignRevision[],
  unverified: string | undefined,
): WikiEvents<Event> {
  return {
    events,
    foreign,
    revisionsFetched: result.revisionsFetched,
    // False with events when only an older page failed: the newest ones count.
    ok: result.ok && unverified === undefined,
    ...withErrorMessage(result.errorMessage ?? unverified),
    commit: unverified === undefined ? result.commit : () => Promise.resolve(),
  };
}

export async function getNewPosts(
  appSettings: ServerAppSettings,
  options: RevisionReadOptions,
): Promise<WikiEvents<NewPostEvent>> {
  const result = await readWikiPage(
    appSettings.promoSubreddit,
    crosspostWikiPages.newPost,
    options,
  );
  const newPosts: Set<NewPostEvent> = new Set();
  const { authors } = options;
  const foreign: ForeignRevision[] = [];
  noteRevisionAuthors(authors, result.revisions);
  let unverified: string | undefined;
  for (const revision of result.revisions) {
    if (
      (await isProcessedRevision(redis, revision.id)) ||
      (await isTerminalRevisionMarked(redis, revision.id))
    ) {
      continue;
    }

    const parsedReason = parseNewPostDispatchReason(revision.reason);
    if (!parsedReason) {
      if (
        await shouldLogUnexpectedRevision(
          redis,
          revision.id,
          "unexpected_new_post_reason",
        )
      ) {
        logDiagnostic("warn", "crosspost_revision_skipped", {
          workflow: "crosspost",
          phase: "unexpected_new_post_reason",
          recordId: revision.id,
        });
      }
      continue;
    }
    const { postId, goal } = parsedReason;
    if (!postId || Number.isNaN(goal) || !isLinkId(postId)) {
      if (
        await shouldLogUnexpectedRevision(
          redis,
          revision.id,
          "invalid_new_post_payload",
        )
      ) {
        logDiagnostic("warn", "crosspost_revision_skipped", {
          workflow: "crosspost",
          phase: "invalid_new_post_payload",
          recordId: revision.id,
        });
      }
      continue;
    }

    const author = await checkRevisionAuthor(revision, "post", authors);
    if (author.status === "unverified") unverified = author.errorMessage;
    if (author.status === "foreign")
      foreign.push({
        revisionId: revision.id,
        sourcePostId: postId,
        category: "post",
      });
    if (author.status !== "app") continue;

    const event: NewPostEvent = {
      postId,
      revisionId: revision.id,
      goal,
      ...(typeof revision.dateMs === "number"
        ? { revisionDateMs: revision.dateMs }
        : {}),
    };
    newPosts.add(event);
  }

  return toWikiEvents(result, Array.from(newPosts), foreign, unverified);
}

export async function getNewPostActions(
  appSettings: ServerAppSettings,
  actionType: "remove" | "approve" | "delete",
  options: RevisionReadOptions,
): Promise<WikiEvents<PostActionEvent>> {
  const result = await readWikiPage(
    appSettings.promoSubreddit,
    crosspostWikiPages.action[actionType],
    options,
  );
  const newPosts: Set<PostActionEvent> = new Set();
  const { authors } = options;
  const foreign: ForeignRevision[] = [];
  noteRevisionAuthors(authors, result.revisions);
  let unverified: string | undefined;
  for (const revision of result.revisions) {
    if (await isProcessedRevision(redis, revision.id)) {
      continue;
    }

    const parsedReason = parsePostActionDispatchReason(
      revision.reason,
      actionType,
    );
    if (!parsedReason) {
      if (
        await shouldLogUnexpectedRevision(
          redis,
          revision.id,
          `unexpected_action_reason_${actionType}`,
        )
      ) {
        logDiagnostic("warn", "crosspost_revision_skipped", {
          workflow: "crosspost",
          phase: "unexpected_action_reason",
          category: actionType,
          recordId: revision.id,
        });
      }
      continue;
    }
    const { postId } = parsedReason;
    if (!postId || !isLinkId(postId)) {
      if (
        await shouldLogUnexpectedRevision(
          redis,
          revision.id,
          `invalid_action_post_id_${actionType}`,
        )
      ) {
        logDiagnostic("warn", "crosspost_revision_skipped", {
          workflow: "crosspost",
          phase: "invalid_action_post_id",
          category: actionType,
          recordId: revision.id,
        });
      }
      continue;
    }

    const author = await checkRevisionAuthor(revision, actionType, authors);
    if (author.status === "unverified") unverified = author.errorMessage;
    if (author.status === "foreign")
      foreign.push({
        revisionId: revision.id,
        sourcePostId: postId,
        category: actionType,
      });
    if (author.status !== "app") continue;

    newPosts.add({
      postId,
      revisionId: revision.id,
      action: actionType,
      ...(typeof revision.dateMs === "number"
        ? { revisionDateMs: revision.dateMs }
        : {}),
    });
  }

  return toWikiEvents(result, Array.from(newPosts), foreign, unverified);
}
