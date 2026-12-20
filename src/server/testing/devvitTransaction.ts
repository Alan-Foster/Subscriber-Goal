/**
 * Devvit 0.15.8 runs the whole transaction and then rejects EXEC if any reply is
 * nil, such as a SET NX whose key already exists (production shape S12 in
 * audit/error-shapes.md). The writes have still been made. Fakes pass their
 * replies through here so a test fails the way production does.
 */
export function rejectNilReplies<T>(replies: T[]): T[] {
  const index = replies.findIndex((reply) => reply === null);
  if (index >= 0)
    throw new Error(
      `2 UNKNOWN: unable to transform result of command ${index + 1} of ${replies.length} in transaction: valkey nil message`,
    );
  return replies;
}
