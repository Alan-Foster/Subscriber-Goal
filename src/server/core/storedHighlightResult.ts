import type { HighlightResult } from "../utils/communityHighlights";
import type { GoalPost } from "./subscriberGoalCreationModel";

type StoredHighlightResult = {
  status?: unknown;
  errorMessage?: unknown;
  verifiedStickied?: unknown;
  verifiedHighlighted?: unknown;
  failureCategory?: unknown;
  issues?: unknown;
  selectedPostId?: unknown;
};

export function normalizeStoredHighlightResult(
  value: unknown,
  postId: `t3_${string}`,
): HighlightResult {
  const legacy = value as StoredHighlightResult;
  const status =
    legacy?.status === "pinned"
      ? "highlighted"
      : legacy?.status === "not_pinned"
        ? "not_highlighted"
        : legacy?.status === "highlighted"
          ? "highlighted"
          : "not_highlighted";
  const verifiedHighlighted =
    typeof legacy.verifiedHighlighted === "boolean"
      ? legacy.verifiedHighlighted
      : typeof legacy.verifiedStickied === "boolean"
        ? legacy.verifiedStickied
        : status === "highlighted";
  const { issues, failureCategory, errorMessage } =
    normalizeStoredHighlightIssues(legacy, postId);
  const current = value as Partial<HighlightResult>;
  return {
    status,
    selectedPostId:
      typeof legacy.selectedPostId === "string"
        ? (legacy.selectedPostId as `t3_${string}`)
        : postId,
    verifiedHighlighted,
    issues,
    ...(typeof current.selectedPosition === "number"
      ? { selectedPosition: current.selectedPosition }
      : {}),
    capacityOutcome: current.capacityOutcome ?? "not_needed",
    cleanupOutcome: current.cleanupOutcome ?? "not_needed",
    removedManagedHighlightIds: current.removedManagedHighlightIds ?? [],
    preservedHighlightIds: current.preservedHighlightIds ?? [],
    rollbackOutcome: current.rollbackOutcome ?? "not_needed",
    ...(failureCategory ? { failureCategory } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function normalizeStoredHighlightIssues(
  legacy: StoredHighlightResult,
  postId: GoalPost["id"],
) {
  const storedFailureCategory =
    typeof legacy.failureCategory === "string"
      ? (legacy.failureCategory as HighlightResult["failureCategory"])
      : undefined;
  const storedErrorMessage =
    typeof legacy.errorMessage === "string" ? legacy.errorMessage : undefined;
  const storedIssues = Array.isArray(legacy.issues)
    ? (legacy.issues as HighlightResult["issues"])
    : storedFailureCategory && storedErrorMessage
      ? [
          {
            category: storedFailureCategory,
            message: storedErrorMessage,
            postId,
          },
        ]
      : [];
  const issues = storedIssues.filter(
    ({ category }) => String(category) !== "reorder",
  );
  const hadReorderIssue =
    legacy.failureCategory === "reorder" ||
    issues.length !== storedIssues.length;
  const failureCategory = hadReorderIssue
    ? issues[0]?.category
    : storedFailureCategory;
  const errorMessage = hadReorderIssue
    ? issues.map(({ message }) => message).join(" ")
    : storedErrorMessage;
  return { issues, failureCategory, errorMessage };
}
