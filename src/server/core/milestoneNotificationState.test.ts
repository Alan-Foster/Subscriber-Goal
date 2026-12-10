import { describe, expect, it, vi } from "vitest";
import {
  parseState,
  type MilestoneNotificationPageState,
} from "./milestoneNotificationState";

const page: MilestoneNotificationPageState = {
  version: 2,
  job: {
    campaign: "milestone-completed",
    postId: "t3_abc",
    completedTime: 1000,
    cursor: "",
    attemptedRecipients: 0,
  },
  phase: "confirmed",
  updatedAt: 2000,
  recipients: [{ userId: "t2_abc", link: "t3_abc", data: { goalText: "500" } }],
  continuation: "pending",
  recoveryAttempts: 1,
};

describe("milestone notification state", () => {
  it("reads a stored page with or without optional metadata", () => {
    expect(parseState(JSON.stringify(page))).toEqual(page);
    const { version, job, phase, updatedAt } = page;
    const minimalPage = { version, job, phase, updatedAt };
    expect(parseState(JSON.stringify(minimalPage))).toEqual(minimalPage);
  });

  it("treats absent state as missing", () => {
    expect(parseState(undefined)).toBeUndefined();
  });

  it.each([
    ["invalid JSON", "{"],
    ["unknown phase", JSON.stringify({ ...page, phase: "sending" })],
    [
      "invalid optional metadata",
      JSON.stringify({ ...page, claimUntil: "2000" }),
    ],
    [
      "invalid continuation",
      JSON.stringify({ ...page, continuation: "queued" }),
    ],
    [
      "invalid child job",
      JSON.stringify({
        ...page,
        child: { ...page.job, attemptedRecipients: -1 },
      }),
    ],
    [
      "non-string recipient data",
      JSON.stringify({
        ...page,
        recipients: [
          { userId: "t2_abc", link: "t3_abc", data: { goalText: 500 } },
        ],
      }),
    ],
  ])("rejects and logs %s", (_description, raw) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(parseState(raw)).toBeUndefined();
      expect(error).toHaveBeenCalledOnce();
      expect(error.mock.calls.flat().join(" ")).toContain(
        "milestone_notification_state_invalid",
      );
    } finally {
      error.mockRestore();
    }
  });
});
