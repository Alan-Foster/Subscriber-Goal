import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDiagnosticOnceKeys } from "../../shared/diagnostics";
import {
  parseRecentSubscriberOrder,
  serializeRecentSubscriberOrder,
} from "./recentSubscriberOrder";

afterEach(() => {
  vi.restoreAllMocks();
  resetDiagnosticOnceKeys();
});

describe("parseRecentSubscriberOrder detection (R-S9-16)", () => {
  it("treats unreadable stored orders as absent and logs once without the contents", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(parseRecentSubscriberOrder("{not json t2_secret")).toBeUndefined();
    expect(
      parseRecentSubscriberOrder('{"userId":"t2_secret"}'),
    ).toBeUndefined();
    expect(parseRecentSubscriberOrder("{not json")).toBeUndefined();

    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"reason":"json_invalid"');
    expect(lines[1]).toContain('"reason":"shape_invalid"');
    expect(lines.join("")).not.toContain("t2_secret");
  });

  it("logs nothing for a missing or valid order", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const order = {
      timestamp: 1,
      operationId: "op",
      userId: "t2_x",
      erasureGeneration: "g",
    };

    expect(parseRecentSubscriberOrder(undefined)).toBeUndefined();
    expect(
      parseRecentSubscriberOrder(serializeRecentSubscriberOrder(order)),
    ).toEqual(order);
    expect(warn).not.toHaveBeenCalled();
  });
});
