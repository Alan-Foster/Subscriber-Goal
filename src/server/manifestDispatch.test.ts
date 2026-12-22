import type { RedisClient } from "./types";
import { recordCommunityPostCreated } from "./data/ctaActivity";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { translate } from "../shared/i18n/catalog";
import { createApp } from "./app";
import {
  activeFaultWorld,
  createFaultWorld,
  type FaultWorld,
} from "./testing/faultHarness";

const callbacks = vi.hoisted(() => ({
  context: {
    subredditName: "testsub",
    subredditId: "t5_test",
    userId: "t2_actor",
    postId: "t3_goal",
  },
  changed: vi.fn(),
  mod: vi.fn(),
  updater: vi.fn(),
  recovery: vi.fn(),
}));
vi.mock("@devvit/web/server", async () => {
  const { devvitServerMock } = await import("./testing/faultHarness");
  return Object.assign(devvitServerMock(), { context: callbacks.context });
});
vi.mock("./triggers/appChanged", () => ({ onAppChanged: callbacks.changed }));
vi.mock("./triggers/modAction", () => ({ onModAction: callbacks.mod }));
vi.mock("./triggers/scheduler", () => ({
  onPostsUpdaterJob: callbacks.updater,
}));
vi.mock("./core/appAccountRecovery", () => ({
  processAppAccountRecovery: callbacks.recovery,
}));

