import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalRoutes } from "../../shared/routes";
import { FakeRedisImpl } from "../testing/faultHarness";
import { diagnosticLines } from "../testing/diagnosticLines";
import { captureUiRoutes } from "./internalUi.testHelpers";
import { registerEraseDataRoutes } from "./internalUi.eraseData";
import {
  recentSubscriberPostsByUsernameKey,
  subscriberGoalsKey,
} from "../data/subGoalData";
import {
  postRecentSubscriberOrderSuffix,
  postRecentSubscriberSuffix,
} from "../data/subGoalStorage";
import { recentSubscriberOrderPostsByUserIdKey } from "../data/recentSubscriberOrderIndex";
import { serializeRecentSubscriberOrder } from "../data/recentSubscriberOrder";
import {
  subscriberStatsByUserIdKey,
  subscriberStatsUsernameToUserIdKey,
  subscriberStatusByUserIdKey,
} from "../data/subscriberStats";

// Sweep 09A (#435): the erase routes run the real erasure against the fake
// Redis, so the toast can be checked against what is actually left. Only the
// Reddit identity calls and the request context are stubbed.
const hoisted = vi.hoisted(() => {
  const context: { postId: string; subredditName: string; userId?: string } = {
    postId: "t3_menu",
    subredditName: "ExampleSub",
    userId: "t2_alice",
  };
  const store: { redis?: unknown } = {};
  return {
    context,
    reddit: {
      getCurrentSubreddit: vi.fn(),
      getCurrentUsername: vi.fn(),
      getCurrentUser: vi.fn(),
      getModerators: vi.fn(),
      getUserById: vi.fn(),
      getUserByUsername: vi.fn(),
    },
    store,
  };
});

vi.mock("@devvit/web/server", () => ({
  context: hoisted.context,
  reddit: hoisted.reddit,
  get redis() {
    return hoisted.store.redis;
  },
}));

const toasts = {
  eraseSuccess: "User data has been erased successfully.",
  selfSuccess: "Your Sub Goal user data has been removed.",
};

let redis: FakeRedisImpl;

const field = (postId: string, suffix: string) => `${postId}${suffix}`;

/** A recent-subscriber entry with an order record (indexed by user ID). */
async function seedOrderedPost(postId: string, userId: string, name: string) {
  await redis.hSet(subscriberGoalsKey, {
    [field(postId, postRecentSubscriberSuffix)]: name,
    [field(postId, postRecentSubscriberOrderSuffix)]:
      serializeRecentSubscriberOrder({
        timestamp: 1_000,
        operationId: `op-${postId}`,
        userId,
        erasureGeneration: "",
      }),
  });
  await addToList(recentSubscriberOrderPostsByUserIdKey, userId, postId);
  await addToList(
    recentSubscriberPostsByUsernameKey,
    name.toLowerCase(),
    postId,
  );
}

/** A legacy recent-subscriber entry: the name only, with no order record. */
async function seedLegacyPost(postId: string, name: string) {
  await redis.hSet(subscriberGoalsKey, {
    [field(postId, postRecentSubscriberSuffix)]: name,
  });
  await addToList(
    recentSubscriberPostsByUsernameKey,
    name.toLowerCase(),
    postId,
  );
}

async function addToList(key: string, member: string, postId: string) {
  const current = JSON.parse(
    (await redis.hGet(key, member)) ?? "[]",
  ) as string[];
  await redis.hSet(key, { [member]: JSON.stringify([...current, postId]) });
}

async function seedStats(userId: string, name: string) {
  await redis.hSet(subscriberStatsByUserIdKey, {
    [userId]: `${userId}:${name}:100:1000`,
  });
  await redis.hSet(subscriberStatusByUserIdKey, { [userId]: "1" });
  await redis.hSet(subscriberStatsUsernameToUserIdKey, {
    [name.toLowerCase()]: userId,
  });
}

const displayed = (postId: string) =>
  redis.hGet(subscriberGoalsKey, field(postId, postRecentSubscriberSuffix));

