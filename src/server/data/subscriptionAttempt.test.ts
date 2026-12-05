import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../types";
import {
  getSubscriptionAcceptanceEvidence,
  hasSubscriptionAttemptReceipt,
  isValidSubscriptionAttemptId,
  serializeSubscriptionAcceptanceEvidence,
  storeSubscriptionAttemptReceipt,
  subscriptionAcceptanceKey,
  subscriptionAttemptReceiptTtlMs,
} from "./subscriptionAttempt";

const attemptId = "123e4567-e89b-42d3-a456-426614174000";

describe("subscription attempt receipts", () => {
  it("validates UUID attempt IDs", () => {
    expect(isValidSubscriptionAttemptId(attemptId)).toBe(true);
    expect(isValidSubscriptionAttemptId("not-an-attempt-id")).toBe(false);
    expect(isValidSubscriptionAttemptId(undefined)).toBe(false);
  });

  it("stores a receipt with a two-minute expiration", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const set = vi.fn().mockResolvedValue("OK");

    await storeSubscriptionAttemptReceipt(
      { set },
      attemptId,
      "t3_post",
      "t2_user",
    );

    expect(set).toHaveBeenCalledWith(
      `subscription_attempt:${attemptId}`,
      expect.stringMatching(
        /^\{"postId":"t3_post","userId":"sha256:[0-9a-f]{64}"\}$/,
      ),
      { expiration: new Date(1_000 + subscriptionAttemptReceiptTtlMs) },
    );
    vi.useRealTimers();
  });

  it("requires the receipt to match both user and post", async () => {
    const get = vi
      .fn()
      .mockResolvedValue(
        JSON.stringify({ postId: "t3_post", userId: "t2_user" }),
      );
    const redis = { get } as unknown as RedisClient;

    await expect(
      hasSubscriptionAttemptReceipt(redis, attemptId, "t3_post", "t2_user"),
    ).resolves.toBe(true);
    await expect(
      hasSubscriptionAttemptReceipt(redis, attemptId, "t3_other", "t2_user"),
    ).resolves.toBe(false);
    await expect(
      hasSubscriptionAttemptReceipt(redis, attemptId, "t3_post", "t2_other"),
    ).resolves.toBe(false);
    await expect(
      hasSubscriptionAttemptReceipt(redis, attemptId, "t3_post", null),
    ).resolves.toBe(false);
  });

  it("uses durable acceptance evidence when the receipt is missing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const evidence = serializeSubscriptionAcceptanceEvidence(
      attemptId,
      "t3_post",
      "t2_user",
      1_000,
    );
    expect(evidence.value).not.toContain("t2_user");
    const get = vi.fn(async (key: string) =>
      key === subscriptionAcceptanceKey(attemptId) ? evidence.value : undefined,
    );

    await expect(
      hasSubscriptionAttemptReceipt({ get }, attemptId, "t3_post", "t2_user"),
    ).resolves.toBe(true);
    vi.setSystemTime(evidence.expiresAt + 1);
    await expect(
      hasSubscriptionAttemptReceipt({ get }, attemptId, "t3_post", "t2_user"),
    ).resolves.toBe(false);
    vi.useRealTimers();
  });

  it("treats an expired or malformed receipt as unconfirmed", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("not-json");
    const redis = { get } as unknown as RedisClient;
    await expect(
      hasSubscriptionAttemptReceipt(redis, attemptId, "t3_post", "t2_user"),
    ).resolves.toBe(false);
    await expect(
      hasSubscriptionAttemptReceipt(redis, attemptId, "t3_post", "t2_user"),
    ).resolves.toBe(false);
  });

  it("logs valid JSON with malformed fields, and keeps mismatch and expiry quiet", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const valid = serializeSubscriptionAcceptanceEvidence(
      attemptId,
      "t3_post",
      "t2_user",
      Date.now(),
    ).value;
    const expired = serializeSubscriptionAcceptanceEvidence(
      attemptId,
      "t3_post",
      "t2_user",
      Date.now() - 10 * subscriptionAttemptReceiptTtlMs,
    ).value;
    const get = vi
      .fn()
      .mockResolvedValueOnce('{"postId":"t3_post","acceptedAt":"soon"}')
      .mockResolvedValueOnce(valid)
      .mockResolvedValueOnce(expired)
      // Receipt with a wrong-typed field, then the acceptance fallback read.
      .mockResolvedValueOnce('{"postId":7}')
      .mockResolvedValueOnce(expired);
    const redis = { get } as unknown as RedisClient;
    try {
      const read = (postId: string) =>
        getSubscriptionAcceptanceEvidence(redis, attemptId, postId, "t2_user");
      await expect(read("t3_post")).resolves.toBeUndefined();
      await expect(read("t3_other")).resolves.toBeUndefined();
      await expect(read("t3_post")).resolves.toBeUndefined();
      await expect(
        hasSubscriptionAttemptReceipt(redis, attemptId, "t3_post", "t2_user"),
      ).resolves.toBe(false);

      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        /persisted_record_shape_invalid.*"phase":"acceptance_decode"/,
      );
      expect(lines[1]).toMatch(
        /persisted_record_shape_invalid.*"phase":"receipt_decode"/,
      );
    } finally {
      warn.mockRestore();
    }
  });
});