const manifest = JSON.parse(readFileSync("devvit.json", "utf8")) as {
  menu: { items: { endpoint: string; forUserType: string }[] };
  forms: Record<string, string>;
  triggers: Record<string, string>;
  scheduler: { tasks: Record<string, { endpoint: string }> };
};
const {
  forms,
  triggers,
  menu,
  scheduler: { tasks },
} = manifest;
const timestamp = Date.UTC(2026, 10, 2);
const bucket = "community_post_activity:" + timestamp;
const post = { id: "t3_sample", createdAt: timestamp };
let world: FaultWorld;
beforeEach(() => {
  vi.clearAllMocks();
  callbacks.context.userId = "t2_actor";
  callbacks.recovery.mockResolvedValue({ status: "missing" });
  world = createFaultWorld();
  activeFaultWorld.current = world;
  for (const level of ["info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  delete activeFaultWorld.current;
  vi.restoreAllMocks();
});

type Reply = {
  showToast?: string;
  showForm?: {
    name: string;
    form: { title: string; fields: { name: string; defaultValue?: unknown }[] };
  };
  status?: string;
};
async function send(
  path: string,
  body: unknown = {},
  method = "POST",
  app = createApp(),
) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(method === "GET"
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const data = response.headers
      .get("content-type")
      ?.includes("application/json")
      ? ((await response.json()) as Reply)
      : {};
    return { status: response.status, data };
  } finally {
    server.close();
  }
}

async function dispatch(path: string, body: unknown = {}) {
  const result = await send(path, body);
  expect(result.status, path).toBe(200);
  return result.data;
}

it("returns a reusable comparison code only to an authorized probe submission", async () => {
  const postId = "t3_probe";
  world.redditImpl.addPost({
    id: postId,
    postData: {
      postKind: "subscribe-only-v1",
      submissionMarker: "not-for-display",
      goal: {
        v: 1,
        postHeight: "tiny",
        colorTheme: "blue",
        target: null,
        headerText: null,
        language: "en",
        afterSubscribePreset: null,
        afterSubscribeAction: { type: "disabled" },
      },
    },
  });
  const item = await dispatch("/internal/menu/post-data-probe");
  expect(item.showForm?.name).toBe("postDataProbe");
  const endpoint = "/internal/form/post-data-probe";
  const actor = { id: callbacks.context.userId, username: "Moderator" };
  world.redditImpl.currentUser = actor;
  expect(await dispatch(endpoint, { postId })).toEqual({
    showToast: "Post Data — unauthorized",
  });
  world.redditImpl.moderators.push({ ...actor, permissions: ["posts"] });
  const first = await dispatch(endpoint, { postId });
  const baseline = first.showForm?.form.fields.find(
    (field) => field.name === "baseline",
  )?.defaultValue;
  expect(baseline).toMatch(/^[0-9a-f]{16}$/);
  expect(JSON.stringify(first)).not.toContain("not-for-display");
  const second = await dispatch(endpoint, { postId, baseline });
  expect(second.showForm?.form).toMatchObject({
    description: expect.stringContaining("· match."),
  });
  const changed = await dispatch(endpoint, {
    postId,
    baseline: "aaaaaaaaaaaaaaaa",
  });
  expect(changed.showForm?.form).toMatchObject({
    description: expect.stringContaining("· changed."),
  });
  expect(
    changed.showForm?.form.fields.find((field) => field.name === "baseline")
      ?.defaultValue,
  ).toBe("aaaaaaaaaaaaaaaa");
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(
    baseline,
  );
});

const menus = [
  ["create-goal", "createGoalSetupForm", "regular"],
  ["create-cta", "createGoalSetupForm", "cta"],
  ["delete-goal", "deleteGoalForm", null],
  ["erase-data", "eraseDataForm", null],
  ["erase-my-data", "eraseMyDataForm", null],
] as const;

it.each(menus)(
  "opens the configured %s form with its intended access",
  async (slug, name, height) => {
    const endpoint = "/internal/menu/" + slug;
    const item = menu.items.find((row) => row.endpoint === endpoint);
    expect(item?.forUserType).toBe(
      slug === "erase-my-data" ? "user" : "moderator",
    );
    const { showForm } = await dispatch(endpoint);
    expect(showForm?.name).toBe(name);
    if (height)
      expect(
        showForm?.form.fields.find((field) =>
          field.name.startsWith("postHeight"),
        )?.defaultValue,
      ).toEqual([height]);
  },
);

function field(reply: Reply, prefix: string) {
  const name = reply.showForm?.form.fields.find((f) =>
    f.name.startsWith(prefix + "__creation_attempt__"),
  )?.name;
  if (!name) throw new Error("Missing callback field " + prefix);
  return name;
}

it.each([
  ["regular", "SubscriberGoal"],
  ["tiny", "SubscribeOnly"],
  ["cta", "CtaOnly"],
] as const)(
  "dispatches the %s setup, details and follow-up callbacks",
  async (height, kind) => {
    const setup = await dispatch("/internal/menu/create-goal");
    const details = await dispatch(forms.createGoalSetupForm!, {
      [field(setup, "postHeight")]: [height],
      language: ["en"],
      subredditDisplayName: "testsub",
    });
    const name = "create" + kind;
    expect(details.showForm?.name).toBe(name + "Form");
    const follow = await dispatch(forms[name + "Form"]!, {
      [field(details, "postTitle")]: "Test",
      subscriberGoal: 6000,
      afterSubscribePreset: ["web-link"],
    });
    expect(follow.showForm?.name).toBe(name + "FollowUpForm");
    // Exercise the intended draft kind but stop before any Reddit submission.
    const invalid = await dispatch(forms[name + "FollowUpForm"]!, {
      [field(follow, "afterSubscribeButtonText")]: "Read",
      afterSubscribeUrl: "not a URL",
    });
    expect(invalid.showForm?.name).toBe(name + "FollowUpForm");
    expect(invalid.showToast).toBe(
      translate("en", "moderator.form.actionConfigurationInvalid"),
    );
    expect(world.redditImpl.posts.size).toBe(0);
  },
);

it.each([
  ["deleteGoalForm", "moderator.delete.notConfirmed"],
  ["eraseDataForm", "moderator.data.eraseNotConfirmed"],
  ["eraseMyDataForm", "moderator.data.selfNotConfirmed"],
] as const)("cancels %s through its own handler", async (name, key) => {
  expect(await dispatch(forms[name]!, { confirm: false })).toEqual({
    showToast: translate("en", key),
  });
});

it("accounts for every callback in the manifest", () => {
  expect(menu.items).toHaveLength(5);
  expect(Object.keys(forms)).toHaveLength(10);
  expect(Object.keys(triggers)).toHaveLength(4);
  expect(Object.keys(tasks)).toHaveLength(3);
  expect(
    new Set([
      ...menu.items.map((i) => i.endpoint),
      ...Object.values(forms),
      ...Object.values(triggers),
      ...Object.values(tasks).map((t) => t.endpoint),
    ]).size,
  ).toBe(22);
});

it.each([
  ["onAppInstall", "install"],
  ["onAppUpgrade", "upgrade"],
] as const)(
  "routes %s to the correct lifecycle",
  async (name, lifecycleSource) => {
    expect(await dispatch(triggers[name]!, {})).toEqual({ status: "ok" });
    expect(callbacks.changed).toHaveBeenCalledExactlyOnceWith({
      lifecycleSource,
    });
  },
);

it("dispatches the mod action", async () => {
  await dispatch(triggers.onModAction!, {
    modAction: { action: "removelink" },
  });
  expect(callbacks.mod).toHaveBeenCalledExactlyOnceWith({
    action: "removelink",
  });
});

it("dispatches the updater", async () => {
  await dispatch(tasks["posts-updater-job"]!.endpoint);
  expect(callbacks.updater).toHaveBeenCalledOnce();
});
it("passes the incident to recovery", async () => {
  const data = { incidentToken: "test-case" };
  expect(
    await dispatch(tasks["app-account-recovery-job"]!.endpoint, { data }),
  ).toEqual({ status: "missing" });
  expect(callbacks.recovery).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining(data),
  );
});
it("dispatches a valid milestone job without sending notifications", async () => {
  const data = {
    campaign: "milestone-completed",
    postId: "t3_goal",
    completedTime: timestamp,
    cursor: "",
    attemptedRecipients: 0,
  };
  expect(
    await dispatch(tasks["milestone-notification-job"]!.endpoint, { data }),
  ).toMatchObject({ status: "suppressed" });
});

