import { describe, expect, it } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import { runWatchedTransaction } from "./watchedTransaction";

const conflict = () => new Error("2 UNKNOWN: redis: transaction failed");

describe("runWatchedTransaction", () => {
  it.each([null, [], conflict()])("retries a %s conflict", async (outcome) => {
    const impl = new FakeRedisImpl();
    let attempt = 0;
    const originalWatch = impl.watch.bind(impl);
    impl.watch = async (...keys: string[]) => {
      const tx = await originalWatch(...keys);
      attempt += 1;
      if (attempt !== 1) return tx;
      return {
        ...tx,
        exec: async () => outcome as unknown[],
      };
    };

    await expect(
      runWatchedTransaction({
        redis: impl as unknown as RedisClient,
        keys: ["state"],
        attempts: 2,
        prepare: () => ({
          result: "done",
          write: async (tx) => {
            await tx.set("state", "ok");
          },
        }),
        exhaustedError: () => new Error("exhausted"),
      }),
    ).resolves.toBe("done");
    expect(await impl.get("state")).toBe("ok");
  });

  it("rethrows unrelated errors without retrying or writing", async () => {
    const impl = new FakeRedisImpl();
    let watches = 0;
    const originalWatch = impl.watch.bind(impl);
    impl.watch = async (...keys: string[]) => {
      watches += 1;
      const tx = await originalWatch(...keys);
      return {
        ...tx,
        exec: async () => {
          throw new Error("ECONNRESET");
        },
      };
    };

    await expect(
      runWatchedTransaction({
        redis: impl as unknown as RedisClient,
        keys: ["state"],
        attempts: 5,
        prepare: () => ({
          result: "done",
          write: async (tx) => {
            await tx.set("state", "bad");
          },
        }),
        exhaustedError: () => new Error("exhausted"),
      }),
    ).rejects.toThrow("ECONNRESET");
    expect(watches).toBe(1);
    expect(await impl.get("state")).toBeUndefined();
  });
});
