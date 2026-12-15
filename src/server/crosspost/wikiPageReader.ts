import { reddit, redis } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import { isProcessedRevision } from "../data/crosspostData";
import { logCrosspostEvent } from "../utils/crosspostLogs";
import {
  safeGetWikiPageRevisions,
  WIKI_FETCH_TIMEOUT_MS,
  WIKI_REVISION_FETCH_LIMIT,
  type WikiPageRevision,
} from "../utils/redditUtils";
import { toNormalizedSubredditName } from "./bookkeeping";
import { withErrorMessage } from "./summary";

// Each extra page costs one Reddit request, and only when the newest page
// doesn't reach back to what earlier runs read.
const maxPagesPerRun = 3;
// Processed marks and hub mappings are both kept for 30 days, so an older
// action has nothing left to act on.
const actionMaxAgeMs = 30 * 24 * 60 * 60 * 1000;
const readStateTtlMs = actionMaxAgeMs + 24 * 60 * 60 * 1000;

type ReadPosition = { id: string; ms: number };
/** An unread range: from the revision `after` back to the position `until`. */
type RevisionGap = {
  after: string;
  until: ReadPosition;
  runs: number;
  firstSeenMs: number;
};
/** Everything newer than `through` is unread, and so is `gap`. */
type ReadState = { through: ReadPosition; gap?: RevisionGap };

export type WikiReadOptions = {
  nowMs?: number;
  /** Revisions older than this no longer matter. */
  maxAgeMs?: number;
  /** No read starts that could end after this time. */
  deadlineMs?: number;
};

export type WikiPageRead = {
  ok: boolean;
  revisions: WikiPageRevision[];
  revisionsFetched: number;
  errorMessage?: string;
  /** Call only once every returned revision is handled or stored for later. */
  commit: () => Promise<void>;
};

export const getWikiReadStateKey = (
  subredditName: string,
  page: string,
): string =>
  `crosspostWikiReadStateV1:${toNormalizedSubredditName(subredditName)}:${page}`;

/** Whether a read that takes its full timeout still ends in time. */
export const hasTimeForWikiRead = (
  deadlineMs = Number.POSITIVE_INFINITY,
): boolean => Date.now() + WIKI_FETCH_TIMEOUT_MS <= deadlineMs;

export async function readWikiPage(
  subredditName: string,
  page: string,
  options: WikiReadOptions = {},
): Promise<WikiPageRead> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = Math.min(options.maxAgeMs ?? actionMaxAgeMs, actionMaxAgeMs);
  const cutoffMs = nowMs - maxAgeMs;
  const head = hasTimeForWikiRead(options.deadlineMs)
    ? await safeGetWikiPageRevisions(reddit, subredditName, page)
    : deferRead(subredditName, page);
  const newest = head.revisions[0];
  if (!head.ok || !newest) {
    return {
      ok: head.ok,
      revisions: [],
      revisionsFetched: 0,
      ...withErrorMessage(head.errorMessage),
      commit: () => Promise.resolve(),
    };
  }

  const state = await loadReadState(subredditName, page);
  const gap = await findGap(subredditName, page, head.revisions, state, {
    nowMs,
    cutoffMs,
  });
  const older = gap
    ? await readGap(subredditName, page, gap, head.revisions, {
        cutoffMs,
        deadlineMs: options.deadlineMs,
      })
    : { revisions: [], fetched: 0 };
  const revisions = [...head.revisions, ...older.revisions];
  const revisionsFetched = head.revisions.length + older.fetched;
  const openGap = gap
    ? reportGap(subredditName, page, gap, older.gap, {
        fetched: revisionsFetched,
        expired: nowMs - gap.firstSeenMs > maxAgeMs,
      })
    : undefined;

  const next: ReadState = {
    through: { id: newest.id, ms: newest.dateMs ?? state?.through.ms ?? 0 },
    ...(openGap ? { gap: openGap } : {}),
  };
  return {
    ok: !older.errorMessage,
    revisions,
    revisionsFetched,
    ...withErrorMessage(older.errorMessage),
    commit: () => saveReadState(subredditName, page, state, next),
  };
}

