import type { StatisticsComparableValue } from "../../shared/types/api";

export const bitmapBits = 16_384;
const bitmapBytes = bitmapBits / 8;

export function hash32(value: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1)
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  return hash >>> 0;
}

export const empty = (): Uint8Array => new Uint8Array(bitmapBytes);
/** Merge old packed bits and new slots before estimating or intersecting. */
export function readStatisticsBitmap(
  stored: Buffer | undefined,
  slots: string | null,
): Uint8Array {
  const result = union([stored]);
  if (!slots) return result;
  for (
    let index = slots.indexOf("1");
    index >= 0 && index < bitmapBits;
    index = slots.indexOf("1", index + 1)
  ) {
    const byte = index >> 3;
    result[byte] = result[byte]! | (1 << (7 - (index % 8)));
  }
  return result;
}
export function union(
  buffers: Array<Buffer | Uint8Array | undefined>,
): Uint8Array {
  const result = empty();
  for (const buffer of buffers)
    if (buffer)
      for (
        let index = 0;
        index < Math.min(result.length, buffer.length);
        index += 1
      )
        result[index] = result[index]! | buffer[index]!;
  return result;
}
export function intersection(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = empty();
  for (let index = 0; index < result.length; index += 1)
    result[index] = left[index]! & right[index]!;
  return result;
}
export function difference(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = empty();
  for (let index = 0; index < result.length; index += 1)
    result[index] = left[index]! & ~right[index]!;
  return result;
}
export function bitCount(bitmap: Uint8Array): number {
  let count = 0;
  for (const byte of bitmap) {
    let value = byte;
    while (value > 0) {
      value &= value - 1;
      count += 1;
    }
  }
  return count;
}
export function estimate(bitmap: Uint8Array): number | null {
  const occupied = bitCount(bitmap);
  return occupied === 0
    ? 0
    : occupied >= bitmapBits
      ? null
      : Math.round(-bitmapBits * Math.log(1 - occupied / bitmapBits));
}
export const round = (value: number) => Math.round(value * 100) / 100;

export function compareStatisticsValues(
  value: number | null,
  previousValue: number | null,
  comparisonAvailable = true,
): StatisticsComparableValue {
  if (value === null || previousValue === null || !comparisonAvailable)
    return {
      value,
      previousValue,
      absoluteChange: null,
      percentChange: null,
      comparisonStatus: "unavailable",
    };
  const absoluteChange = round(value - previousValue);
  const percentChange =
    previousValue === 0
      ? value === 0
        ? 0
        : null
      : round((absoluteChange / previousValue) * 100);
  return {
    value: round(value),
    previousValue: round(previousValue),
    absoluteChange,
    percentChange,
    comparisonStatus:
      previousValue === 0 && value > 0
        ? "new"
        : absoluteChange > 0
          ? "increase"
          : absoluteChange < 0
            ? "decrease"
            : "unchanged",
  };
}
