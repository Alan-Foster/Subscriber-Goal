import {
  createDevvitTest,
  type DevvitFixtures,
} from "@devvit/test/server/vitest";
import {
  reddit,
  redis,
  scheduler,
  ScheduledActionManager as Manager,
  type FlairTemplate,
} from "@devvit/web/server";
import { afterEach, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { diagnosticLines } from "../testing/diagnosticLines";
import { processDueAppRepair, scheduleAppRepair } from "./appRepair";
import { expectedScheduledJobs } from "./schedulerJobCleanup";

const test = createDevvitTest();
type SchedulerMock = DevvitFixtures["mocks"]["scheduler"];

afterEach(() => vi.restoreAllMocks());

async function stubHarnessGaps() {
  const subreddit = await reddit.getCurrentSubreddit();
  Object.defineProperty(subreddit, "numberOfSubscribers", { value: 5_000 });
  vi.spyOn(reddit, "getCurrentSubreddit").mockResolvedValue(subreddit);
  const subredditMethods = Object.getPrototypeOf(subreddit) as typeof subreddit;
  vi.spyOn(subredditMethods, "getHighlightedPosts").mockResolvedValue([]);
  vi.spyOn(reddit, "getAppUser").mockResolvedValue({
    username: "testuser",
    getModPermissionsForSubreddit: async () => ["all"],
  } as unknown as NonNullable<Awaited<ReturnType<typeof reddit.getAppUser>>>);
  vi.spyOn(reddit, "searchPosts").mockReturnValue({
    all: async () => [],
  } as unknown as ReturnType<typeof reddit.searchPosts>);
  const recentPosts = reddit.getNewPosts({ subredditName: subreddit.name });
  vi.spyOn(recentPosts, "all").mockResolvedValue([]);
  vi.spyOn(reddit, "getNewPosts").mockReturnValue(recentPosts);
  const template = {
    id: "test-goal-flair",
    text: "Subscriber Goal",
    textColor: "light",
    backgroundColor: "#FF4500",
    allowableContent: "text",
    modOnly: true,
    maxEmojis: 0,
    allowUserEdits: false,
    delete: vi.fn<FlairTemplate["delete"]>(),
    edit: vi.fn<FlairTemplate["edit"]>(),
  } satisfies Pick<FlairTemplate, keyof FlairTemplate>;
  vi.spyOn(reddit, "getPostFlairTemplates").mockResolvedValue([
    template as unknown as FlairTemplate,
  ]);
}

async function seedInventory(mock: SchedulerMock, nowMs: number) {
  const cron = (type: string, value: string, manager: Manager) =>
    mock.plugin.Schedule({ action: { type }, cron: value, manager });
  const oneOff = (type: string) =>
    mock.plugin.Schedule({
      action: { type },
      when: new Date(nowMs + 60_000),
      manager: Manager.USER,
    });

  const [manifest, poll, blocks, delivery, milestone, unrelated, mystery] =
    await Promise.all([
      cron("posts-updater-job", "*/1 * * * *", Manager.DEVVIT_JSON),
      cron("invite-new-subs-poll-job", "*/5 * * * *", Manager.DEVVIT_JSON),
      cron("postsUpdaterJob", "* * * * *", Manager.MANAGER_UNSPECIFIED),
      oneOff("invite-new-subs-delivery-job"),
      oneOff("milestone-notification-job"),
      oneOff("some-unknown-job"),
      cron("mystery-job", "* * * * *", Manager.UNRECOGNIZED),
    ]);
  return { manifest, poll, blocks, delivery, milestone, unrelated, mystery };
}

test("01A fixture completes due repair with only the approved harness stubs", async ({
  mocks,
}) => {
  const nowMs = Date.now();
  const jobs = await seedInventory(mocks.scheduler, nowMs);
  await stubHarnessGaps();

  expect(
    (await scheduler.listJobs([Manager.DEVVIT_JSON])).map((job) => job.id),
  ).toEqual([jobs.manifest.id, jobs.poll.id]);
  expect(
    (await scheduler.listJobs([Manager.MANAGER_UNSPECIFIED])).map(
      (job) => job.id,
    ),
  ).toEqual([jobs.blocks.id]);
  expect(
    (await scheduler.listJobs([Manager.USER])).map((job) => job.id),
  ).toEqual([jobs.delivery.id, jobs.milestone.id, jobs.unrelated.id]);
  expect((await scheduler.listJobs()).map((job) => job.id)).toContain(
    jobs.mystery.id,
  );
  await scheduleAppRepair(redis, nowMs, 0, {
    force: true,
    reason: "lifecycle_upgrade",
  });
  const outcome = await processDueAppRepair({ reddit, redis, nowMs });

  expect(outcome).toBe("complete");
});

const cleanupKey = "scheduler_job_cleanup_v1";
const unavailable = () => new Error("13 INTERNAL: upstream unavailable");

async function cleanupFixture(mock: SchedulerMock) {
  let nowMs = Date.now();
  const jobs = await seedInventory(mock, nowMs);
  await stubHarnessGaps();
  const initialJobs = mock.getScheduledActions();
  return {
    jobs,
    snapshot: () => mock.getScheduledActions(),
    protectedJobs: initialJobs.filter(
      ({ id }) => id !== jobs.blocks.id && id !== jobs.delivery.id,
    ),
    initialJobs,
    async run() {
      nowMs += 1_000;
      await scheduleAppRepair(redis, nowMs, 0, {
        force: true,
        reason: "lifecycle_upgrade",
      });
      return processDueAppRepair({ reddit, redis, nowMs });
    },
  };
}

test("cancels exactly the verified obsolete jobs, confirms absence and skips on replay", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  const list = vi.spyOn(scheduler, "listJobs");
  const cancel = vi.spyOn(scheduler, "cancelJob");
  const info = vi.spyOn(console, "info");
  expect(await fixture.run()).toBe("complete");
  expect(list).toHaveBeenCalledWith([Manager.DEVVIT_JSON]);
  expect(list).toHaveBeenCalledWith([Manager.USER]);
  expect(list).toHaveBeenCalledWith([Manager.MANAGER_UNSPECIFIED]);
  expect(
    list.mock.calls.filter(([filter]) => filter === undefined),
  ).toHaveLength(2);
  expect(cancel.mock.calls.map(([id]) => id).sort()).toEqual(
    [fixture.jobs.blocks.id, fixture.jobs.delivery.id].sort(),
  );
  expect(fixture.snapshot()).toEqual(fixture.protectedJobs);
  expect(await redis.hGetAll(cleanupKey)).toEqual({});
  expect(info).toHaveBeenCalledWith(expect.stringContaining('"cancelled":2'));
  expect(info).toHaveBeenCalledWith(
    expect.stringContaining('"reason":"unknown_manager"'),
  );
  expect(info).toHaveBeenCalledWith(
    expect.stringContaining('"reason":"manifest_managed"'),
  );

  cancel.mockClear();
  expect(await fixture.run()).toBe("complete");
  expect(cancel).not.toHaveBeenCalled();
  expect(fixture.snapshot()).toEqual(fixture.protectedJobs);
  expect(info).toHaveBeenCalledWith(
    expect.stringContaining('"reason":"nothing_to_cancel"'),
  );
});