it("records a UTC post with nine-day retention and keeps the prior day", async () => {
  const expire = vi.spyOn(world.redisImpl, "expire");
  await dispatch(triggers.onPostCreate!, {
    id: "t3_prior",
    createdAt: timestamp - 1,
  });
  await dispatch(triggers.onPostCreate!, { type: "PostCreate", post });
  expect(world.redisImpl.zsets.get(bucket)).toEqual(
    new Map([[post.id, timestamp]]),
  );
  expect(expire).toHaveBeenCalledWith(bucket, 9 * 86400);
  expect(
    world.redisImpl.zsets.get(
      "community_post_activity:" + (timestamp - 86400000),
    ),
  ).toEqual(new Map([["t3_prior", timestamp - 1]]));
});

const outage = new Error("13 INTERNAL: upstream unavailable");
function localeFailure() {
  world.plan.add({
    target: "reddit",
    method: "getCurrentSubreddit",
    error: outage,
  });
}
it.each(menus)(
  "keeps %s available in English during a locale outage",
  async (slug, name) => {
    const path = "/internal/menu/" + slug;
    const control = await dispatch(path);
    localeFailure();
    const fallback = await dispatch(path);
    expect(fallback.showForm?.name).toBe(name);
    expect(fallback.showForm?.form.title).toBe(control.showForm?.form.title);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("moderator_language_lookup_failed"),
    );
  },
);

it("denies an ordinary actor even when the erasure locale lookup fails", async () => {
  // The fault harness has no identity or moderator listings.
  const actor = { id: "t2_actor", username: "Viewer" };
  const getModerators = vi.fn(() => ({ all: async () => [] }));
  activeFaultWorld.current = {
    ...world,
    reddit: Object.assign(Object.create(world.reddit) as typeof world.reddit, {
      getCurrentUser: async () => actor,
      getModerators,
    }),
  };
  localeFailure();
  const reply = await dispatch(forms.eraseDataForm!, {
    username: "Someone",
    confirm: true,
  });
  expect(reply.showToast).toBe(
    translate("en", "moderator.authorization.moderatorRequired"),
  );
  expect(getModerators).toHaveBeenCalledOnce();
  expect(world.redisImpl.hashes.size).toBe(0);
});

it("requires a signed-in actor for creation and self-erasure", async () => {
  Reflect.deleteProperty(callbacks.context, "userId");
  expect((await dispatch("/internal/menu/create-goal")).showToast).toBe(
    translate("en", "moderator.form.restartLogin"),
  );
  expect(
    (await dispatch(forms.eraseMyDataForm!, { confirm: true })).showToast,
  ).toBe(translate("en", "moderator.data.selfLoginRequired"));
  expect(world.redisImpl.strings.size).toBe(0);
});

