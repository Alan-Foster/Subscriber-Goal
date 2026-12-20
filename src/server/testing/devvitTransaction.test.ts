import { expect, it } from "vitest";
import { FakeRedisImpl } from "./faultHarness";

it("runs a transaction and then rejects it when a reply is nil (S12)", async () => {
  const redis = new FakeRedisImpl();
  await redis.set("taken", "first");
  const tx = await redis.watch("other");
  await tx.multi();
  await tx.hIncrBy("counts", "loads", 1);
  await tx.set("taken", "second", { nx: true });
  await tx.set("later", "written");

  await expect(tx.exec()).rejects.toThrow(
    "2 UNKNOWN: unable to transform result of command 2 of 3 in transaction: valkey nil message",
  );
  expect(await redis.get("taken")).toBe("first");
  expect(await redis.hGet("counts", "loads")).toBe("1");
  expect(await redis.get("later")).toBe("written");
});

it("accepts SET NX when the key is missing", async () => {
  const redis = new FakeRedisImpl();
  const tx = await redis.watch("other");
  await tx.multi();
  await tx.set("free", "first", { nx: true });
  await expect(tx.exec()).resolves.toEqual(["OK"]);
});
