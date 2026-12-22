import { createDevvitTest } from "@devvit/test/server/vitest";
import { reddit, redis, type Post } from "@devvit/web/server";
import { expect, vi } from "vitest";
import type { ServerAppSettings } from "../settings";
import type { LinkId } from "../types";
import {
  processDueOnboardingSubscriberGoal,
  saveOnboardingState,
  initializeOnboardingSubscriberGoal,
} from "./onboardingSubscriberGoal";
import {
  onboardingSubscriberGoalStateKey,
  onboardingSubscriberGoalVersion,
} from "./onboardingState";
import {
  postGoalSuffix,
  postHeightSuffix,
  postKindSuffix,
  subscriberGoalsKey,
} from "../data/subGoalData";
import { createGoalPost } from "./post";
import { retiredSubscriberGoalKeyPrefix } from "./postRetirement";

const test = createDevvitTest();

const appSettings = {
  promoSubreddit: "SubGoal",
  crosspostAuthoritySubreddit: "SubGoal",
} as ServerAppSettings;

// Stubs for what the harness can't do. Each returns the installed SDK shape.
async function stubHarnessGaps(highlightedPostIds: LinkId[]) {
  const subreddit = await reddit.getCurrentSubreddit();
  // The harness subreddit has 0 subscribers; onboarding needs 1,000.
  Object.defineProperty(subreddit, "numberOfSubscribers", { value: 5_000 });
  vi.spyOn(reddit, "getCurrentSubreddit").mockResolvedValue(subreddit);
  const subredditMethods = Object.getPrototypeOf(subreddit) as typeof subreddit;
  vi.spyOn(subredditMethods, "getHighlightedPosts").mockResolvedValue(
    highlightedPostIds.map((postId) => ({ postId })),
  );
  // No app user in the harness: same name as the posts it creates, and mod
  // permissions so the app-account health check passes.
  vi.spyOn(reddit, "getAppUser").mockResolvedValue({
    username: "testuser",
    getModPermissionsForSubreddit: async () => ["all"],
  } as unknown as NonNullable<Awaited<ReturnType<typeof reddit.getAppUser>>>);
  // No Wiki plugin in the harness: serve the hub's blacklist as a valid empty
  // list. An unreadable blacklist makes automated creation wait (03A).
  vi.spyOn(reddit, "getWikiPage").mockResolvedValue({
    content: "[]",
  } as unknown as Awaited<ReturnType<typeof reddit.getWikiPage>>);
  // No Listings plugin in the harness: search and recent listings find nothing.
  vi.spyOn(reddit, "searchPosts").mockReturnValue({
    all: async () => [],
  } as unknown as ReturnType<typeof reddit.searchPosts>);
  vi.spyOn(reddit, "getNewPosts").mockReturnValue({
    all: async () => [],
  } as unknown as ReturnType<typeof reddit.getNewPosts>);
  return subreddit;
}

async function saveDueOnboarding(nowMs: number) {
  await saveOnboardingState(redis, {
    version: onboardingSubscriberGoalVersion,
    status: "pending",
    nextRunAt: nowMs - 1,
    armedAt: nowMs - 60_000,
    lifecycleSource: "install",
    creationStaggerMinutes: 0,
    operationId: "card-310",
  });
}

test("card #310 proven fixture: due onboarding with no goal submits one (positive control)", async () => {
  const nowMs = Date.now();
  await stubHarnessGaps([]);
  const submitCustomPost = vi.spyOn(reddit, "submitCustomPost");
  await saveDueOnboarding(nowMs);

  const summary = await processDueOnboardingSubscriberGoal({
    reddit,
    redis,
    appSettings,
    nowMs,
  });

  // Onboarding was due, found no goal, and submitted one. Steps after the
  // submission (highlight, crosspost, flair) use harness plugins that don't
  // exist (Moderation, Wiki, Flair), so the summary status isn't asserted.
  expect(submitCustomPost).toHaveBeenCalledOnce();
  expect(summary.status).not.toBe("not_due");
});

async function legacyGoalFixture(
  subredditName: string,
  source: "highlighted" | "search",
) {
  const { id } = await createGoalPost({
    title: "Subscriber Goal",
    subredditName,
    textFallback: "Help us reach our subscriber goal.",
  });
  const post = await reddit.getPostById(id);
  await redis.hDel(
    subscriberGoalsKey,
    [postGoalSuffix, postHeightSuffix, postKindSuffix].map(
      (suffix) => `${id}${suffix}`,
    ),
  );
  await stubHarnessGaps(source === "highlighted" ? [id] : []);
  if (source === "search") {
    vi.mocked(reddit.searchPosts).mockReturnValue({
      all: async () => [post],
    } as unknown as ReturnType<typeof reddit.searchPosts>);
  }
  const postMethods = Object.getPrototypeOf(post) as Post;
  const unhighlight = vi.spyOn(postMethods, "unhighlight");
  const submit = vi.spyOn(reddit, "submitCustomPost");
  const nowMs = Date.now();
  await saveDueOnboarding(nowMs);
  return {
    id,
    postMethods,
    nowMs,
    submit,
    run: () =>
      processDueOnboardingSubscriberGoal({ reddit, redis, appSettings, nowMs }),
    state: () => redis.hGetAll(onboardingSubscriberGoalStateKey),
    async expectPreserved() {
      expect(submit).not.toHaveBeenCalled();
      expect(unhighlight).not.toHaveBeenCalled();
      await expect(
        redis.get(`${retiredSubscriberGoalKeyPrefix}:${id}`),
      ).resolves.toBeUndefined();
    },
  };
}

