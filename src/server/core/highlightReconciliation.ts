import {
  getUnretiredGoalSuccessor,
  saveLiveGoalSuccessor,
} from "../data/postRetirementState";
import { logDiagnostic } from "../../shared/diagnostics";
import type { LinkId, RedditClient, RedisClient } from "../types";
import {
  clearActiveHighlightFailureIncident,
  highlightPermissionIncidentKey,
  type HighlightNotificationOutcome,
} from "../utils/highlightFailureNotifications";
import {
  cancelAutoCreateNextGoal,
  checkCompletionStatus,
  getSubGoalData,
} from "../data/subGoalData";
import {
  isCapacityOnlyHighlightFailure,
  type HighlightResult,
  type HighlightVerificationOptions,
} from "../utils/communityHighlights";
import {
  getCanonicalGoalPointer,
  saveCanonicalGoalPointer,
  type HighlightReconciliationContext,
} from "../data/highlightManagement";
import { checkCanonicalHighlightContradiction } from "./canonicalHighlightContradiction";
import {
  newestGoalCandidate,
  selectManagedGoalHighlight,
} from "./managedGoalHighlightSelection";
import {
  completedHighlightInventory,
  deferredCompletedHighlightInventory,
  highlightCandidateDetails,
} from "./managedGoalHighlightInventory";
import {
  appRepairStateKey,
  recurringHighlightRepairIntervalMs,
  scheduleHighlightRepair,
} from "../data/highlightRepair";
import {
  CommunityGoalMutationInProgressError,
  withCommunityGoalMutationLease,
  type CommunityGoalMutationLease,
} from "./communityGoalMutation";
import { hasActiveGoalRefreshHandoff } from "../data/goalRefresh";
import {
  type OnboardingDetectionDiagnostics,
  type OnboardingGoalCandidate,
  type OnboardingHighlightEnsuranceResult,
  emptySummary,
  findValidSubscriberGoals,
} from "./goalDiscovery";
import { highlightExistingGoal } from "./existingGoalHighlight";

export const emptyHighlightEnsuranceResult =
  (): OnboardingHighlightEnsuranceResult => ({
    ...emptySummary(),
    status: "missing",
    candidateCount: 0,
    highlightedClassicCount: 0,
    highlightedProtectedCount: 0,
    highlightedAmbiguousCount: 0,
    classicPostsUnhighlighted: [],
    protectedHighlightsPreserved: [],
    eligiblePostIds: [],
    unhighlightedEligiblePostIds: [],
  });

export async function ensureExistingSubscriberGoalHighlighted({
  reddit,
  redis,
  nowMs = Date.now(),
  notifyOnFailure = false,
  scheduleRepairOnDegraded = true,
  highlightVerification,
  reconciliationContext = "onboarding",
  mutationLease,
  allowDuringRefresh = false,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  nowMs?: number;
  notifyOnFailure?: boolean;
  scheduleRepairOnDegraded?: boolean;
  highlightVerification?: Partial<HighlightVerificationOptions>;
  reconciliationContext?: HighlightReconciliationContext;
  mutationLease?: CommunityGoalMutationLease;
  allowDuringRefresh?: boolean;
}): Promise<OnboardingHighlightEnsuranceResult> {
  return withCommunityGoalMutationLease(
    redis,
    (lease) =>
      ensureExistingSubscriberGoalHighlightedUnderLease({
        reddit,
        redis,
        nowMs,
        notifyOnFailure,
        scheduleRepairOnDegraded,
        ...(highlightVerification ? { highlightVerification } : {}),
        reconciliationContext,
        mutationLease: lease,
        allowDuringRefresh,
      }),
    mutationLease,
    undefined,
    "highlight_reconciliation",
  );
}