for (const [filter, label] of [
  [Manager.DEVVIT_JSON, "DEVVIT_JSON"],
  [Manager.USER, "USER"],
  [Manager.MANAGER_UNSPECIFIED, "MANAGER_UNSPECIFIED"],
  [undefined, "all"],
] as const) {
  test(`does not cancel after S7 on initial ${label} listing and recovers next repair`, async ({
    mocks,
  }) => {
    const fixture = await cleanupFixture(mocks.scheduler);
    const realList = scheduler.listJobs.bind(scheduler);
    const fault = vi
      .fn<() => Promise<never>>()
      .mockRejectedValueOnce(unavailable());
    let pending = true;
    vi.spyOn(scheduler, "listJobs").mockImplementation((managers) => {
      if (
        pending &&
        (filter === undefined ? !managers : managers?.[0] === filter)
      ) {
        pending = false;
        return fault();
      }
      return realList(managers);
    });
    const cancel = vi.spyOn(scheduler, "cancelJob");
    const warn = vi.spyOn(console, "warn");
    expect(await fixture.run()).toBe("complete");
    expect(
      fault,
      "the targeted listing must actually receive S7",
    ).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(fixture.snapshot()).toEqual(fixture.initialJobs);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`"filter":"${label}"`),
    );
    expect(await fixture.run()).toBe("complete");
    expect(fixture.snapshot()).toEqual(fixture.protectedJobs);
  });
}

