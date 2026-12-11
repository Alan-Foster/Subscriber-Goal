import { describe, expect, it, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import type { RedisClient } from "../types";
import {
  execWatchedTransaction,
  runWatchedTransaction,
} from "./watchedTransaction";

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

  it("runs beforeAttempt before every WATCH and stops when it throws", async () => {
    const impl = new FakeRedisImpl();
    const events: string[] = [];
    const originalWatch = impl.watch.bind(impl);
    impl.watch = async (...keys: string[]) => {
      events.push("watch");
      const tx = await originalWatch(...keys);
      return { ...tx, exec: async () => [] as unknown[] };
    };
    let checks = 0;

    await expect(
      runWatchedTransaction({
        redis: impl as unknown as RedisClient,
        keys: ["state"],
        attempts: 3,
        prepare: () => ({
          result: "done",
          write: async (tx) => {
            await tx.set("state", "bad");
          },
        }),
        exhaustedError: () => new Error("exhausted"),
        beforeAttempt: () => {
          checks += 1;
          events.push("check");
          if (checks === 2) throw new Error("out of time");
        },
      }),
    ).rejects.toThrow("out of time");
    expect(events).toEqual(["check", "watch", "check"]);
    expect(await impl.get("state")).toBeUndefined();
  });
});

describe("execWatchedTransaction", () => {
  const tx = (exec: () => Promise<unknown[]>) => ({
    exec: vi.fn(exec),
    discard: vi.fn(async () => undefined),
  });

  it("returns the EXEC result when the transaction commits", async () => {
    const committed = tx(async () => ["OK"]);
    await expect(execWatchedTransaction(committed)).resolves.toEqual(["OK"]);
    expect(committed.discard).not.toHaveBeenCalled();
  });

  it("reports a thrown WATCH conflict as an empty result", async () => {
    const conflicted = tx(async () => {
      throw conflict();
    });
    await expect(execWatchedTransaction(conflicted)).resolves.toEqual([]);
    expect(conflicted.exec).toHaveBeenCalledOnce();
    expect(conflicted.discard).toHaveBeenCalledOnce();
  });

  it("still reports the conflict when discard fails", async () => {
    const conflicted = {
      exec: async () => {
        throw conflict();
      },
      discard: async () => {
        throw new Error("no transaction");
      },
    };
    await expect(execWatchedTransaction(conflicted)).resolves.toEqual([]);
  });

  it("rethrows other errors without retrying or discarding", async () => {
    const failed = tx(async () => {
      throw new Error("13 INTERNAL: upstream unavailable");
    });
    await expect(execWatchedTransaction(failed)).rejects.toThrow(
      "upstream unavailable",
    );
    expect(failed.exec).toHaveBeenCalledOnce();
    expect(failed.discard).not.toHaveBeenCalled();
  });
});
