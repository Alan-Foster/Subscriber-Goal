// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SkeletonPage } from "./app/components/SkeletonPage";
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
  it.each([
    [234, 4],
    [320, 5],
  ])(
    "shows the same loading shapes at %i px before and after React mounts",
    (height, count) => {
      const doc = new DOMParser().parseFromString(appHtml, "text/html");
      const host = document.createElement("div");
      host.innerHTML =
        doc.getElementById("root")!.innerHTML +
        renderToStaticMarkup(createElement(SkeletonPage));
      const style = document.createElement("style");
      style.textContent = doc.querySelector("style")!.textContent;
      document.body.append(style, host);
      try {
        // jsdom doesn't evaluate viewport queries. Apply matching height rules.
        for (const rule of Array.from(style.sheet!.cssRules)) {
          if (!(rule instanceof CSSMediaRule)) continue;
          const limit = /max-height:\s*(\d+)px/.exec(rule.conditionText);
          if (limit && height <= Number(limit[1])) {
            style.textContent += Array.from(
              rule.cssRules,
              (child) => child.cssText,
            ).join("\n");
          }
        }
        expect(host.children).toHaveLength(2);
        for (const outline of Array.from(host.children)) {
          expect(getComputedStyle(outline).maxHeight).toBe("100vh");
          const visible = Array.from(outline.children).filter(
            (child) => getComputedStyle(child).display !== "none",
          );
          expect(visible).toHaveLength(count);
          expect(visible).toEqual(Array.from(outline.children).slice(-count));
        }
      } finally {
        host.remove();
        style.remove();
      }
    },
  );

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
