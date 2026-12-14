type ConsoleSpy = { mock: { calls: unknown[][] } };

const prefix = "[diagnostic] ";

/** The parsed payloads a console spy received for one diagnostic event. */
export function diagnosticLines(
  spy: ConsoleSpy,
  event: string,
): Record<string, unknown>[] {
  return spy.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith(prefix))
    .map(
      (line) =>
        JSON.parse(line.slice(prefix.length)) as Record<string, unknown>,
    )
    .filter((payload) => payload.event === event);
}