for (const reason of [
  "throw",
  "still listed",
  "confirmation list fails",
] as const) {
  test(`counts ${reason} as uncertain and checks it on the next repair`, async ({
    mocks,
  }) => {
    const fixture = await cleanupFixture(mocks.scheduler);
    const target = fixture.jobs.blocks.id;
    const realCancel = scheduler.cancelJob.bind(scheduler);
    const realList = scheduler.listJobs.bind(scheduler);
    const warn = vi.spyOn(console, "warn");
    const info = vi.spyOn(console, "info");
    const cut = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(async () => {
        if (reason === "throw") throw unavailable();
        if (reason === "confirmation list fails") {
          await realCancel(target);
          vi.spyOn(scheduler, "listJobs")
            .mockRejectedValueOnce(unavailable())
            .mockImplementation(realList);
        }
      })
      .mockImplementation(() => realCancel(target));
    vi.spyOn(scheduler, "cancelJob").mockImplementation((id) =>
      id === target ? cut() : realCancel(id),
    );

    expect(await fixture.run()).toBe("complete");
    expect(
      cut,
      "the eligible job must reach the injected cancellation boundary",
    ).toHaveBeenCalledOnce();
    const recorded = await redis.hGet(cleanupKey, target);
    expect(JSON.parse(recorded ?? "null")).toMatchObject({
      name: "postsUpdaterJob",
      attempts: 1,
      firstSeenMs: expect.any(Number),
      lastError: expect.any(String),
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"attempts":1'));
    expect(info).not.toHaveBeenCalledWith(
      expect.stringContaining(
        `"id":"${target}","name":"postsUpdaterJob","manager":"MANAGER_UNSPECIFIED","cron":"* * * * *","outcome":"cancelled"`,
      ),
    );
    expect(fixture.snapshot().some(({ id }) => id === target)).toBe(
      reason !== "confirmation list fails",
    );
    expect(await fixture.run()).toBe("complete");
    expect(cut).toHaveBeenCalledTimes(
      reason === "confirmation list fails" ? 1 : 2,
    );
    expect(fixture.snapshot()).toEqual(fixture.protectedJobs);
    expect(await redis.hGetAll(cleanupKey)).toEqual({});
  });
}

test("keeps a job whose attempt history is unreadable and still cleans the others (#344)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  const target = fixture.jobs.blocks.id;
  await redis.hSet(cleanupKey, { [target]: "{not json" });
  const warn = vi.spyOn(console, "warn");

  expect(await fixture.run()).toBe("complete");

  const remaining = fixture.snapshot().map(({ id }) => id);
  expect(remaining).toContain(target);
  expect(remaining).not.toContain(fixture.jobs.delivery.id);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('"reason":"attempt_history_unreadable"'),
  );
});

test("exhausts one ID after five uncertain attempts and preserves first-seen time", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  const target = fixture.jobs.blocks.id;
  const realCancel = scheduler.cancelJob.bind(scheduler);
  const failingCancel = vi
    .fn<() => Promise<void>>()
    .mockRejectedValue(unavailable());
  vi.spyOn(scheduler, "cancelJob").mockImplementation((id) =>
    id === target ? failingCancel() : realCancel(id),
  );
  const info = vi.spyOn(console, "info");

  expect(await fixture.run()).toBe("complete");
  expect(
    failingCancel,
    "the first uncertain cancellation must be attempted",
  ).toHaveBeenCalledOnce();
  const first: unknown = JSON.parse(
    (await redis.hGet(cleanupKey, target)) ?? "null",
  );
  for (let index = 0; index < 5; index += 1) {
    expect(await fixture.run()).toBe("complete");
  }
  expect(failingCancel).toHaveBeenCalledTimes(5);
  expect(JSON.parse((await redis.hGet(cleanupKey, target)) ?? "null")).toEqual({
    ...(first as Record<string, unknown>),
    attempts: 5,
  });
  expect(
    fixture.snapshot().some(({ id }) => id === fixture.jobs.delivery.id),
  ).toBe(false);
  expect(info).toHaveBeenCalledWith(expect.stringContaining('"exhausted":1'));
  expect(info).toHaveBeenCalledWith(
    expect.stringContaining('"outcome":"exhausted"'),
  );

  await realCancel(target);
  expect(await fixture.run()).toBe("complete");
  expect(await redis.hGetAll(cleanupKey)).toEqual({});
});