async function ensureExistingSubscriberGoalHighlightedUnderLease({
  reddit,
  redis,
  nowMs,
  notifyOnFailure,
  scheduleRepairOnDegraded,
  highlightVerification,
  reconciliationContext,
  mutationLease,
  allowDuringRefresh,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  nowMs: number;
  notifyOnFailure: boolean;
  scheduleRepairOnDegraded: boolean;
  highlightVerification?: Partial<HighlightVerificationOptions>;
  reconciliationContext: HighlightReconciliationContext;
  mutationLease: CommunityGoalMutationLease;
  allowDuringRefresh: boolean;
}): Promise<OnboardingHighlightEnsuranceResult> {
  if (!allowDuringRefresh && (await hasActiveGoalRefreshHandoff(redis))) {
    throw new CommunityGoalMutationInProgressError();
  }
  const discovery = await findValidSubscriberGoals(reddit, redis, nowMs);
  const {
    candidates,
    removedActiveGoals,
    unknownPostIds,
    discoveryIncomplete,
    ...diagnostics
  } = discovery;
  const newestLiveClassicAt = candidates
    .filter((candidate) => candidate.classification === "classic")
    .reduce(
      (newest, candidate) =>
        Math.max(newest, candidate.createdAtMs ?? Number.POSITIVE_INFINITY),
      Number.NEGATIVE_INFINITY,
    );
  // A newer live classic supersedes an older removed goal, even if the live
  // one is completed. Unknown removal dates remain conservative blockers.
  const blockingRemovedGoals = removedActiveGoals.filter(
    (candidate) =>
      candidate.createdAtMs === undefined ||
      candidate.createdAtMs > newestLiveClassicAt,
  );
  const liveResult = await reconcileLiveSubscriberGoalHighlights({
    reddit,
    redis,
    nowMs,
    notifyOnFailure,
    scheduleRepairOnDegraded,
    reconciliationContext,
    mutationLease,
    ...(highlightVerification ? { highlightVerification } : {}),
    candidates,
    diagnostics,
    pauseSuccessorMapping: blockingRemovedGoals.length > 0,
  });
  if (blockingRemovedGoals.length === 0)
    return {
      ...liveResult,
      unknownPostIds: [...unknownPostIds, ...(liveResult.unknownPostIds ?? [])],
      ...(discoveryIncomplete ? { discoveryIncomplete: true } : {}),
    };
  const selected =
    blockingRemovedGoals.find(({ createdAtMs }) => createdAtMs === undefined) ??
    newestGoalCandidate(blockingRemovedGoals);
  const blockerIds = blockingRemovedGoals.map(({ postId }) => postId);
  const result: OnboardingHighlightEnsuranceResult = {
    ...liveResult,
    unknownPostIds,
    ...(discoveryIncomplete ? { discoveryIncomplete: true } : {}),
    ...(liveResult.status === "missing"
      ? {
          status: "existing_not_highlighted" as const,
          postId: selected.postId,
          source: selected.source,
          classification: selected.classification,
          classificationConfidence: selected.classificationConfidence,
          selectedWasAlreadyHighlighted: false,
          verificationResult: "not_highlighted" as const,
          notificationOutcome: "not_requested" as const,
        }
      : {}),
    pausedByRemovedGoal: true,
    removedGoalBlockerPostIds: blockerIds,
    candidateCount: liveResult.candidateCount + blockingRemovedGoals.length,
    eligiblePostIds: [...blockerIds, ...liveResult.eligiblePostIds],
    unhighlightedEligiblePostIds: [
      ...blockerIds,
      ...liveResult.unhighlightedEligiblePostIds,
    ],
  };
  logHighlightEnsurance(result.status, result, reconciliationContext);
  return result;
}

type HighlightInventory = Omit<
  OnboardingHighlightEnsuranceResult,
  "status" | "protectedHighlightsPreserved"
> & {
  protectedHighlightsPreserved: LinkId[];
};

