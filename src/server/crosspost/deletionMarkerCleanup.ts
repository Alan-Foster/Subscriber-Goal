import { logDiagnostic } from "../../shared/diagnostics";
import {
  createReplacementDeletionMarker,
  crosspostDeletionDueKey,
  crosspostDeletionMarkerRetentionMs,
  crosspostDeletionMarkersKey,
  decodeCrosspostDeletionMarker,
} from "../data/crosspostData";
import { isLinkId, type RedisClient } from "../types";
import { runWatchedTransaction } from "../utils/watchedTransaction";

export const deletionMarkerCleanupCursorKey =
  "crosspostDeletionMarkerCleanupCursorV1";
const markerScanSize = 25;

/**
 * Drops deletion markers that are past their retention, one page per run until
 * the scan is complete. A marker with cleanup still due stays. A damaged
 * marker still counts as a deletion (R-S9-16), so it is rewritten with today's
 * date and ages out from there.
 */
export async function cleanupDeletionMarkers(
  redis: RedisClient,
  nowMs: number,
  startScan: boolean,
): Promise<void> {
  if (!startScan && !(await redis.get(deletionMarkerCleanupCursorKey))) return;
  const result = await runWatchedTransaction({
    redis,
    // A marker stored again during the scan must survive it.
    keys: [
      crosspostDeletionMarkersKey,
      crosspostDeletionDueKey,
      deletionMarkerCleanupCursorKey,
    ],
    attempts: 2,
    prepare: async () => {
      const saved = await redis.get(deletionMarkerCleanupCursorKey);
      const page = await redis.hScan(
        crosspostDeletionMarkersKey,
        Number(saved) || 0,
        undefined,
        markerScanSize,
      );
      const { remove, rewrite } = await sortMarkers(
        redis,
        page.fieldValues,
        nowMs,
      );
      const repaired = Object.keys(rewrite).length;
      const counts = { removed: remove.length, repaired };
      if (!remove.length && !repaired && !saved && !page.cursor)
        return { result: counts };
      return {
        result: counts,
        write: async (tx) => {
          if (remove.length) await tx.hDel(crosspostDeletionMarkersKey, remove);
          if (repaired) await tx.hSet(crosspostDeletionMarkersKey, rewrite);
          if (page.cursor)
            await tx.set(deletionMarkerCleanupCursorKey, String(page.cursor));
          else await tx.del(deletionMarkerCleanupCursorKey);
        },
      };
    },
    exhaustedError: () =>
      new Error("Crosspost deletion marker cleanup conflicted."),
  });
  if (result.removed || result.repaired)
    logDiagnostic("info", "crosspost_deletion_markers_cleaned", {
      workflow: "crosspost",
      phase: "deletion_marker_cleanup",
      count: result.removed,
      repaired: result.repaired,
    });
}

async function sortMarkers(
  redis: RedisClient,
  entries: { field: string; value: string }[],
  nowMs: number,
): Promise<{ remove: string[]; rewrite: Record<string, string> }> {
  const remove: string[] = [];
  const rewrite: Record<string, string> = {};
  for (const { field, value } of entries) {
    // No lookup ever uses a name that isn't a post ID.
    if (!isLinkId(field)) {
      remove.push(field);
      continue;
    }
    const marker = decodeCrosspostDeletionMarker(value, field);
    if (!marker) {
      rewrite[field] = JSON.stringify(
        createReplacementDeletionMarker(field, nowMs),
      );
      continue;
    }
    const expired =
      nowMs - marker.recordedAtMs > crosspostDeletionMarkerRetentionMs;
    if (
      expired &&
      (await redis.zScore(crosspostDeletionDueKey, field)) === undefined
    )
      remove.push(field);
  }
  return { remove, rewrite };
}