test("one repair lease prevents a concurrent cancellation of an in-flight ID", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  const target = fixture.jobs.blocks.id;
  const realCancel = scheduler.cancelJob.bind(scheduler);
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let releaseCancel!: () => void;
  const released = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  const cancel = vi
    .spyOn(scheduler, "cancelJob")
    .mockImplementation(async (id) => {
      if (id === target) {
        markEntered();
        await released;
      }
      return realCancel(id);
    });
  const first = fixture.run();
  try {
    expect(
      await Promise.race([entered.then(() => true), first.then(() => false)]),
    ).toBe(true);
    const recorded: unknown = JSON.parse(
      (await redis.hGet(cleanupKey, target)) ?? "null",
    );
    expect(recorded).toMatchObject({ attempts: 1 });
    expect(
      await processDueAppRepair({ reddit, redis, nowMs: Date.now() + 2_000 }),
    ).toBe("not_due");
    expect(cancel.mock.calls.filter(([id]) => id === target)).toHaveLength(1);
  } finally {
    releaseCancel();
  }
  expect(await first).toBe("complete");
  expect(fixture.snapshot()).toEqual(fixture.protectedJobs);
});

const remainingLines = (level: Parameters<typeof diagnosticLines>[0]) =>
  diagnosticLines(level, "scheduler_job_remaining").map(
    ({ name, manager, schedule, count }) => [name, manager, schedule, count],
  );

test("names every remaining job and warns about unexpected ones (R-S8-01)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  await mocks.scheduler.plugin.Schedule({
    action: { type: "milestone-notification-job" },
    when: new Date(Date.now() + 120_000),
    manager: Manager.USER,
  });
  await mocks.scheduler.plugin.Schedule({
    action: { type: "milestone-notification-job" },
    cron: "0 * * * *",
    manager: Manager.USER,
  });
  const info = vi.spyOn(console, "info");
  const warn = vi.spyOn(console, "warn");

  expect(await fixture.run()).toBe("complete");

  expect(remainingLines(info)).toEqual([
    ["posts-updater-job", "DEVVIT_JSON", "*/1 * * * *", 1],
    ["milestone-notification-job", "USER", "one-off", 2],
  ]);
  expect(remainingLines(warn).sort()).toEqual([
    ["invite-new-subs-poll-job", "DEVVIT_JSON", "*/5 * * * *", 1],
    ["milestone-notification-job", "USER", "0 * * * *", 1],
    ["mystery-job", "unknown", "* * * * *", 1],
    ["some-unknown-job", "USER", "one-off", 1],
  ]);
  expect(diagnosticLines(info, "scheduler_job_cleanup_summary")).toEqual([
    expect.objectContaining({
      cancelled: 2,
      remaining: 7,
      unexpected: 4,
      unnamed: 0,
    }),
  ]);
});

test("names a second copy of a recurring job as unexpected (R-S8-01)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  await mocks.scheduler.plugin.Schedule({
    action: { type: "posts-updater-job" },
    cron: "*/1 * * * *",
    manager: Manager.DEVVIT_JSON,
  });
  const warn = vi.spyOn(console, "warn");
  expect(await fixture.run()).toBe("complete");
  expect(remainingLines(warn)).toContainEqual([
    "posts-updater-job",
    "DEVVIT_JSON",
    "*/1 * * * *",
    2,
  ]);
});

test("names an expected job with the wrong manager as unexpected (R-S8-01)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  await mocks.scheduler.plugin.Schedule({
    action: { type: "posts-updater-job" },
    cron: "*/1 * * * *",
    manager: Manager.USER,
  });
  const warn = vi.spyOn(console, "warn");
  expect(await fixture.run()).toBe("complete");
  expect(remainingLines(warn)).toContainEqual([
    "posts-updater-job",
    "USER",
    "*/1 * * * *",
    1,
  ]);
});

