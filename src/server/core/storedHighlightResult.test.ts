import { describe, expect, it } from "vitest";
import { normalizeStoredHighlightResult } from "./storedHighlightResult";

describe("normalizeStoredHighlightResult", () => {
  it("reads a legacy pinned result and fills in the missing fields", () => {
    expect(
      normalizeStoredHighlightResult({ status: "pinned" }, "t3_abc"),
    ).toEqual({
      status: "highlighted",
      selectedPostId: "t3_abc",
      verifiedHighlighted: true,
      issues: [],
      capacityOutcome: "not_needed",
      cleanupOutcome: "not_needed",
      removedManagedHighlightIds: [],
      preservedHighlightIds: [],
      rollbackOutcome: "not_needed",
    });
  });

  it("preserves current fields and prefers current verification over legacy verification", () => {
    const stored = {
      status: "highlighted",
      selectedPostId: "t3_selected",
      verifiedHighlighted: false,
      selectedPosition: 0,
      capacityOutcome: "managed_slot_freed",
      cleanupOutcome: "completed",
      removedManagedHighlightIds: ["t3_removed"],
      preservedHighlightIds: ["t3_preserved"],
      rollbackOutcome: "restored",
      issues: [],
    };
    expect(
      normalizeStoredHighlightResult(
        { ...stored, verifiedStickied: true },
        "t3_abc",
      ),
    ).toEqual(stored);
  });

  it("converts a legacy failure without an issues array", () => {
    const result = normalizeStoredHighlightResult(
      {
        status: "not_pinned",
        verifiedStickied: false,
        failureCategory: "permission",
        errorMessage: "Cannot pin post",
      },
      "t3_abc",
    );
    expect(result).toMatchObject({
      status: "not_highlighted",
      verifiedHighlighted: false,
      failureCategory: "permission",
      errorMessage: "Cannot pin post",
      issues: [
        {
          category: "permission",
          message: "Cannot pin post",
          postId: "t3_abc",
        },
      ],
    });
  });

  it("discards reorder issues and rebuilds the failure details from retained issues", () => {
    const issues = [
      { category: "capacity", message: "No open slot" },
      { category: "cleanup", message: "Could not remove post" },
    ];
    const result = normalizeStoredHighlightResult(
      {
        status: "not_highlighted",
        failureCategory: "reorder",
        errorMessage: "Reorder failure",
        issues: [
          { category: "reorder", message: "Reorder failure" },
          ...issues,
        ],
      },
      "t3_abc",
    );
    expect(result).toMatchObject({
      issues,
      failureCategory: "capacity",
      errorMessage: "No open slot Could not remove post",
    });

    const reorderOnly = normalizeStoredHighlightResult(
      {
        status: "not_highlighted",
        failureCategory: "reorder",
        errorMessage: "Reorder failure",
      },
      "t3_abc",
    );
    expect(reorderOnly.issues).toEqual([]);
    expect(reorderOnly).not.toHaveProperty("failureCategory");
    expect(reorderOnly).not.toHaveProperty("errorMessage");
  });
});
