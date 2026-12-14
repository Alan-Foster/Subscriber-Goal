import { expect, it, onTestFinished, vi } from "vitest";
import { FakeRedisImpl } from "../testing/faultHarness";
import {
  recordAndRunLifecycleSetup,
  recoverAppLifecycleSetup,
} from "./lifecycleSetupRecovery";

it("preserves a lifecycle retry at the budget boundary and logs exhaustion once (#425)", async () => {
  const redis = new FakeRedisImpl() as never;
  const failure = new Error("repair temporarily unavailable");
  const run = vi.fn().mockRejectedValue(failure);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());

  await expect(
    recordAndRunLifecycleSetup(redis, { lifecycleSource: "install" }, run),
  ).rejects.toThrow(failure);
  await expect(recoverAppLifecycleSetup(redis, run, Date.now())).resolves.toBe(
    "budget",
  );
  expect(run).toHaveBeenCalledOnce();

  const retry = () => recoverAppLifecycleSetup(redis, run, Date.now() + 25_000);
  for (let attempt = 0; attempt < 4; attempt++) {
    await expect(retry()).resolves.toBe("retry");
  }
  await expect(retry()).resolves.toBe("exhausted");
  await expect(retry()).resolves.toBe("not_due");
  expect(run).toHaveBeenCalledTimes(5);
  expect(
    log.mock.calls
      .map(([line]) => String(line))
      .filter((line) =>
        line.includes('"event":"app_lifecycle_setup_exhausted"'),
      ),
  ).toHaveLength(1);
});