async function submit(
  route: string,
  body: Record<string, unknown>,
): Promise<string> {
  const json = vi.fn();
  await captureUiRoutes(registerEraseDataRoutes).get(route)?.(
    { body } as Request,
    { json } as unknown as Response,
  );
  expect(json).toHaveBeenCalledTimes(1);
  return (json.mock.calls[0]?.[0] as { showToast: string }).showToast;
}

const eraseSelf = () =>
  submit(internalRoutes.forms.eraseMyData, { confirm: true });
const eraseById = (userId: string) =>
  submit(internalRoutes.forms.eraseData, { userId, confirm: true });

beforeEach(() => {
  redis = new FakeRedisImpl();
  hoisted.store.redis = redis;
  vi.resetAllMocks();
  hoisted.context.userId = "t2_alice";
  hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
    id: "t5_example",
    name: "ExampleSub",
  });
  hoisted.reddit.getCurrentUsername.mockResolvedValue("Alice");
  hoisted.reddit.getCurrentUser.mockResolvedValue({
    id: "t2_mod",
    username: "ExampleMod",
  });
  hoisted.reddit.getModerators.mockReturnValue({
    all: vi.fn(async () => [
      {
        id: "t2_mod",
        username: "ExampleMod",
        moderatorInfo: { modPermissions: ["all"] },
      },
    ]),
  });
  hoisted.reddit.getUserById.mockResolvedValue({
    id: "t2_alice",
    username: "Alice",
  });
  hoisted.reddit.getUserByUsername.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("erase routes against the real erasure (sweep 09A)", () => {
  // Alice: one post with an order record, one legacy post with her name only.
  // Bob: his own entry, which no erasure of Alice may touch.
  const seedAliceAndBob = async () => {
    await seedOrderedPost("t3_ordered", "t2_alice", "Alice");
    await seedLegacyPost("t3_legacy", "Alice");
    await seedOrderedPost("t3_bob", "t2_bob", "Bob");
  };

  describe("positive control: the username is known", () => {
    it("moderator erasure by ID clears every entry and reports success", async () => {
      await seedAliceAndBob();
      await seedStats("t2_alice", "Alice");
      hoisted.context.userId = "t2_mod";

      const toast = await eraseById("t2_alice");

      expect(toast).toBe(toasts.eraseSuccess);
      expect(await displayed("t3_ordered")).toBe("");
      expect(await displayed("t3_legacy")).toBe("");
      expect(
        await redis.hGet(recentSubscriberPostsByUsernameKey, "alice"),
      ).toBeUndefined();
      expect(await displayed("t3_bob")).toBe("Bob");
      expect(await redis.hGet(recentSubscriberPostsByUsernameKey, "bob")).toBe(
        JSON.stringify(["t3_bob"]),
      );
    });

    it("self-erasure uses the stored username when the session lookup fails", async () => {
      await seedAliceAndBob();
      await seedStats("t2_alice", "Alice");
      hoisted.reddit.getCurrentUsername.mockRejectedValue(new Error("down"));

      const toast = await eraseSelf();

      expect(toast).toBe(toasts.selfSuccess);
      expect(await displayed("t3_legacy")).toBe("");
      expect(await displayed("t3_bob")).toBe("Bob");
    });
  });

  describe("no username is known", () => {
    it("self-erasure does not report success while a legacy post may still name the user", async () => {
      await seedAliceAndBob();
      hoisted.reddit.getCurrentUsername.mockRejectedValue(new Error("down"));
      const warn = vi
        .spyOn(globalThis.console, "warn")
        .mockImplementation(() => {});

      const toast = await eraseSelf();

      // The ordered post is cleared by user ID; the legacy one can't be found
      // without the name, so the result must not claim it is gone.
      expect(await displayed("t3_ordered")).toBe("");
      expect(await displayed("t3_legacy")).toBe("Alice");
      expect(toast).not.toBe(toasts.selfSuccess);
      expect(toast).toMatch(/username/i);
      expect(await displayed("t3_bob")).toBe("Bob");
      expect(diagnosticLines(warn, "erase_self_incomplete")).toEqual([
        expect.objectContaining({ reason: "username_unknown" }),
      ]);
    });

    it("moderator erasure by ID does not report success when Reddit returns no username", async () => {
      await seedAliceAndBob();
      hoisted.context.userId = "t2_mod";
      hoisted.reddit.getUserById.mockResolvedValue(undefined);

      const toast = await eraseById("t2_alice");

      expect(await displayed("t3_legacy")).toBe("Alice");
      expect(toast).not.toBe(toasts.eraseSuccess);
      expect(toast).toMatch(/username/i);
    });

    it("a retry once the username resolves finishes the erasure and reports success", async () => {
      await seedAliceAndBob();
      hoisted.reddit.getCurrentUsername.mockRejectedValueOnce(
        new Error("down"),
      );

      const first = await eraseSelf();
      const second = await eraseSelf();

      expect(first).not.toBe(toasts.selfSuccess);
      expect(second).toBe(toasts.selfSuccess);
      expect(await displayed("t3_legacy")).toBe("");
      expect(await displayed("t3_bob")).toBe("Bob");
    });

    it("an empty username from the session counts as unknown", async () => {
      await seedAliceAndBob();
      hoisted.reddit.getCurrentUsername.mockResolvedValue("");

      expect(await eraseSelf()).not.toBe(toasts.selfSuccess);
    });
  });

  describe("logs", () => {
    it("does not claim the recent-subscriber cleanup was skipped when it ran", async () => {
      await seedAliceAndBob();
      await seedStats("t2_alice", "Alice");
      hoisted.context.userId = "t2_mod";
      const info = vi
        .spyOn(globalThis.console, "info")
        .mockImplementation(() => {});

      await eraseById("t2_alice");

      expect(
        diagnosticLines(info, "erase_user_recent_cleanup_not_run"),
      ).toEqual([]);
    });
  });

  describe("guards", () => {
    it("a repeated erasure reports the same outcome and changes nothing more", async () => {
      await seedAliceAndBob();
      await seedStats("t2_alice", "Alice");

      const first = await eraseSelf();
      const second = await eraseSelf();

      expect(first).toBe(toasts.selfSuccess);
      expect(second).toBe(toasts.selfSuccess);
      expect(await displayed("t3_bob")).toBe("Bob");
    });

    it("a logged-out self-erasure asks the user to log in and erases nothing", async () => {
      await seedAliceAndBob();
      delete hoisted.context.userId;

      const toast = await eraseSelf();

      expect(toast).not.toBe(toasts.selfSuccess);
      expect(await displayed("t3_ordered")).toBe("Alice");
    });

    it("completes self-erasure cleanly when the user has no stored records", async () => {
      hoisted.context.userId = "t2_newuser";
      hoisted.reddit.getCurrentUsername.mockResolvedValue("NewUser");
      const toast = await eraseSelf();
      expect(toast).toBe(toasts.selfSuccess);
    });

    it("retries cleanly after a transient Redis failure and finishes erasure", async () => {
      await seedAliceAndBob();
      await seedStats("t2_alice", "Alice");
      const fake = hoisted.store.redis as FakeRedisImpl;
      vi.spyOn(fake, "hDel").mockRejectedValueOnce(
        new Error("transient redis failure"),
      );
      const first = await eraseSelf();
      expect(first).not.toBe(toasts.selfSuccess);

      const second = await eraseSelf();
      expect(second).toBe(toasts.selfSuccess);
      expect(await displayed("t3_ordered")).toBe("");
      expect(await displayed("t3_bob")).toBe("Bob");
    });

    it("erases other stores safely when a stored tracking record is malformed", async () => {
      await seedAliceAndBob();
      const fake = hoisted.store.redis as FakeRedisImpl;
      await fake.hSet("subscriber_tracking_pending_by_user_v1", {
        t2_alice: "op-corrupt",
      });
      await fake.hSet("subscriber_tracking_pending_v1", {
        "op-corrupt": "{bad-json",
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const toast = await eraseSelf();
        expect(toast).toBe(toasts.selfSuccess);
        expect(await displayed("t3_ordered")).toBe("");
      } finally {
        warn.mockRestore();
      }
    });
  });
});