it("detects a missing upgrade registration despite unchanged manifest and constants", async () => {
  const app = createApp();
  // Mutate only this instance, leaving every sibling route and middleware intact.
  type Layer = { handle: { stack?: Layer[] }; route?: { path: string } };
  const layers = app.router.stack as Layer[];
  const stack = layers
    .map((l) => l.handle.stack)
    .find((rows) =>
      rows?.some((r) => r.route?.path === triggers.onAppUpgrade),
    )!;
  const index = stack.findIndex((r) => r.route?.path === triggers.onAppUpgrade);
  expect(index).toBeGreaterThanOrEqual(0);
  stack.splice(index, 1);
  expect((await send(triggers.onAppUpgrade!, {}, "POST", app)).status).toBe(
    404,
  );
  expect(callbacks.changed).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledWith(
    expect.stringContaining("internal_route_unmatched"),
  );
  expect((await send(triggers.onAppInstall!, {}, "POST", app)).status).toBe(
    200,
  );
  expect(callbacks.changed).toHaveBeenCalledExactlyOnceWith({
    lifecycleSource: "install",
  });
});

it.each([
  ["POST", "/internal/unknown"],
  ["GET", triggers.onPostCreate!],
])(
  "logs unmatched internal %s %s without request data",
  async (method, path) => {
    const reply = await send(
      path + "?q=private-query",
      { post, description: "private-body" },
      method,
    );
    expect(reply.status).toBe(404);
    expect(world.redisImpl.zsets.size).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("internal_route_unmatched"),
    );
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(path));
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(
      "private-",
    );
  },
);
it("leaves public 404s alone", async () => {
  expect((await send("/api/not-a-route")).status).toBe(404);
  expect(console.warn).not.toHaveBeenCalled();
});
it("keeps malformed JSON at the middleware boundary", async () => {
  expect((await send(triggers.onPostCreate!, "{")).status).toBe(500);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("unhandled_request_error"),
  );
  expect(world.redisImpl.zsets.size).toBe(0);
});

it.each([
  [{ createdAt: timestamp }, 400, "internal_trigger_payload_invalid"],
  [{ ...post, id: "" }, 200, "community_post_activity_not_recorded"],
  [{ ...post, id: "   " }, 200, "community_post_activity_not_recorded"],
  [
    { ...post, createdAt: "not-a-date" },
    200,
    "community_post_activity_not_recorded",
  ],
  [{ ...post, createdAt: 1e20 }, 200, "community_post_activity_not_recorded"],
] as const)(
  "rejects invalid post activity %j without a write",
  async (invalid, status, event) => {
    expect((await send(triggers.onPostCreate!, { post: invalid })).status).toBe(
      status,
    );
    expect(world.redisImpl.zsets.size).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(event));
  },
);
it.each([new Date(NaN), NaN, Infinity])(
  "skips non-JSON time %s at the helper boundary",
  async (value) => {
    await recordCommunityPostCreated(
      world.redis as unknown as RedisClient,
      post.id,
      value,
    );
    expect(world.redisImpl.zsets.size).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("created_at_invalid"),
    );
  },
);
it("converges when flat and nested post deliveries overlap at midnight", async () => {
  world.redisImpl.detectConflicts = true;
  await Promise.all([
    dispatch(triggers.onPostCreate!, { post }),
    dispatch(triggers.onPostCreate!, { ...post, createdAt: timestamp / 1000 }),
    dispatch(triggers.onPostCreate!, {
      ...post,
      createdAt: new Date(timestamp).toISOString(),
    }),
  ]);
  expect(world.redisImpl.zsets).toEqual(
    new Map([[bucket, new Map([[post.id, timestamp]])]]),
  );
});

it("does not leave an immortal bucket when expiry fails and a retry succeeds", async () => {
  for (const method of ["expire", "tx.expire"])
    world.plan.add({ target: "redis", method, error: outage });
  expect((await send(triggers.onPostCreate!, { post })).status).toBe(503);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("internal_trigger_failed"),
  );
  expect(world.redisImpl.zsets.has(bucket)).toBe(false);
  const expiry = vi.spyOn(world.redisImpl, "expire");
  await dispatch(triggers.onPostCreate!, { post });
  expect(world.redisImpl.zsets.get(bucket)).toEqual(
    new Map([[post.id, timestamp]]),
  );
  expect(expiry).toHaveBeenCalledWith(bucket, 9 * 86400);
});

it.each(["create-goal", "create-cta"])(
  "uses the installation or saved display name during a %s locale failure",
  async (slug) => {
    const path = "/internal/menu/" + slug;
    const displayName = async () => {
      localeFailure();
      const { showForm } = await dispatch(path);
      return showForm?.form.fields.find(
        (f) => f.name === "subredditDisplayName",
      )?.defaultValue;
    };
    expect(await displayName()).toBe("testsub");
    await world.redisImpl.set("subreddit_display_name", "TestSub");
    expect(await displayName()).toBe("TestSub");
  },
);