async function reconcileLiveSubscriberGoalHighlights({
  reddit,
  redis,
  nowMs,
  notifyOnFailure,
  scheduleRepairOnDegraded,
  highlightVerification,
  reconciliationContext,
  mutationLease,
  candidates,
  diagnostics,
  pauseSuccessorMapping,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  nowMs: number;
  notifyOnFailure: boolean;
  scheduleRepairOnDegraded: boolean;
  highlightVerification?: Partial<HighlightVerificationOptions>;
  reconciliationContext: HighlightReconciliationContext;
  mutationLease: CommunityGoalMutationLease;
  candidates: OnboardingGoalCandidate[];
  diagnostics: OnboardingDetectionDiagnostics;
  pauseSuccessorMapping: boolean;
}): Promise<OnboardingHighlightEnsuranceResult> {
  await refreshCandidateCompletion(
    reddit,
    redis,
    candidates,
    nowMs,
    mutationLease,
  );
  const { base, highlighted, highlightedClassic } = buildHighlightInventory(
    candidates,
    diagnostics,
  );
  if (candidates.length === 0) {
    await clearActiveHighlightFailureIncident(redis);
    logHighlightEnsurance("missing", base, reconciliationContext);
    return { status: "missing", ...base };
  }

  const selection = await selectManagedGoalHighlight(redis, candidates, nowMs);
  base.eligiblePostIds.push(...selection.eligiblePostIds);
  if (selection.activeGoals.length > 0 && !pauseSuccessorMapping) {
    await mapCompletedGoalsToActiveClassic(redis, selection);
  }

  let result: OnboardingHighlightEnsuranceResult;
  if (selection.selected) {
    const highlighted = await reconcileSelectedManagedGoal({
      reddit,
      redis,
      selected: selection.selected,
      nowMs,
      notifyOnFailure,
      scheduleRepairOnDegraded,
      ...(highlightVerification ? { highlightVerification } : {}),
      removableManagedPostIds: selection.removableManagedPostIds,
      celebrationEndsAt: selection.celebrationEndsAt,
    });
    result = summarizeSelectedHighlight(
      base,
      selection,
      selection.selected,
      highlightedClassic,
      highlighted,
    );
  } else if (selection.latestCompleted) {
    result = completedHighlightInventory(
      base,
      selection.latestCompleted,
      selection.completedGoals,
    );
  } else {
    result = await summarizeUnselectedHighlight(
      redis,
      reconciliationContext,
      candidates,
      highlighted,
      base,
    );
  }
  logHighlightEnsurance(result.status, result, reconciliationContext);
  return result;
}

function buildHighlightInventory(
  candidates: OnboardingGoalCandidate[],
  diagnostics: OnboardingDetectionDiagnostics,
) {
  const highlighted = candidates.filter((candidate) => candidate.isHighlighted);
  const highlightedClassic = highlighted.filter(
    (candidate) =>
      candidate.classification === "classic" &&
      candidate.classificationConfidence !== "ambiguous",
  );
  const protectedHighlighted = highlighted.filter(
    (candidate) =>
      candidate.classification === "tiny" || candidate.classification === "cta",
  );
  const ambiguousHighlighted = highlighted.filter(
    (candidate) => candidate.classification === "ambiguous",
  );
  const base: HighlightInventory = {
    ...diagnostics,
    candidateCount: candidates.length,
    highlightedClassicCount: highlightedClassic.length,
    highlightedProtectedCount: protectedHighlighted.length,
    highlightedAmbiguousCount: ambiguousHighlighted.length,
    classicPostsUnhighlighted: [] as string[],
    protectedHighlightsPreserved: protectedHighlighted.map(
      (candidate) => candidate.postId,
    ),
    eligiblePostIds: [] as string[],
    unhighlightedEligiblePostIds: [] as string[],
  };
  return { base, highlighted, highlightedClassic };
}

