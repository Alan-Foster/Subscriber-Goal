// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import appHtml from "./app.html?raw";
import subscribeOnlyHtml from "./subscribe-only.html?raw";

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

const htmlFiles = {
  "app.html": appHtml,
  "subscribe-only.html": subscribeOnlyHtml,
} as const;

describe("HTML loading outline (#534)", () => {
  const readRoot = (file: keyof typeof htmlFiles) => {
    const doc = new DOMParser().parseFromString(htmlFiles[file], "text/html");
    return doc.getElementById("root");
  };

  it.each([
    ["app.html", 5],
    ["subscribe-only.html", 1],
  ] as const)(
    "%s shows an outline inside #root before scripts run",
    (file, bars) => {
      const outline = readRoot(file)?.querySelector(".sg-html-outline");
      expect(outline?.getAttribute("aria-busy")).toBe("true");
      expect(outline?.children).toHaveLength(bars);
    },
  );

  it.each(["app.html", "subscribe-only.html"] as const)(
    "%s outline has no text, links or buttons",
    (file) => {
      const root = readRoot(file);
      expect(root?.textContent?.trim()).toBe("");
      expect(root?.querySelector("a, button, input")).toBeNull();
    },
  );
});
