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
import { processDueAppRepair, scheduleAppRepair } from "./appRepair";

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
