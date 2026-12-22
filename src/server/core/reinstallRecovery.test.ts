import { it, expect, vi } from "vitest";
import { createFaultWorld } from "../testing/faultHarness";
import type { RedditClient, RedisClient } from "../types";
import { getOnboardingEligibility } from "./onboardingEligibility";
import { offerReinstallRecovery } from "./reinstallRecovery";

function fixture(count = 2) {
  const world = createFaultWorld();
  const notify = () =>
    offerReinstallRecovery(
      world.reddit as unknown as RedditClient,
      world.redis as unknown as RedisClient,
      { id: "t5_test", language: "en" },
      getOnboardingEligibility({ numberOfSubscribers: count, type: "public" }),
    );
  return { ...world, notify };
}
it.each([2, 1500, 0])(
  "offers a single manual review for %i members across concurrent installs and replay",
  async (count) => {
    const { notify, redditImpl, plan } = fixture(count);
    await Promise.all([notify(), notify()]);
    await notify();
    expect(redditImpl.modmailNotifications).toHaveLength(1);
    const message = redditImpl.modmailNotifications[0]!;
    expect(message.subredditId).toBe("t5_test");
    expect(message.bodyMarkdown).toContain("Sub Goal - Create a New Goal");
    expect(message.bodyMarkdown.includes("1000")).toBe(count === 2);
    expect(message.bodyMarkdown).toContain("before unpinning");
    expect(plan.calls("reddit", "submitCustomPost")).toHaveLength(0);
  },
);
it.each(["throw", "commit-then-throw"] as const)(
  "keeps a delivery claim on %s",
  async (mode) => {
    const { notify, redditImpl, plan } = fixture();
    const warn = vi.spyOn(console, "warn");
    plan.add({ target: "reddit", method: "createModNotification", mode });
    await notify();
    await notify();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("reinstall_review_failed"),
    );
    expect(plan.calls("reddit", "createModNotification")).toHaveLength(1);
    expect(redditImpl.modmailNotifications).toHaveLength(
      mode === "throw" ? 0 : 1,
    );
  },
);
it("does not send on claim failure and allows a later successful install", async () => {
  const { notify, redditImpl, plan } = fixture();
  plan.add({ target: "redis", method: "set" });
  await notify();
  expect(redditImpl.modmailNotifications).toHaveLength(0);
  await notify();
  expect(redditImpl.modmailNotifications).toHaveLength(1);
});
