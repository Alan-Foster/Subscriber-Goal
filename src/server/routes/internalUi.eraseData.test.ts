import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SubscriberErasureTimeoutError } from "../data/subscriberErasureDeadline";
import { formNames, internalRoutes } from "../../shared/routes";
import { captureUiRoutes } from "./internalUi.testHelpers";
import { registerEraseDataRoutes } from "./internalUi.eraseData";

const hoisted = vi.hoisted(() => ({
  context: {
    postId: "t3_post",
    subredditName: "ExampleSub",
    userId: "t2_mod",
  },
  reddit: {
    getCurrentSubreddit: vi.fn(),
    getCurrentUsername: vi.fn(),
    getCurrentUser: vi.fn(),
    getModerators: vi.fn(),
    getUserById: vi.fn(),
    getUserByUsername: vi.fn(),
  },
  redis: {
    hGet: vi.fn(),
  },
  eraseFromRecentSubscribers: vi.fn(),
  untrackSubscriberById: vi.fn(),
  untrackSubscriberByUsername: vi.fn(),
  queuePendingLegacyErasure: vi.fn(),
}));

vi.mock("@devvit/web/server", () => ({
  context: hoisted.context,
  reddit: hoisted.reddit,
  redis: hoisted.redis,
}));

vi.mock("../data/subGoalData", () => ({
  eraseFromRecentSubscribers: hoisted.eraseFromRecentSubscribers,
}));

vi.mock("../data/subscriberStats", () => ({
  untrackSubscriberById: hoisted.untrackSubscriberById,
  untrackSubscriberByUsername: hoisted.untrackSubscriberByUsername,
}));

vi.mock("../data/subscriberLegacyErasureRetry", () => ({
  queuePendingLegacyErasure: hoisted.queuePendingLegacyErasure,
}));

function createRouteHarness() {
  return captureUiRoutes(registerEraseDataRoutes);
}

