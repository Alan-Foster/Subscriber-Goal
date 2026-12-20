import { vi } from "vitest";

// #534: the browser build ships a trimmed copy of messages.json. Tests that
// run in a browser-like environment (jsdom) get the same copy, so client code
// that reaches a server-only message fails here instead of on a live post.
// Server tests run in Node and keep the full catalog.
if ("document" in globalThis) {
  vi.doMock("../../shared/i18n/messages.json", async (importOriginal) => {
    const { toClientCatalog } =
      await import("../../shared/i18n/clientMessages");
    const original = await importOriginal<{
      default: Parameters<typeof toClientCatalog>[0];
    }>();
    const trimmed = toClientCatalog(original.default);
    return { ...trimmed, default: trimmed };
  });
}