async function summarizeUnselectedHighlight(
  redis: RedisClient,
  reconciliationContext: HighlightReconciliationContext,
  candidates: OnboardingGoalCandidate[],
  highlighted: OnboardingGoalCandidate[],
  base: HighlightInventory,
): Promise<OnboardingHighlightEnsuranceResult> {
  const otherCandidates = candidates.filter(
    (candidate) => !candidate.postDataOnly,
  );
  if (!otherCandidates.length) {
    const ids = candidates.map((candidate) => candidate.postId);
    logDiagnostic("info", "goal_recovery_review_required", {
      workflow: "onboarding_highlight_ensurance",
      phase: "reconcile",
      reconciliationContext,
      reason: "post_data_only",
      candidateCount: ids.length,
      highlightedCount: highlighted.length,
      action: "check_post_before_manual_replacement",
    });
    // Reuse the existing unknown-identity guards, including counted repair
    // skips. Missing here means no confirmed goal, never permission to post.
    return {
      ...base,
      status: "missing",
      postDataOnly: true,
      unknownPostIds: ids,
    };
  }
  const repairState =
    reconciliationContext === "repair"
      ? await redis.hGetAll(appRepairStateKey)
      : {};
  const knownHighlights = otherCandidates.filter(
    (candidate) => candidate.isHighlighted,
  );
  const selected =
    otherCandidates.find(({ postId }) => postId === repairState.targetPostId) ??
    newestGoalCandidate(
      knownHighlights.length ? knownHighlights : otherCandidates,
    );
  await clearActiveHighlightFailureIncident(redis);
  return {
    ...base,
    ...highlightCandidateDetails(selected),
    status: selected.isHighlighted ? "existing" : "existing_not_highlighted",
    ...(selected.isHighlighted
      ? {
          verificationResult: "highlighted",
          reconciliationOutcome: "complete",
        }
      : {}),
    notificationOutcome: "not_requested",
  };
}

async function refreshCandidateCompletion(
  reddit: RedditClient,
  redis: RedisClient,
  candidates: OnboardingGoalCandidate[],
  nowMs: number,
  mutationLease: CommunityGoalMutationLease,
): Promise<void> {
  let subscriberCount: number | undefined;
  for (const candidate of candidates) {
    if (
      candidate.classification === "tiny" ||
      candidate.classification === "cta"
    ) {
      continue;
    }
    // The SDK Post has no postData field (#225); discovery already read the
    // kind and height through getPostData.
    const goalData = await getSubGoalData(redis, candidate.postId, {
      postKind: candidate.postKind,
      postHeight: candidate.postHeight,
    });
    if (goalData.goal <= 0) continue;
    candidate.goal = goalData.goal;
    candidate.completedTime = goalData.completedTime;
    candidate.autoCreateNextGoal = goalData.autoCreateNextGoal;
    candidate.autoCreateNextGoalConfigured =
      goalData.autoCreateNextGoalConfigured;
    if (!candidate.completedTime && subscriberCount === undefined) {
      subscriberCount = (await reddit.getCurrentSubreddit())
        .numberOfSubscribers;
    }
    if (
      !candidate.completedTime &&
      subscriberCount !== undefined &&
      subscriberCount >= candidate.goal
    ) {
      candidate.completedTime = await checkCompletionStatus(
        reddit,
        redis,
        candidate.postId,
        {
          now: () => nowMs,
          scheduleAutomaticSuccessor: false,
          automaticSuccessorSuppression: "onboarding_reconciliation",
          mutationLease,
        },
      );
    }
  }
}

function summarizeSelectedHighlight(
  base: HighlightInventory,
  selection: Awaited<ReturnType<typeof selectManagedGoalHighlight>>,
  selected: OnboardingGoalCandidate,
  highlightedClassic: OnboardingGoalCandidate[],
  highlighted: Awaited<ReturnType<typeof reconcileSelectedManagedGoal>>,
): OnboardingHighlightEnsuranceResult {
  const removed = highlighted.highlightResult.removedManagedHighlightIds.filter(
    (postId) =>
      !highlighted.highlightResult.preservedHighlightIds.includes(postId),
  );
  base.classicPostsUnhighlighted.push(
    ...highlightedClassic
      .filter(({ postId }) => removed.includes(postId))
      .map(({ postId }) => postId),
  );
  base.protectedHighlightsPreserved = base.protectedHighlightsPreserved.filter(
    (postId) => !removed.includes(postId),
  );
  if (!highlighted.highlightResult.verifiedHighlighted) {
    base.unhighlightedEligiblePostIds.push(selected.postId);
  }
  const details = {
    ...reconciliationDetails(highlighted.highlightResult),
    highlightWriteAttempted: highlighted.highlightWriteAttempted,
    selectedVerifiedHighlighted:
      highlighted.highlightResult.verifiedHighlighted,
    notificationOutcome: highlighted.notificationOutcome,
    highlightSelectedPostId: selected.postId,
    managedHighlightsRemoved: removed,
  };
  return selection.latestCompleted && selection.eligiblePostIds.length === 0
    ? {
        ...completedHighlightInventory(
          base,
          selection.latestCompleted,
          selection.completedGoals,
        ),
        ...details,
      }
    : {
        ...base,
        ...highlightCandidateDetails(selected),
        status:
          highlighted.highlightResult.status === "highlighted"
            ? "existing"
            : "existing_not_highlighted",
        ...deferredCompletedHighlightInventory(selection),
        ...details,
      };
}