test("names an expected job on the wrong schedule as unexpected (R-S8-01)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  await mocks.scheduler.plugin.Schedule({
    action: { type: "posts-updater-job" },
    cron: "*/5 * * * *",
    manager: Manager.DEVVIT_JSON,
  });
  const warn = vi.spyOn(console, "warn");
  expect(await fixture.run()).toBe("complete");
  const lines = remainingLines(warn).filter(
    ([name]) => name === "posts-updater-job",
  );
  expect(lines).toEqual([
    ["posts-updater-job", "DEVVIT_JSON", "*/5 * * * *", 1],
  ]);
});

test("still names an obsolete job that could not be cancelled (R-S8-01)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  vi.spyOn(scheduler, "cancelJob").mockRejectedValue(unavailable());
  const warn = vi.spyOn(console, "warn");
  expect(await fixture.run()).toBe("complete");
  expect(remainingLines(warn)).toContainEqual([
    "postsUpdaterJob",
    "MANAGER_UNSPECIFIED",
    "* * * * *",
    1,
  ]);
});

test("caps the named jobs, puts unexpected ones first and counts the rest (R-S8-01)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  for (let index = 0; index < 20; index += 1)
    await mocks.scheduler.plugin.Schedule({
      action: { type: `stray-job-${index}` },
      when: new Date(Date.now() + 60_000),
      manager: Manager.USER,
    });
  const info = vi.spyOn(console, "info");
  const warn = vi.spyOn(console, "warn");
  expect(await fixture.run()).toBe("complete");
  expect(remainingLines(warn)).toHaveLength(20);
  expect(remainingLines(info)).toEqual([]);
  expect(diagnosticLines(info, "scheduler_job_cleanup_summary")).toEqual([
    expect.objectContaining({ remaining: 25, unexpected: 23, unnamed: 5 }),
  ]);
});

/** Runs one cleanup and returns its summary and the conflicts it named. */
async function runAndReadConflicts(
  fixture: Awaited<ReturnType<typeof cleanupFixture>>,
) {
  const info = vi.spyOn(console, "info");
  const warn = vi.spyOn(console, "warn");
  expect(await fixture.run()).toBe("complete");
  const [summary] = diagnosticLines(info, "scheduler_job_cleanup_summary");
  const names = (level: typeof info) =>
    diagnosticLines(level, "scheduler_job_list_conflict").map(
      ({ name, schedule }) => [name, schedule],
    );
  return { summary, warned: names(warn), noted: names(info) };
}

function expectUnverified(summary: Record<string, unknown> | undefined) {
  expect(summary).toMatchObject({ conflicting: 1 });
  for (const total of ["remaining", "unexpected", "unnamed"])
    expect(summary).not.toHaveProperty(total);
}

for (const recurring of [true, false]) {
  test(`reports a ${recurring ? "cron" : "one-off"} added before the confirmation listing as unverified (R-S8-01)`, async ({
    mocks,
  }) => {
    const fixture = await cleanupFixture(mocks.scheduler);
    const realCancel = scheduler.cancelJob.bind(scheduler);
    let added = false;
    vi.spyOn(scheduler, "cancelJob").mockImplementation(async (id) => {
      await realCancel(id);
      if (added) return;
      added = true;
      await mocks.scheduler.plugin.Schedule({
        action: { type: "surprise-job" },
        manager: Manager.USER,
        ...(recurring
          ? { cron: "0 * * * *" }
          : { when: new Date(Date.now() + 60_000) }),
      });
    });

    const { summary, warned, noted } = await runAndReadConflicts(fixture);

    expectUnverified(summary);
    expect(summary).toMatchObject({ cancelled: 2 });
    expect(warned).toEqual(recurring ? [["surprise-job", "0 * * * *"]] : []);
    expect(noted).toEqual(recurring ? [] : [["surprise-job", "one-off"]]);
    expect(fixture.snapshot()).toHaveLength(fixture.protectedJobs.length + 1);
  });
}

