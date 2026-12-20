// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { isMessageKey, translate } from "../shared/i18n/catalog";

describe("browser tests use the client message catalog (#534)", () => {
  it("has no server-only messages, as in the browser build", () => {
    expect(isMessageKey("moderator.delete.notDeleted")).toBe(false);
    expect(() =>
      translate("en", "moderator.delete.notDeleted", { operationId: "x" }),
    ).toThrow("Unknown localization key");
  });

  it("still has the messages the browser uses", () => {
    expect(isMessageKey("errors.api.forbidden")).toBe(true);
    expect(translate("de", "errors.api.forbidden")).not.toBe("");
  });
});
