import type { HighlightLabelType, HighlightedPostInfo } from "@devvit/reddit";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  type HighlightableSubreddit,
  type RemovedHighlight,
  type TimedHighlightOptions,
  requireTime,
  readSnapshot,
  communityHighlightLimit,
  pollForState,
  type HighlightablePost,
  type HighlightResult,
  type HighlightAttempt,
  resultWithIssues,
  toErrorMessage,
  idsOf,
  fetchHighlightablePost,
  rollbackReserveMs,
  canContinue,
} from "./communityHighlightState";

function highlightMetadata(info: HighlightedPostInfo | undefined): {
  highlightLabel?: HighlightLabelType;
  highlightedUntil?: number;
} {
  return {
    ...(info?.highlightLabel ? { highlightLabel: info.highlightLabel } : {}),
    ...(info?.highlightedUntil
      ? { highlightedUntil: info.highlightedUntil.getTime() }
      : {}),
  };
}

function sameHighlightMetadata(
  expected: HighlightedPostInfo | undefined,
  actual: HighlightedPostInfo | undefined,
): boolean {
  const expectedMetadata = highlightMetadata(expected);
  const actualMetadata = highlightMetadata(actual);
  return (
    expectedMetadata.highlightLabel === actualMetadata.highlightLabel &&
    expectedMetadata.highlightedUntil === actualMetadata.highlightedUntil
  );
}

async function restoreHighlight(
  subreddit: HighlightableSubreddit,
  { info, post }: RemovedHighlight,
  options: TimedHighlightOptions,
): Promise<"restored" | "expired" | "failed"> {
  requireTime(options);
  const current = await readSnapshot(subreddit, options);
  if (!current.some(({ postId }) => postId === info.postId)) {
    if (
      info.highlightedUntil &&
      info.highlightedUntil.getTime() <= Date.now()
    ) {
      return "expired";
    }
    if (current.length >= communityHighlightLimit) return "failed";
    if (typeof post.isHighlighted !== "function") return "failed";
    requireTime(options);
    await post.highlight({
      ...(info.highlightedUntil
        ? { highlightUntil: info.highlightedUntil }
        : {}),
      ...(info.highlightLabel
        ? { highlightLabelType: info.highlightLabel }
        : {}),
    });
  }
  const verification = await pollForState(subreddit, post, true, options);
  if (!verification.matches) return "failed";
  const restored = (await readSnapshot(subreddit, options)).find(
    ({ postId }) => postId === info.postId,
  );
  if (!restored || !sameHighlightMetadata(info, restored)) {
    logDiagnostic("warn", "highlight_metadata_changed", {
      workflow: "community_highlights",
      phase: "rollback_verification",
      postId: info.postId,
      expected: JSON.stringify(highlightMetadata(info)),
      actual: JSON.stringify(highlightMetadata(restored)),
    });
    return "failed";
  }
  return "restored";
}

export async function restoreRemovedHighlights(
  subreddit: HighlightableSubreddit,
  removed: RemovedHighlight[],
  options: TimedHighlightOptions,
): Promise<"not_needed" | "restored" | "expired" | "failed"> {
  if (removed.length === 0) return "not_needed";
  let expired = false;
  try {
    for (const entry of removed) {
      const outcome = await restoreHighlight(subreddit, entry, options);
      if (outcome === "failed") return "failed";
      if (outcome === "expired") expired = true;
    }
    return expired ? "expired" : "restored";
  } catch (error) {
    logDiagnostic(
      "error",
      "highlight_operation_failed",
      { workflow: "community_highlights", phase: "rollback" },
      error,
    );
    return "failed";
  }
}

export async function rollbackUnverifiedReplacement(
  subreddit: HighlightableSubreddit,
  post: HighlightablePost,
  removed: RemovedHighlight[],
  options: TimedHighlightOptions,
): Promise<HighlightResult["rollbackOutcome"]> {
  try {
    if (typeof post.unhighlight !== "function") {
      throw new Error("Unable to remove an unverified Community Highlight.");
    }
    requireTime(options);
    await post.unhighlight();
    if (!(await pollForState(subreddit, post, false, options)).matches) {
      throw new Error(
        "Reddit did not confirm removal of the unverified Community Highlight.",
      );
    }
    return await restoreRemovedHighlights(subreddit, removed, options);
  } catch (error) {
    logDiagnostic(
      "error",
      "highlight_operation_failed",
      {
        workflow: "community_highlights",
        phase: "unverified_replacement_rollback",
        postId: post.id,
      },
      error,
    );
    return "failed";
  }
}

