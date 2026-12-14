// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNotificationSettings } from "./useNotificationSettings";

describe("useNotificationSettings", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("blocks a duplicate mutation before React rerenders", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let update:
      ReturnType<typeof useNotificationSettings>["update"] | undefined;
    let resolveMutation: ((response: Response) => void) | undefined;
    const mutationResponse = new Promise<Response>((resolve) => {
      resolveMutation = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "notification-settings",
            authenticated: true,
            enabled: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockReturnValueOnce(mutationResponse);
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    const root = createRoot(container);

    const Harness = () => {
      const settings = useNotificationSettings(true);
      update = settings.update;
      return null;
    };
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    let first: ReturnType<NonNullable<typeof update>> | undefined;
    let second: ReturnType<NonNullable<typeof update>> | undefined;
    await act(async () => {
      first = update?.(true);
      second = update?.(true);
      await expect(second).resolves.toBeNull();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveMutation?.(
      new Response(
        JSON.stringify({
          type: "notification-settings",
          authenticated: true,
          enabled: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await act(async () => {
      await first;
    });
    await act(async () => root.unmount());
  });

  const settingsResponse = (enabled: boolean) =>
    new Response(
      JSON.stringify({
        type: "notification-settings",
        authenticated: true,
        enabled,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const mountSettings = async (fetchMock: ReturnType<typeof vi.fn>) => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("fetch", fetchMock);
    let current: ReturnType<typeof useNotificationSettings> | undefined;
    const Harness = () => {
      current = useNotificationSettings(true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    return { root, read: () => current };
  };

  it.each([
    {
      fault: "a rejected save",
      respond: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              status: "error",
              message: "Could not update notifications.",
              messageKey: "errors.notifications.update",
            }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          ),
        ),
    },
    {
      fault: "a lost response",
      respond: () => Promise.reject(new TypeError("Failed to fetch")),
    },
  ])(
    "keeps the last confirmed setting after $fault and settles a retry on the server value",
    async ({ respond }) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(settingsResponse(false))
        .mockImplementationOnce(respond)
        .mockResolvedValueOnce(settingsResponse(true));
      const { root, read } = await mountSettings(fetchMock);
      expect(read()?.settings?.enabled).toBe(false);

      let failed: unknown;
      await act(async () => {
        failed = await read()?.update(true);
      });
      expect(failed).toBeNull();
      expect(read()?.settings?.enabled).toBe(false);
      expect(read()?.error).toBeTruthy();
      expect(read()?.submitting).toBe(false);

      let retried: unknown;
      await act(async () => {
        retried = await read()?.update(true);
      });
      expect(retried).toEqual(expect.objectContaining({ enabled: true }));
      expect(read()?.settings?.enabled).toBe(true);
      expect(read()?.error).toBeNull();
      const posts = fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === "POST",
      );
      expect(posts).toHaveLength(2);
      for (const [, init] of posts) {
        expect(JSON.parse((init as { body: string }).body)).toEqual({
          enabled: true,
        });
      }
      await act(async () => root.unmount());
      warn.mockRestore();
    },
  );
});