/** The stored position stays as it is, so the next run reads from there. */
function deferRead(
  targetSubreddit: string,
  page: string,
): { ok: boolean; revisions: WikiPageRevision[]; errorMessage: string } {
  logCrosspostEvent({
    event: "wiki_fetch_deferred",
    targetSubreddit,
    page,
    reason: "deadline",
  });
  return {
    ok: false,
    revisions: [],
    errorMessage: `${page} deferred: no time left to read it`,
  };
}

/** The range between the newest page and what earlier runs read, if any. */
async function findGap(
  subredditName: string,
  page: string,
  head: WikiPageRevision[],
  state: ReadState | undefined,
  { nowMs, cutoffMs }: { nowMs: number; cutoffMs: number },
): Promise<RevisionGap | undefined> {
  if (await reachesEarlierRead(head, state, cutoffMs)) return state?.gap;
  if (!state) {
    // The first read of this page has no earlier position to look for, so it
    // takes the newest page only and says what it left out.
    logGap("warn", "crosspost_revision_gap", subredditName, page, {
      reason: "first_read",
      oldestId: lastId(head),
      fetched: head.length,
    });
    return undefined;
  }
  // One range covers an older gap too; revisions between them are already
  // marked processed and are skipped.
  return {
    after: lastId(head),
    until: state.gap?.until ?? state.through,
    runs: state.gap?.runs ?? 0,
    firstSeenMs: state.gap?.firstSeenMs ?? nowMs,
  };
}

const lastId = (revisions: WikiPageRevision[]): string =>
  revisions.at(-1)?.id ?? "";

const hasReached = (
  revisions: WikiPageRevision[],
  until: ReadPosition,
  cutoffMs: number,
): boolean =>
  revisions.length < WIKI_REVISION_FETCH_LIMIT ||
  revisions.some(
    ({ id, dateMs }) =>
      id === until.id ||
      (dateMs !== undefined && (dateMs < until.ms || dateMs < cutoffMs)),
  );

async function reachesEarlierRead(
  revisions: WikiPageRevision[],
  state: ReadState | undefined,
  cutoffMs: number,
): Promise<boolean> {
  if (hasReached(revisions, state?.through ?? { id: "", ms: 0 }, cutoffMs))
    return true;
  if (state) return false;
  // Pages read before positions were stored only left processed marks. One
  // mark is enough: unreadable revisions are never marked.
  for (const { id } of revisions)
    if (await isProcessedRevision(redis, id)) return true;
  return false;
}

async function readGap(
  subredditName: string,
  page: string,
  start: RevisionGap,
  headRevisions: WikiPageRevision[],
  limits: { cutoffMs: number; deadlineMs: number | undefined },
): Promise<{
  revisions: WikiPageRevision[];
  fetched: number;
  gap?: RevisionGap;
  errorMessage?: string;
}> {
  const seen = new Set(headRevisions.map(({ id }) => id));
  const revisions: WikiPageRevision[] = [];
  let gap = start;
  let fetched = 0;
  for (let pages = 1; pages < maxPagesPerRun; pages += 1) {
    if (!hasTimeForWikiRead(limits.deadlineMs)) break;
    const result = await safeGetWikiPageRevisions(
      reddit,
      subredditName,
      page,
      gap.after,
    );
    if (!result.ok) {
      return {
        revisions,
        fetched,
        gap,
        ...withErrorMessage(result.errorMessage),
      };
    }
    fetched += result.revisions.length;
    const unseen = result.revisions.filter(({ id }) => !seen.has(id));
    // The same revisions again mean the cursor wasn't honored.
    if (unseen.length === 0 && result.revisions.length > 0) break;
    for (const revision of unseen) {
      seen.add(revision.id);
      if ((revision.dateMs ?? Infinity) >= limits.cutoffMs)
        revisions.push(revision);
    }
    if (hasReached(result.revisions, gap.until, limits.cutoffMs))
      return { revisions, fetched };
    gap = { ...gap, after: lastId(result.revisions) };
  }
  return { revisions, fetched, gap };
}