describe("internalUi eraseData routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hoisted.reddit.getCurrentSubreddit.mockResolvedValue({
      id: "t5_example",
      name: "ExampleSub",
    });
    hoisted.redis.hGet.mockResolvedValue(undefined);

    hoisted.context.subredditName = "ExampleSub";
    hoisted.context.postId = "t3_post";
    hoisted.context.userId = "t2_mod";
    hoisted.reddit.getCurrentUsername.mockResolvedValue("ExampleMod");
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
    hoisted.reddit.getUserById.mockResolvedValue(undefined);
    hoisted.reddit.getUserByUsername.mockResolvedValue(undefined);
    hoisted.untrackSubscriberById.mockResolvedValue({
      status: "complete",
      userIds: ["t2_mod"],
    });
    hoisted.untrackSubscriberByUsername.mockResolvedValue({
      status: "complete",
      userIds: ["t2_user"],
    });
    hoisted.eraseFromRecentSubscribers.mockResolvedValue(undefined);
    hoisted.queuePendingLegacyErasure.mockResolvedValue(true);
  });

  it("shows a self-erasure form with only a confirmation field", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.menu.eraseMyData)?.({} as Request, res);

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: {
          title: string;
          fields: Array<{ name: string; type: string; label?: string }>;
        };
      };
    };
    expect(response.showForm.name).toBe(formNames.eraseMyData);
    expect(response.showForm.form.title).toBe("Sub Goal - Remove My Own Data");
    expect(response.showForm.form.fields).toEqual([
      expect.objectContaining({
        name: "confirm",
        type: "boolean",
        label: "Remove all of my Sub Goal user data",
      }),
    ]);
  });

  it("keeps moderator erasure fields available for username or user id", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.menu.eraseData)?.({} as Request, res);

    const response = json.mock.calls[0]?.[0] as {
      showForm: {
        name: string;
        form: {
          title: string;
          fields: Array<{
            name: string;
            label?: string;
            helpText?: string;
          }>;
        };
      };
    };
    expect(response.showForm.name).toBe(formNames.eraseData);
    expect(response.showForm.form.title).toBe(
      "Sub Goal - Erase Another User's Data",
    );
    expect(response.showForm.form.fields.map((field) => field.name)).toEqual([
      "username",
      "userId",
      "confirm",
    ]);
  });

  it("rejects self-erasure without confirmation", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.eraseMyData)?.(
      { body: { confirm: false } } as Request,
      res,
    );

    expect(json).toHaveBeenCalledWith({
      showToast:
        "You did not confirm removal. Please enable the confirmation toggle before proceeding.",
    });
    expect(hoisted.untrackSubscriberById).not.toHaveBeenCalled();
  });

  it("rejects self-erasure when the user is not logged in", async () => {
    hoisted.context.userId = undefined as unknown as string;
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.eraseMyData)?.(
      { body: { confirm: true } } as Request,
      res,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: "Please log in to remove your Sub Goal user data.",
    });
    expect(hoisted.untrackSubscriberById).not.toHaveBeenCalled();
  });

  it.each(["erase-my-data", "erase-data"] as const)(
    "reports a %s timeout as a timeout, not a failure, and passes a 5 s deadline (#357)",
    async (form) => {
      const start = Date.now();
      hoisted.untrackSubscriberById.mockRejectedValueOnce(
        new SubscriberErasureTimeoutError("recent_subscriber_orders"),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => {
        warn.mockRestore();
        error.mockRestore();
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(
        form === "erase-my-data"
          ? internalRoutes.forms.eraseMyData
          : internalRoutes.forms.eraseData,
      )?.(
        {
          body:
            form === "erase-my-data"
              ? { confirm: true }
              : { confirm: true, userId: "t2_user" },
        } as Request,
        { json } as unknown as Response,
      );

      const deadline = hoisted.untrackSubscriberById.mock
        .calls[0]?.[3] as number;
      expect(deadline - start).toBeGreaterThanOrEqual(5_000);
      expect(deadline - start).toBeLessThan(6_000);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /"event":"erase_user_data_timed_out".*"phase":"recent_subscriber_orders".*"budgetMs":5000/,
        ),
      );
      expect(error).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledOnce();
      expect(JSON.stringify(json.mock.calls[0])).not.toMatch(/success/i);
    },
  );

  it("erases the current user's data from the self-erasure form", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.eraseMyData)?.(
      { body: { confirm: true } } as Request,
      res,
    );

    expect(hoisted.untrackSubscriberById).toHaveBeenCalledWith(
      hoisted.redis,
      "t2_mod",
      "ExampleMod",
      expect.any(Number),
    );
    // #382: the cleanup runs inside the request's erasure deadline.
    expect(hoisted.eraseFromRecentSubscribers).toHaveBeenCalledWith(
      hoisted.redis,
      "ExampleMod",
      "t2_mod",
      expect.any(Number),
    );
    expect(json).toHaveBeenCalledWith({
      showToast: "Your Sub Goal user data has been removed.",
    });
  });

  // Sweep 09A (R-S9-05): the outcome follows the erasure result, not the
  // session lookup. The integration file runs the real erasure.
  it("reports self-erasure success when the stored stats supplied the username", async () => {
    hoisted.reddit.getCurrentUsername.mockRejectedValue(new Error("down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const json = vi.fn();

    await createRouteHarness().get(internalRoutes.forms.eraseMyData)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.eraseFromRecentSubscribers).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({
      showToast: "Your Sub Goal user data has been removed.",
    });
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("erase_self_incomplete"))).toBe(
      false,
    );
    warn.mockRestore();
  });

  it("reports self-erasure as incomplete when no username was known", async () => {
    hoisted.reddit.getCurrentUsername.mockRejectedValue(new Error("down"));
    hoisted.untrackSubscriberById.mockResolvedValue({
      status: "partial",
      userIds: ["t2_mod"],
      reason: "username_unknown",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const json = vi.fn();

    await createRouteHarness().get(internalRoutes.forms.eraseMyData)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("couldn’t be confirmed"),
    });
    const line = warn.mock.calls
      .map((call) => String(call[0]))
      .find((entry) => entry.includes('"erase_self_incomplete"'));
    expect(line).toContain('"reason":"username_unknown"');
    warn.mockRestore();
  });

  // Sweep 09A (R-S9-04): ID erasure runs the recent-subscriber cleanup itself,
  // so the old "cleanup not run" log is gone; only a missing username is
  // reported.
  it("reports moderator erasure by user ID as incomplete only when no username was known", async () => {
    hoisted.reddit.getUserById.mockResolvedValue(undefined);
    hoisted.untrackSubscriberById.mockResolvedValue({
      status: "partial",
      userIds: ["t2_user"],
      reason: "username_unknown",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const json = vi.fn();

    await createRouteHarness().get(internalRoutes.forms.eraseData)?.(
      { body: { userId: "user", confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("try again with their username"),
    });
    expect(
      warn.mock.calls.some((call) =>
        String(call[0]).includes('"erase_user_data_incomplete"'),
      ),
    ).toBe(true);
    expect(
      info.mock.calls.some((call) =>
        String(call[0]).includes("erase_user_recent_cleanup_not_run"),
      ),
    ).toBe(false);
    warn.mockRestore();
    info.mockRestore();
  });

  describe("while the retired subscriber log may hold unindexed entries (#387)", () => {
    const legacyPending = {
      status: "partial",
      userIds: ["t2_user"],
      reason: "legacy_log_pending",
    };

    it("does not report self-erasure success", async () => {
      hoisted.untrackSubscriberById.mockResolvedValue({
        ...legacyPending,
        userIds: ["t2_mod"],
      });
      const json = vi.fn();

      await createRouteHarness().get(internalRoutes.forms.eraseMyData)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledTimes(1);
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining(
          "Older subscriber records are still being cleared",
        ),
      });
    });

    it("does not report moderator erasure by user ID as successful", async () => {
      hoisted.reddit.getUserById.mockResolvedValue({
        id: "t2_user",
        username: "OtherUser",
      });
      hoisted.untrackSubscriberById.mockResolvedValue(legacyPending);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const json = vi.fn();

      await createRouteHarness().get(internalRoutes.forms.eraseData)?.(
        { body: { userId: "user", confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(json).toHaveBeenCalledTimes(1);
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining(
          "Older subscriber records are still being cleared",
        ),
      });
    });

    it("does not report moderator erasure by username as successful", async () => {
      hoisted.untrackSubscriberByUsername.mockResolvedValue(legacyPending);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const json = vi.fn();

      await createRouteHarness().get(internalRoutes.forms.eraseData)?.(
        { body: { username: "OtherUser", confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.untrackSubscriberByUsername).toHaveBeenCalled();
      expect(json).toHaveBeenCalledTimes(1);
      expect(json).toHaveBeenCalledWith({
        showToast: expect.stringContaining(
          "Older subscriber records are still being cleared",
        ),
      });
    });
  });

  it("responds once after moderator erasure continues past an identity lookup failure", async () => {
    hoisted.reddit.getUserById.mockRejectedValue(
      new Error("identity service unavailable"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.eraseData)?.(
      {
        body: { userId: "user", username: "/u/OtherUser", confirm: true },
      } as Request,
      res,
    );

    expect(hoisted.untrackSubscriberById).toHaveBeenCalledWith(
      hoisted.redis,
      "t2_user",
      undefined,
      expect.any(Number),
    );
    expect(hoisted.reddit.getUserByUsername).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining(
        "Some Subscriber Goal data was removed",
      ),
    });
  });

  it.each(["u/Alice", " /u/Alice "])(
    "erases a moderator-entered username %s",
    async (username) => {
      hoisted.reddit.getUserByUsername.mockResolvedValue({
        id: "t2_alice",
        username: "Alice",
      });
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.eraseData)?.(
        { body: { username, confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.reddit.getUserByUsername).toHaveBeenCalledExactlyOnceWith(
        "Alice",
      );
      expect(hoisted.untrackSubscriberById).toHaveBeenCalledExactlyOnceWith(
        hoisted.redis,
        "t2_alice",
        "Alice",
        expect.any(Number),
      );
      expect(json).toHaveBeenCalledExactlyOnceWith({
        showToast: "User data has been erased successfully.",
      });
    },
  );

  it.each(["t2_bob", "  T2_Bob ", " bOb "])(
    "uses the supplied account ID %j before a prefixed username",
    async (userId) => {
      hoisted.reddit.getUserById.mockResolvedValue({
        id: "t2_bob",
        username: "Bob",
      });
      const routes = createRouteHarness();

      await routes.get(internalRoutes.forms.eraseData)?.(
        {
          body: { userId, username: "u/Alice", confirm: true },
        } as Request,
        { json: vi.fn() } as unknown as Response,
      );

      expect(hoisted.reddit.getUserById).toHaveBeenCalledExactlyOnceWith(
        "t2_bob",
      );
      expect(hoisted.reddit.getUserByUsername).not.toHaveBeenCalled();
      expect(hoisted.untrackSubscriberById).toHaveBeenCalledExactlyOnceWith(
        hoisted.redis,
        "t2_bob",
        "Bob",
        expect.any(Number),
      );
    },
  );

  it("rejects a malformed account ID before erasing anything", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();
    await routes.get(internalRoutes.forms.eraseData)?.(
      {
        body: { userId: "not an id!", username: "Alice", confirm: true },
      } as Request,
      { json } as unknown as Response,
    );
    expect(hoisted.reddit.getUserById).not.toHaveBeenCalled();
    expect(hoisted.reddit.getUserByUsername).not.toHaveBeenCalled();
    expect(hoisted.untrackSubscriberById).not.toHaveBeenCalled();
    expect(hoisted.untrackSubscriberByUsername).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledExactlyOnceWith({
      showToast:
        "User data could not be fully erased. Please try again with the user ID.",
    });
  });

  it.each([
    {
      lookup: "missing",
      status: "complete",
      fails: false,
      expected: "User data has been erased successfully.",
    },
    {
      lookup: "throws",
      status: "complete",
      fails: false,
      expected: "Some Subscriber Goal data was removed",
    },
    {
      lookup: "missing",
      status: "partial",
      fails: false,
      expected: "To finish, try again",
    },
    {
      lookup: "throws",
      status: "partial",
      fails: false,
      expected: "To finish, try again",
    },
    {
      lookup: "missing",
      status: "complete",
      fails: true,
      expected: "could not be fully erased",
    },
    {
      lookup: "throws",
      status: "complete",
      fails: true,
      expected: "could not be fully erased",
    },
  ])(
    "reports $status erasure when username lookup $lookup (failure=$fails)",
    async ({ lookup, status, fails, expected }) => {
      if (lookup === "throws")
        hoisted.reddit.getUserByUsername.mockRejectedValue(
          new Error("Reddit unavailable"),
        );
      else hoisted.reddit.getUserByUsername.mockResolvedValue(undefined);
      hoisted.untrackSubscriberByUsername.mockResolvedValue({
        status,
        userIds: status === "complete" ? ["t2_user"] : [],
      });
      if (fails)
        hoisted.untrackSubscriberByUsername.mockRejectedValue(
          new Error("Redis unavailable"),
        );
      const routes = createRouteHarness();
      const json = vi.fn();
      await routes.get(internalRoutes.forms.eraseData)?.(
        { body: { username: "AlIcE", confirm: true } } as Request,
        { json } as unknown as Response,
      );
      expect(hoisted.untrackSubscriberByUsername).toHaveBeenCalledWith(
        hoisted.redis,
        "AlIcE",
        expect.any(Number),
      );
      expect(json).toHaveBeenCalledExactlyOnceWith({
        showToast: expect.stringContaining(expected),
      });
    },
  );

  it("blocks moderator erasure after membership is revoked", async () => {
    hoisted.reddit.getModerators.mockReturnValue({
      all: vi.fn(async () => []),
    });
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.eraseData)?.(
      { body: { userId: "t2_user", confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(json).toHaveBeenCalledWith({
      showToast: expect.stringContaining("moderator of this community"),
    });
    expect(hoisted.reddit.getUserById).not.toHaveBeenCalled();
    expect(hoisted.untrackSubscriberById).not.toHaveBeenCalled();
    expect(hoisted.eraseFromRecentSubscribers).not.toHaveBeenCalled();
  });

  it("responds once with a failure when moderator erasure throws", async () => {
    hoisted.untrackSubscriberById.mockRejectedValue(
      new Error("redis unavailable"),
    );
    const routes = createRouteHarness();
    const json = vi.fn();
    const res = { json } as unknown as Response;

    await routes.get(internalRoutes.forms.eraseData)?.(
      { body: { userId: "t2_user", confirm: true } } as Request,
      res,
    );

    expect(json).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith({
      showToast:
        "User data could not be fully erased. Please try again with the user ID.",
    });
  });

  it.each([
    {
      label: "username_unknown",
      result: {
        status: "partial",
        userIds: ["t2_user"],
        reason: "username_unknown",
        usernameUnknown: true,
      },
    },
    {
      label: "legacy_log_pending with usernameUnknown",
      result: {
        status: "partial",
        userIds: ["t2_user"],
        reason: "legacy_log_pending",
        usernameUnknown: true,
      },
    },
  ] as const)(
    "queues legacy erasure retry from moderator form on $label (#514)",
    async ({ result }) => {
      hoisted.untrackSubscriberById.mockResolvedValue(result);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.eraseData)?.(
        { body: { userId: "t2_user", confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.queuePendingLegacyErasure).toHaveBeenCalledWith(
        hoisted.redis,
        "t2_user",
        "erase_user_data",
      );
    },
  );

  it.each([
    {
      label: "username_unknown",
      result: {
        status: "partial",
        userIds: ["t2_mod"],
        reason: "username_unknown",
        usernameUnknown: true,
      },
    },
    {
      label: "legacy_log_pending with usernameUnknown",
      result: {
        status: "partial",
        userIds: ["t2_mod"],
        reason: "legacy_log_pending",
        usernameUnknown: true,
      },
    },
  ] as const)(
    "queues legacy erasure retry from self-erasure form on $label (#514)",
    async ({ result }) => {
      hoisted.reddit.getCurrentUsername.mockResolvedValue(undefined);
      hoisted.reddit.getCurrentUser.mockResolvedValue(undefined);
      hoisted.untrackSubscriberById.mockResolvedValue(result);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const routes = createRouteHarness();
      const json = vi.fn();

      await routes.get(internalRoutes.forms.eraseMyData)?.(
        { body: { confirm: true } } as Request,
        { json } as unknown as Response,
      );

      expect(hoisted.queuePendingLegacyErasure).toHaveBeenCalledWith(
        hoisted.redis,
        "t2_mod",
        "erase_self",
      );
    },
  );

  it("does not queue legacy erasure retry when erasure completes with a known username", async () => {
    const routes = createRouteHarness();
    const json = vi.fn();

    await routes.get(internalRoutes.forms.eraseMyData)?.(
      { body: { confirm: true } } as Request,
      { json } as unknown as Response,
    );

    expect(hoisted.queuePendingLegacyErasure).not.toHaveBeenCalled();
  });
});
