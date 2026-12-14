import { afterEach, beforeEach, expect } from "vitest";
import { setDiagnosticFieldCapListener } from "../../shared/diagnostics";

// #227: any test that logs a diagnostic over the context field cap fails, so
// adding a field to a full event can't silently drop another one.
const overCap: string[] = [];

beforeEach(() => {
  overCap.length = 0;
  setDiagnosticFieldCapListener((event, dropped) => {
    overCap.push(`${event} dropped ${dropped.join(",")}`);
  });
});

afterEach(() => {
  setDiagnosticFieldCapListener(undefined);
  const found = overCap.splice(0);
  expect(found, "diagnostic context over the field cap").toEqual([]);
});