async function mapCompletedGoalsToActiveClassic(
  redis: RedisClient,
  {
    activeGoals,
    completedGoals,
  }: Awaited<ReturnType<typeof selectManagedGoalHighlight>>,
): Promise<void> {
  const newestActive = newestGoalCandidate(activeGoals);
  for (const completed of completedGoals) {
    if (await getUnretiredGoalSuccessor(redis, completed.postId)) continue;
    if (
      await saveLiveGoalSuccessor(redis, completed.postId, newestActive.postId)
    )
      await cancelAutoCreateNextGoal(redis, completed.postId);
  }
}

async function reconcileSelectedManagedGoal(
  options: Parameters<typeof reconcileCanonicalClassicGoal>[0] & {
    celebrationEndsAt: number | undefined;
  },
) {
  const { redis, selected, nowMs, celebrationEndsAt } = options;
  if (celebrationEndsAt !== undefined) {
    await scheduleHighlightRepair(redis, {
      nowMs,
      delayMs: Math.min(
        celebrationEndsAt - nowMs,
        recurringHighlightRepairIntervalMs,
      ),
      force: true,
      reason: "completed_goal_highlight_window_ends",
    });
  }
  // Sweep 08B: whether this goal's own highlight() ran, apart from the
  // discovery snapshot, so a log can tell a re-pin from an existing pin.
  const highlightWrite = { attempted: false };
  const result =
    selected.classification === "classic"
      ? await reconcileCanonicalClassicGoal({ ...options, highlightWrite })
      : await highlightExistingGoal({ ...options, highlightWrite });
  if (
    result.highlightResult.verifiedHighlighted &&
    result.highlightResult.issues.length === 0 &&
    (result.highlightResult.capacityOutcome === "slot_available" ||
      result.highlightResult.capacityOutcome === "managed_slot_freed")
  ) {
    await redis.del(highlightPermissionIncidentKey);
  }
  return { ...result, highlightWriteAttempted: highlightWrite.attempted };
}

async function reconcileCanonicalClassicGoal({
  reddit,
  redis,
  selected,
  nowMs,
  notifyOnFailure,
  scheduleRepairOnDegraded,
  highlightVerification,
  removableManagedPostIds,
  highlightWrite,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  selected: OnboardingGoalCandidate;
  nowMs: number;
  notifyOnFailure: boolean;
  scheduleRepairOnDegraded: boolean;
  highlightVerification?: Partial<HighlightVerificationOptions>;
  removableManagedPostIds: LinkId[];
  highlightWrite?: { attempted: boolean };
}): Promise<{
  highlightResult: HighlightResult;
  notificationOutcome: HighlightNotificationOutcome;
}> {
  const pointer = await getCanonicalGoalPointer(redis);
  const sameCanonical = pointer?.canonicalPostId === selected.postId;
  const contradiction = await checkCanonicalHighlightContradiction({
    reddit,
    redis,
    selected,
    nowMs,
    notifyOnFailure,
    sameCanonical,
  });
  if (contradiction) return contradiction;

  const reconciliation = await highlightExistingGoal({
    reddit,
    redis,
    selected,
    notifyOnFailure,
    scheduleRepairOnDegraded,
    removableManagedPostIds,
    nowMs,
    ...(highlightVerification ? { highlightVerification } : {}),
    ...(highlightWrite ? { highlightWrite } : {}),
  });
  if (
    reconciliation.highlightResult.status === "highlighted" &&
    reconciliation.highlightResult.issues.length === 0
  ) {
    await saveCanonicalGoalPointer(redis, {
      canonicalPostId: selected.postId,
      reconciledAt: nowMs,
    });
  }
  return reconciliation;
}