for (const [name, source] of [
  ["A1", "highlighted"],
  ["A2", "search"],
] as const) {
  test(`${name} recognizes a legacy goal from ${source} and defers without installation data`, async ({
    subredditName,
  }) => {
    const fixture = await legacyGoalFixture(subredditName, source);
    const info = vi.spyOn(console, "info");
    await expect(fixture.run()).resolves.toMatchObject({ status: "failed" });
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('"postIds":"' + fixture.id + '"'),
    );
    const state = await fixture.state();
    expect(state.status).toBe("pending");
    expect(Number(state.nextRunAt)).toBeGreaterThan(fixture.nowMs);
    await expect(fixture.run()).resolves.toMatchObject({ status: "not_due" });
    await expect(fixture.state()).resolves.toEqual(state);
    await fixture.expectPreserved();
  });
}

test("B defers when highlighted goal identity is unavailable and skips same-time replay", async ({
  subredditName,
}) => {
  const fixture = await legacyGoalFixture(subredditName, "highlighted");
  vi.spyOn(fixture.postMethods, "getPostData").mockRejectedValue(
    new Error("14 UNAVAILABLE: upstream connect error"),
  );
  const warn = vi.spyOn(console, "warn");
  const warnings = () =>
    warn.mock.calls.filter(
      ([line]) =>
        String(line).includes('"subscriber_goal_post_data_read_failed"') &&
        String(line).includes(`"postId":"${fixture.id}"`),
    );

  await fixture.run();
  const deferred = await fixture.state();
  expect(deferred.status).toBe("pending");
  expect(Number(deferred.nextRunAt)).toBeGreaterThan(fixture.nowMs);
  expect(warnings().length).toBeGreaterThan(0);
  const warningCount = warnings().length;
  expect.soft(fixture.submit).not.toHaveBeenCalled();

  await expect(fixture.run()).resolves.toMatchObject({ status: "not_due" });
  await expect(fixture.state()).resolves.toEqual(deferred);
  expect(warnings()).toHaveLength(warningCount);
  await fixture.expectPreserved();
});

// The SDK reports a missing count as 0 (#541).
for (const unusable of [NaN, 0])
  test(`03A defers onboarding when Reddit returns no usable subscriber count: ${unusable}`, async () => {
    const nowMs = Date.now();
    const subreddit = await stubHarnessGaps([]);
    Object.defineProperty(subreddit, "numberOfSubscribers", {
      value: unusable,
    });
    const submitCustomPost = vi.spyOn(reddit, "submitCustomPost");
    const logged = (["log", "info", "warn"] as const).map((level) =>
      vi.spyOn(console, level),
    );
    await saveDueOnboarding(nowMs);

    await processDueOnboardingSubscriberGoal({
      reddit,
      redis,
      appSettings,
      nowMs,
    });

    const state = await redis.hGetAll(onboardingSubscriberGoalStateKey);
    expect(submitCustomPost).not.toHaveBeenCalled();
    expect(state.status).toBe("pending");
    expect(state.resultStatus).not.toBe("ineligible");
    expect(Number(state.nextRunAt)).toBeGreaterThan(nowMs);
    expect(
      logged.some((spy) =>
        spy.mock.calls.some(([line]) =>
          String(line).includes(
            `"reason":"eligibility_subscriber_count_${unusable === 0 ? "zero" : "unknown"}"`,
          ),
        ),
      ),
    ).toBe(true);
  });

test("a replayed install trigger keeps one onboarding operation when the count is unusable (#339, #344)", async () => {
  const nowMs = Date.now();
  const subreddit = await stubHarnessGaps([]);
  Object.defineProperty(subreddit, "numberOfSubscribers", { value: NaN });
  const submitCustomPost = vi.spyOn(reddit, "submitCustomPost");

  // What the install trigger runs on an unknown count, delivered twice.
  await initializeOnboardingSubscriberGoal(redis, {
    lifecycleSource: "install",
    nowMs,
    automationEnabled: true,
  });
  const first = await redis.hGetAll(onboardingSubscriberGoalStateKey);
  await initializeOnboardingSubscriberGoal(redis, {
    lifecycleSource: "install",
    nowMs: nowMs + 1_000,
    automationEnabled: true,
  });

  expect(first.status).toBe("awaiting_warning");
  expect(first.operationId).toBeTruthy();
  await expect(
    redis.hGetAll(onboardingSubscriberGoalStateKey),
  ).resolves.toEqual(first);
  expect(submitCustomPost).not.toHaveBeenCalled();
});
