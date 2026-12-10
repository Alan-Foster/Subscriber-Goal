import { logDiagnostic } from "../../shared/diagnostics";

// #348 (R-W5-16): completion-check outcomes that used to leave no trace.
// Kept out of subGoalData.ts, which is over the 1,500-line limit.
const workflow = "sub_goal_completion";

/** One line after a busy community lease made the check wait. */
export function logCompletionLeaseWait(
  postId: string,
  waitedMs: number,
  outcome: "completed_by_other" | "gave_up",
): void {
  logDiagnostic(
    outcome === "gave_up" ? "warn" : "info",
    "completion_waiting_for_lease",
    {
      workflow,
      phase: "lease_wait",
      postId,
      waitedMs,
      outcome,
    },
  );
}

export function logGoalCompleted(
  postId: string,
  goal: number,
  completedTime: number,
): void {
  logDiagnostic("info", "goal_completed", {
    workflow,
    phase: "persist",
    postId,
    goal,
    completedTime,
  });
}
