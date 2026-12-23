// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ProgressBar } from "./ProgressBar";

describe("ProgressBar", () => {
  it("formats subscriber counts with shared display rules", () => {
    const html = renderToStaticMarkup(
      <ProgressBar
        label="Goal progress"
        current={12632}
        end={15000}
        start={0}
        showText
      />,
    );

    expect(html).toContain("12632 / 15k");
  });

  it("exposes progress semantics without being a button", () => {
    const html = renderToStaticMarkup(
      <ProgressBar label="Goal progress" current={50} end={100} start={0} />,
    );

    expect(html).not.toContain("<button");
    expect(html).toContain('role="progressbar" aria-label="Goal progress"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain("sg-hover-grow");
  });
});

describe("ProgressBar replay", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(Element.prototype, "animate");
  });

  it.each([
    ["restarts the fill from empty on every click", false, 2],
    ["stays still when reduced motion is preferred", true, 0],
  ])("%s", async (_, reducedMotion, replays) => {
    const animate = vi.fn<typeof Element.prototype.animate>();
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value: animate,
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: reducedMotion,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <ProgressBar label="Goal progress" current={50} end={100} start={0} />,
      ),
    );
    expect(animate).not.toHaveBeenCalled();
    const bar = container.querySelector<HTMLElement>('[role="progressbar"]')!;
    await act(async () => bar.click());
    await act(async () => bar.click());

    expect(animate).toHaveBeenCalledTimes(replays);
    if (replays) {
      expect(animate.mock.calls[0]?.[0]).toEqual([{ width: "0%", offset: 0 }]);
      expect(animate.mock.contexts[0]).toBe(bar.firstElementChild);
    }
    await act(async () => root.unmount());
  });
});
