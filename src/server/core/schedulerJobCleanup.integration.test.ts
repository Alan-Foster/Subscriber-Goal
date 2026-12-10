import {
  createDevvitTest,
  type DevvitFixtures,
} from "@devvit/test/server/vitest";
import {
  reddit,
  redis,
  scheduler,
  ScheduledActionManager as Manager,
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

  await scheduleAppRepair(redis, nowMs, 0, {
    force: true,
    reason: "lifecycle_upgrade",
  });
  const outcome = await processDueAppRepair({ reddit, redis, nowMs });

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
  expect(outcome).toBe("complete");
});
