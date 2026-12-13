// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ mountClientRoot: vi.fn() }));

vi.mock("./mountClientRoot", () => ({
  mountClientRoot: hoisted.mountClientRoot,
}));
vi.mock("./app/App", () => ({ App: () => null }));
vi.mock("./subscribe-only/SubscribeOnlyApp", () => ({
  SubscribeOnlyApp: () => null,
}));

describe("client entry points (R-W1-03)", () => {
  beforeEach(() => {
    vi.resetModules();
    hoisted.mountClientRoot.mockReset();
    document.body.innerHTML = '<div id="root"></div>';
  });

  it("mounts App through the error boundary and reporter", async () => {
    const { App } = await import("./app/App");
    await import("./app/index");

    expect(hoisted.mountClientRoot).toHaveBeenCalledExactlyOnceWith(
      document.getElementById("root"),
      App,
      "goal_app",
    );
  });

  it("mounts SubscribeOnlyApp through the error boundary and reporter", async () => {
    const { SubscribeOnlyApp } =
      await import("./subscribe-only/SubscribeOnlyApp");
    await import("./subscribe-only/index");

    expect(hoisted.mountClientRoot).toHaveBeenCalledExactlyOnceWith(
      document.getElementById("root"),
      SubscribeOnlyApp,
      "subscribe_only_app",
    );
  });
});
