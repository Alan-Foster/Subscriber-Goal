// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { diagnosticLines } from "../../server/testing/diagnosticLines";
import {
  createStatisticsEventId,
  recordStatisticsEvent,
} from "./statisticsAnalytics";

describe("statistics analytics identity", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the platform UUID generator when available", () => {
    vi.stubGlobal("crypto", {
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });
    expect(createStatisticsEventId()).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
  });

  it("builds a UUID from secure random bytes when randomUUID is unavailable", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.forEach((_, index) => {
          bytes[index] = index;
        });
        return bytes;
      },
    });
    expect(createStatisticsEventId()).toBe(
      "00010203-0405-4607-8809-0a0b0c0d0e0f",
    );
  });

  it("fails closed instead of generating a predictable identifier", () => {
    vi.stubGlobal("crypto", undefined);
    expect(() => createStatisticsEventId()).toThrow(
      "Secure random values are unavailable.",
    );
  });
});

describe("14A statistics event transport", () => {
  const eventId = "11111111-1111-4111-8111-111111111111";
  const send = async (fetchEvent: typeof fetch) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", fetchEvent);
    const returned = recordStatisticsEvent("cta_click", eventId);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      returned,
      lines: diagnosticLines(warn, "statistics_event_failed"),
    };
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the event once and stays quiet when it is accepted", async () => {
    const fetchEvent = vi.fn<typeof fetch>(async () => Response.json({}));
    const { returned, lines } = await send(fetchEvent);
    expect(returned).toBe(eventId);
    expect(JSON.parse(fetchEvent.mock.calls[0]?.[1]?.body as string)).toEqual({
      type: "cta_click",
      eventId,
    });
    expect(fetchEvent).toHaveBeenCalledOnce();
    expect(lines).toEqual([]);
  });

  it.each([
    ["the server refuses it", async () => new Response(null, { status: 503 })],
    [
      "the network fails",
      async () => {
        throw new TypeError("Failed to fetch");
      },
    ],
    [
      "fetch throws at once",
      () => {
        throw new TypeError("keepalive quota exceeded");
      },
    ],
  ] as const)(
    "keeps the click and logs once when %s",
    async (_label, reply) => {
      const { returned, lines } = await send(reply);
      expect(returned).toBe(eventId);
      expect(lines).toEqual([expect.objectContaining({ phase: "cta_click" })]);
    },
  );

  it("falls back to an in-memory visitor ID when browser storage throws", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    });
    const fetchEvent = vi.fn<typeof fetch>(async () => Response.json({}));
    const { returned, lines } = await send(fetchEvent);
    expect(returned).toBe(eventId);
    expect(fetchEvent).toHaveBeenCalledOnce();
    expect(lines).toEqual([]);
  });
});
