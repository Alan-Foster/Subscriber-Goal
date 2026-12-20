// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { setDiagnosticReporter } from "../shared/diagnostics";
import { translate } from "../shared/i18n/catalog";
import { mountClientRoot } from "./mountClientRoot";

const Healthy = () => <p>goal ready</p>;
const Broken = (): never => {
  throw new TypeError("Cannot read properties of undefined (reading 'goal')");
};

describe("mountClientRoot (R-W1-03)", () => {
  let container: HTMLDivElement;
  let root: Root | undefined;
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    container.remove();
    setDiagnosticReporter(undefined);
    vi.restoreAllMocks();
  });

  const mount = async (App: () => ReactNode) => {
    await act(async () => {
      root = mountClientRoot(container, App, "goal_app");
    });
  };

  const reports = () =>
    fetchSpy.mock.calls
      .filter(([url]) => url === "/api/client-diagnostic")
      .map(([, init]) => JSON.parse((init as RequestInit).body as string));

  it("renders the app and sends nothing when it renders", async () => {
    await mount(Healthy);

    expect(container.textContent).toBe("goal ready");
    expect(reports()).toEqual([]);
  });

  it("shows the localized load error and reports one bounded render failure", async () => {
    await mount(Broken);

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      translate("en", "post.loadError"),
    );
    expect(reports()).toEqual([
      {
        level: "error",
        event: "client_render_failed",
        workflow: "goal_app",
        phase: "render",
        errorName: "TypeError",
      },
    ]);
  });

  it("shows the English fallback whatever the browser language", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("de-DE");

    await mount(Broken);

    expect(container.textContent).toBe(translate("en", "post.loadError"));
  });

  it("replaces the HTML loading outline when the app renders (#534)", async () => {
    container.innerHTML =
      '<div class="sg-html-outline" aria-busy="true"><div></div></div>';

    await mount(Healthy);

    expect(container.querySelector(".sg-html-outline")).toBeNull();
    expect(container.textContent).toBe("goal ready");
  });
});