for (const [change, schedule] of [
  ["missing from", "*/1 * * * *"],
  ["rescheduled in", "*/5 * * * *"],
] as const) {
  test(`reports a kept cron ${change} the confirmation listing as unverified (R-S8-01)`, async ({
    mocks,
  }) => {
    const fixture = await cleanupFixture(mocks.scheduler);
    const realList = scheduler.listJobs.bind(scheduler);
    let fullListings = 0;
    vi.spyOn(scheduler, "listJobs").mockImplementation(async (filter) => {
      const listed = await realList(filter);
      if (filter || ++fullListings !== 2) return listed;
      return change === "missing from"
        ? listed.filter(({ id }) => id !== fixture.jobs.manifest.id)
        : listed.map((job) =>
            job.id === fixture.jobs.manifest.id
              ? { ...job, cron: schedule }
              : job,
          );
    });
    const { summary, warned } = await runAndReadConflicts(fixture);
    expectUnverified(summary);
    expect(warned).toEqual([["posts-updater-job", schedule]]);
  });
}

for (const conflict of [
  "missing from the full listing",
  "on another schedule in the full listing",
  "listed under two managers",
] as const) {
  test(`reports a job ${conflict} as unverified (R-S8-01)`, async ({
    mocks,
  }) => {
    const fixture = await cleanupFixture(mocks.scheduler);
    // With nothing to cancel there is no confirmation listing to catch it.
    await scheduler.cancelJob(fixture.jobs.blocks.id);
    await scheduler.cancelJob(fixture.jobs.delivery.id);
    const target = fixture.jobs.manifest.id;
    const realList = scheduler.listJobs.bind(scheduler);
    vi.spyOn(scheduler, "listJobs").mockImplementation(async (filter) => {
      const listed = await realList(filter);
      if (conflict === "listed under two managers")
        return filter?.[0] === Manager.USER
          ? [...listed, ...(await realList([Manager.DEVVIT_JSON])).slice(0, 1)]
          : listed;
      if (filter) return listed;
      return conflict === "missing from the full listing"
        ? listed.filter(({ id }) => id !== target)
        : listed.map((job) =>
            job.id === target ? { ...job, cron: "*/5 * * * *" } : job,
          );
    });
    const { summary, warned } = await runAndReadConflicts(fixture);
    expectUnverified(summary);
    expect(summary).toMatchObject({ reason: "nothing_to_cancel" });
    expect(warned).toEqual([["posts-updater-job", "*/1 * * * *"]]);
  });
}

test("reports no conflict when the listings agree (R-S8-01)", async ({
  mocks,
}) => {
  const { summary, warned, noted } = await runAndReadConflicts(
    await cleanupFixture(mocks.scheduler),
  );
  expect(summary).toMatchObject({ cancelled: 2, remaining: 5 });
  expect(summary).not.toHaveProperty("conflicting");
  expect([...warned, ...noted]).toEqual([]);
});

test("reports no remaining jobs when they could not be listed (R-S8-01)", async ({
  mocks,
}) => {
  const fixture = await cleanupFixture(mocks.scheduler);
  vi.spyOn(scheduler, "listJobs").mockRejectedValue(unavailable());
  const info = vi.spyOn(console, "info");
  expect(await fixture.run()).toBe("complete");
  expect(remainingLines(info)).toEqual([]);
  const [summary] = diagnosticLines(info, "scheduler_job_cleanup_summary");
  expect(summary).toMatchObject({ reason: "inventory_unavailable" });
  expect(summary).not.toHaveProperty("remaining");
});

test("expects exactly the jobs on the audit allowlist (R-S8-01)", () => {
  const section = readFileSync("audit/scheduled-jobs.md", "utf8")
    .split("## Allowlist")[1]!
    .split("\n## ")[0]!;
  const listed = [
    ...section.matchAll(
      /^\| `([^`]+)`\s*\|([^\n]*?)\| `(DEVVIT_JSON|USER)`\s*\| (recurring|one-off)/gm,
    ),
  ].map(([, name, createdBy, manager, kind]) => [
    name,
    {
      manager,
      schedule:
        kind === "one-off" ? kind : /cron: ([^`]+)`/.exec(createdBy!)?.[1],
    },
  ]);
  expect(listed).toHaveLength(3);
  expect(expectedScheduledJobs).toEqual(Object.fromEntries(listed));
});