function reconciliationDetails(
  highlightResult: HighlightResult,
): Pick<
  OnboardingHighlightEnsuranceResult,
  | "verificationResult"
  | "reconciliationOutcome"
  | "failureCategories"
  | "capacityOutcome"
  | "capacityOnly"
  | "cleanupOutcome"
  | "rollbackOutcome"
  | "errorMessage"
> {
  return {
    verificationResult:
      highlightResult.status === "highlighted"
        ? "highlighted"
        : "not_highlighted",
    reconciliationOutcome:
      highlightResult.status === "not_highlighted"
        ? "failed"
        : highlightResult.issues.length > 0
          ? "degraded"
          : "complete",
    failureCategories: highlightResult.issues.map(({ category }) => category),
    capacityOutcome: highlightResult.capacityOutcome,
    capacityOnly: isCapacityOnlyHighlightFailure(highlightResult),
    cleanupOutcome: highlightResult.cleanupOutcome,
    rollbackOutcome: highlightResult.rollbackOutcome,
    ...(highlightResult.errorMessage
      ? { errorMessage: highlightResult.errorMessage }
      : {}),
  };
}

function logHighlightEnsurance(
  status: OnboardingHighlightEnsuranceResult["status"],
  result:
    | Omit<OnboardingHighlightEnsuranceResult, "status">
    | OnboardingHighlightEnsuranceResult,
  reconciliationContext: HighlightReconciliationContext,
): void {
  // Sweep 08A (R-W6-02): a degraded or failed write reaches a warn/error
  // filter. A goal left unhighlighted with no write attempted (a paused
  // removed goal) is a policy decision and stays at info.
  const level =
    result.reconciliationOutcome === "degraded" ||
    result.reconciliationOutcome === "failed"
      ? "warn"
      : "info";
  logDiagnostic(level, "onboarding_goal_highlight_ensurance_completed", {
    workflow: "onboarding_highlight_ensurance",
    phase: "reconcile",
    reconciliationContext,
    outcome: status,
    candidateCount: result.candidateCount,
    selectedPostId: result.postId ?? "none",
    selectedType: result.classification ?? "none",
    highlightSelectedPostId: result.highlightSelectedPostId ?? "none",
    // Sweep 08A: an already pinned goal is not reported as a re-pin.
    selectedWasAlreadyHighlighted: result.selectedWasAlreadyHighlighted,
    managedHighlightsRemoved:
      result.managedHighlightsRemoved?.join(",") || "none",
    highlightedClassicCount: result.highlightedClassicCount,
    highlightedProtectedCount: result.highlightedProtectedCount,
    highlightedAmbiguousCount: result.highlightedAmbiguousCount,
    classicPostsUnhighlighted:
      result.classicPostsUnhighlighted.join(",") || "none",
    protectedHighlightsPreserved:
      result.protectedHighlightsPreserved.join(",") || "none",
    eligiblePostIds: result.eligiblePostIds.join(",") || "none",
    unhighlightedEligiblePostIds:
      result.unhighlightedEligiblePostIds.join(",") || "none",
    verificationResult: result.verificationResult ?? "not_attempted",
    reconciliationOutcome: result.reconciliationOutcome ?? "not_attempted",
    failureCategories: result.failureCategories?.join(",") || "none",
    capacityOutcome: result.capacityOutcome ?? "not_attempted",
    cleanupOutcome: result.cleanupOutcome ?? "not_attempted",
    rollbackOutcome: result.rollbackOutcome ?? "not_attempted",
    notificationOutcome: result.notificationOutcome ?? "not_requested",
  });
}