/** Reports how a gap ended. One that is still open is counted and kept. */
function reportGap(
  subredditName: string,
  page: string,
  started: RevisionGap,
  open: RevisionGap | undefined,
  { fetched, expired }: { fetched: number; expired: boolean },
): RevisionGap | undefined {
  const runs = started.runs + 1;
  const { firstSeenMs } = started;
  const oldestId = (open ?? started).after;
  const fields = { oldestId, fetched, runs, firstSeenMs };
  if (!open) {
    logGap(
      "info",
      "crosspost_revision_gap_closed",
      subredditName,
      page,
      fields,
    );
    return undefined;
  }
  if (expired) {
    const event = "crosspost_revision_gap_abandoned";
    logGap("error", event, subredditName, page, fields);
    return undefined;
  }
  logGap("warn", "crosspost_revision_gap", subredditName, page, fields);
  return { ...open, runs };
}

function logGap(
  level: "info" | "warn" | "error",
  event:
    | "crosspost_revision_gap"
    | "crosspost_revision_gap_closed"
    | "crosspost_revision_gap_abandoned",
  targetSubreddit: string,
  page: string,
  fields: {
    oldestId: string;
    fetched: number;
    reason?: string;
    runs?: number;
    firstSeenMs?: number;
  },
): void {
  logCrosspostEvent(
    {
      event,
      targetSubreddit,
      page,
      revisionId: fields.oldestId,
      revisionsFetched: fields.fetched,
      attemptCount: fields.runs ?? 1,
      ...(fields.reason ? { reason: fields.reason } : {}),
      ...(fields.firstSeenMs ? { firstSeenMs: fields.firstSeenMs } : {}),
    },
    level,
  );
}

const isReadPosition = (
  value: Partial<ReadPosition> | undefined,
): value is ReadPosition =>
  typeof value?.id === "string" && Number.isFinite(value.ms);

function toReadState(value: unknown): ReadState | undefined {
  const { through, gap } = (value ?? {}) as Partial<ReadState>;
  if (!isReadPosition(through)) return undefined;
  if (gap === undefined) return { through };
  return typeof gap.after === "string" &&
    isReadPosition(gap.until) &&
    Number.isFinite(gap.runs) &&
    Number.isFinite(gap.firstSeenMs)
    ? { through, gap }
    : undefined;
}

async function loadReadState(
  subredditName: string,
  page: string,
): Promise<ReadState | undefined> {
  const raw = await redis.get(getWikiReadStateKey(subredditName, page));
  if (!raw) return undefined;
  const context = {
    workflow: "crosspost",
    phase: "wiki_read_state_decode",
    recordId: page,
  };
  try {
    const state = toReadState(JSON.parse(raw));
    if (!state) logDiagnostic("warn", "persisted_json_invalid", context);
    return state;
  } catch (error) {
    logDiagnostic("warn", "persisted_json_invalid", context, error);
    return undefined;
  }
}

async function saveReadState(
  subredditName: string,
  page: string,
  previous: ReadState | undefined,
  next: ReadState,
): Promise<void> {
  const value = JSON.stringify(next);
  if (previous && JSON.stringify(previous) === value) return;
  try {
    await redis.set(getWikiReadStateKey(subredditName, page), value, {
      expiration: new Date(Date.now() + readStateTtlMs),
    });
  } catch (error) {
    // The next run starts from the old position and reads this range again.
    logDiagnostic(
      "warn",
      "crosspost_phase_failed",
      { workflow: "crosspost", phase: "wiki_read_state_save", recordId: page },
      error,
    );
  }
}