export async function makeRoomForHighlight(
  attempt: HighlightAttempt,
  current: HighlightedPostInfo[],
): Promise<HighlightResult | undefined> {
  const {
    subreddit,
    post,
    options,
    initialIds,
    removableIds,
    issues,
    removed,
    cleanupOutcome,
    rollbackOutcome,
  } = attempt;
  attempt.capacityOutcome =
    current.length < communityHighlightLimit ? "slot_available" : "blocked";
  if (current.length >= communityHighlightLimit) {
    const removableInfo = current.find(({ postId }) =>
      removableIds.has(postId),
    );
    if (!removableInfo) {
      issues.push({
        category: "capacity",
        postId: post.id,
        message:
          "All six Community Highlight slots are occupied and no obsolete app-managed highlight can be safely removed.",
      });
      return resultWithIssues({
        status: "not_highlighted",
        selectedPostId: post.id,
        verifiedHighlighted: false,
        issues,
        capacityOutcome: attempt.capacityOutcome,
        cleanupOutcome,
        removedManagedHighlightIds: [],
        preservedHighlightIds: initialIds,
        rollbackOutcome,
      });
    }

    try {
      await removeManagedHighlightForCapacity(attempt, removableInfo);
      attempt.cleanupOutcome = "completed";
      attempt.capacityOutcome = "managed_slot_freed";
    } catch (error) {
      logDiagnostic(
        "warn",
        "highlight_operation_failed",
        {
          workflow: "community_highlights",
          phase: "capacity_cleanup",
          postId: removableInfo.postId,
        },
        error,
      );
      issues.push({
        category: "cleanup",
        postId: removableInfo.postId,
        message: toErrorMessage(error),
      });
      const rollbackOutcome = await restoreRemovedHighlights(
        subreddit,
        removed,
        options,
      );
      if (rollbackOutcome === "failed") {
        issues.push({
          category: "rollback",
          message:
            "The obsolete Community Highlight could not be safely restored.",
        });
      }
      return resultWithIssues({
        status: "not_highlighted",
        selectedPostId: post.id,
        verifiedHighlighted: false,
        issues,
        capacityOutcome: "blocked",
        cleanupOutcome: "failed",
        removedManagedHighlightIds: removed.map(({ info }) => info.postId),
        preservedHighlightIds: idsOf(await readSnapshot(subreddit, options)),
        rollbackOutcome,
      });
    }
  }
}

async function removeManagedHighlightForCapacity(
  attempt: HighlightAttempt,
  removableInfo: HighlightedPostInfo,
): Promise<void> {
  const { reddit, subreddit, options, removed } = attempt;
  requireTime(options);
  const removablePost = await fetchHighlightablePost(
    reddit,
    removableInfo.postId,
  );
  if (
    typeof removablePost.unhighlight !== "function" ||
    typeof removablePost.isHighlighted !== "function"
  ) {
    throw new Error(
      `Unable to safely remove and verify obsolete Community Highlight ${removableInfo.postId}.`,
    );
  }
  requireTime(options);
  await removablePost.unhighlight();
  const removal = await pollForState(
    subreddit,
    removablePost,
    false,
    options,
    rollbackReserveMs,
  );
  if (!removal.matches || removal.snapshot.length >= communityHighlightLimit) {
    if (
      !canContinue(options, rollbackReserveMs) ||
      !removal.snapshot.some(({ postId }) => postId === removableInfo.postId)
    ) {
      removed.push({ info: removableInfo, post: removablePost });
    }
    throw new Error(
      `Reddit did not confirm that obsolete Community Highlight ${removableInfo.postId} freed a slot.`,
    );
  }
  removed.push({ info: removableInfo, post: removablePost });
}

export async function reportCapacityChange(
  attempt: HighlightAttempt,
): Promise<HighlightResult> {
  const { subreddit, post, options, issues, removed, cleanupOutcome } = attempt;
  const capacityOutcome = "concurrent_change";
  issues.push({
    category: "concurrency",
    postId: post.id,
    message:
      "Community Highlight capacity changed before the Subscriber Goal could be highlighted.",
  });
  const rollbackOutcome = await restoreRemovedHighlights(
    subreddit,
    removed,
    options,
  );
  if (rollbackOutcome === "failed") {
    issues.push({
      category: "rollback",
      message:
        "The previously removed Community Highlight could not be safely restored.",
    });
  }
  return resultWithIssues({
    status: "not_highlighted",
    selectedPostId: post.id,
    verifiedHighlighted: false,
    issues,
    capacityOutcome,
    cleanupOutcome,
    removedManagedHighlightIds: removed.map(({ info }) => info.postId),
    preservedHighlightIds: idsOf(await readSnapshot(subreddit, options)),
    rollbackOutcome,
  });
}

