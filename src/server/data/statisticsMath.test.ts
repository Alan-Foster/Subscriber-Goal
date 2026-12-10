import { describe, expect, it } from "vitest";
import {
  bitCount,
  compareStatisticsValues,
  difference,
  empty,
  estimate,
  hash32,
  intersection,
  union,
} from "./statisticsMath";

describe("statistics bitmap math", () => {
  it("combines overlapping bitmaps without modifying the inputs", () => {
    const left = Buffer.from([0b1010, 0b0011]);
    const right = new Uint8Array([0b1100]);

    const combined = union([left, undefined, right]);
    expect(combined).toHaveLength(2048);
    expect(combined.slice(0, 2)).toEqual(new Uint8Array([0b1110, 0b0011]));
    expect(intersection(left, right).slice(0, 2)).toEqual(
      new Uint8Array([0b1000, 0]),
    );
    expect(difference(left, right).slice(0, 2)).toEqual(
      new Uint8Array([0b0010, 0b0011]),
    );
    expect(left).toEqual(Buffer.from([0b1010, 0b0011]));
    expect(right).toEqual(new Uint8Array([0b1100]));
  });

  it("counts set bits and handles empty and saturated estimates", () => {
    expect(bitCount(new Uint8Array([0b1010, 0xff]))).toBe(10);
    expect(estimate(new Uint8Array([0b1010, 0xff]))).toBe(10);
    expect(estimate(empty())).toBe(0);
    expect(estimate(empty().fill(0xff))).toBeNull();
  });

  it("preserves the hash used for stored CTA labels", () => {
    expect(hash32("cta-label:Join")).toBe(2067948220);
  });
});

describe("compareStatisticsValues", () => {
  it.each([
    [5, 0, true, 5, null, "new"],
    [0, 0, true, 0, 0, "unchanged"],
    [2, 3, true, -1, -33.33, "decrease"],
    [2.345, 2, true, 0.35, 17.5, "increase"],
    [null, 5, true, null, null, "unavailable"],
    [8, null, true, null, null, "unavailable"],
    [8, 5, false, null, null, "unavailable"],
  ])(
    "compares %s against %s with availability %s",
    (value, previous, available, absoluteChange, percentChange, status) => {
      expect(compareStatisticsValues(value, previous, available)).toEqual({
        value: value === 2.345 ? 2.35 : value,
        previousValue: previous,
        absoluteChange,
        percentChange,
        comparisonStatus: status,
      });
    },
  );
});