export async function rollbackConcurrentDisplacement(
  attempt: HighlightAttempt,
  preWrite: HighlightedPostInfo[],
  afterWrite: HighlightedPostInfo[],
): Promise<HighlightResult | undefined> {
  const { subreddit, post, issues, removed, cleanupOutcome, options } = attempt;
  const afterWriteIds = new Set(idsOf(afterWrite));
  const displaced = preWrite.filter(({ postId }) => !afterWriteIds.has(postId));
  const preWriteIds = new Set(idsOf(preWrite));
  const unexpected = afterWrite.filter(
    ({ postId }) => postId !== post.id && !preWriteIds.has(postId),
  );
  const plausibleCapacityEviction =
    preWrite.length === communityHighlightLimit - 1 &&
    afterWrite.length === communityHighlightLimit &&
    displaced.length > 0 &&
    unexpected.length > 0;
  if (plausibleCapacityEviction) {
    const capacityOutcome = "concurrent_change";
    let rollbackOutcome: HighlightResult["rollbackOutcome"];
    issues.push({
      category: "concurrency",
      postId: post.id,
      message:
        "A concurrent sixth highlight made the app write unsafe; the Subscriber Goal was rolled back.",
    });
    try {
      rollbackOutcome = await restoreDisplacedHighlights(attempt, displaced);
    } catch (error) {
      rollbackOutcome = "failed";
      logDiagnostic(
        "error",
        "highlight_operation_failed",
        { workflow: "community_highlights", phase: "concurrent_rollback" },
        error,
      );
    }
    if (rollbackOutcome === "failed") {
      issues.push({
        category: "rollback",
        message:
          "The concurrently displaced Community Highlight could not be safely restored.",
      });
    }
    const finalSnapshot = await readSnapshot(subreddit, options);
    const finalTargetPresent = finalSnapshot.some(
      ({ postId }) => postId === post.id,
    );
    let finalPostState = false;
    try {
      if (canContinue(options)) finalPostState = await post.isHighlighted();
    } catch (error) {
      logDiagnostic(
        "warn",
        "highlight_operation_failed",
        {
          workflow: "community_highlights",
          phase: "rollback_verification",
          postId: post.id,
        },
        error,
      );
    }
    return resultWithIssues({
      status: finalTargetPresent ? "highlighted" : "not_highlighted",
      selectedPostId: post.id,
      verifiedHighlighted: finalTargetPresent && finalPostState,
      issues,
      capacityOutcome,
      cleanupOutcome,
      removedManagedHighlightIds: removed.map(({ info }) => info.postId),
      preservedHighlightIds: idsOf(finalSnapshot).filter(
        (postId) => postId !== post.id,
      ),
      rollbackOutcome,
    });
  }
}

async function restoreDisplacedHighlights(
  attempt: HighlightAttempt,
  displaced: HighlightedPostInfo[],
): Promise<HighlightResult["rollbackOutcome"]> {
  const { reddit, subreddit, post, options, removed } = attempt;
  const displacedPosts: RemovedHighlight[] = [];
  if (typeof post.unhighlight !== "function") {
    throw new Error(
      "The Subscriber Goal could not be removed during rollback.",
    );
  }
  requireTime(options);
  await post.unhighlight();
  if (!(await pollForState(subreddit, post, false, options)).matches) {
    throw new Error("Reddit did not confirm Subscriber Goal rollback.");
  }
  const rollbackSnapshot = await readSnapshot(subreddit, options);
  if (rollbackSnapshot.length >= communityHighlightLimit) {
    throw new Error(
      "Community Highlight capacity became full during rollback.",
    );
  }
  for (const info of displaced) {
    requireTime(options);
    displacedPosts.push({
      info,
      post: await fetchHighlightablePost(reddit, info.postId),
    });
  }
  return restoreRemovedHighlights(
    subreddit,
    [...removed, ...displacedPosts],
    options,
  );
}
