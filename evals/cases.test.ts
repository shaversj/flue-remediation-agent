import { expect, it } from "vitest";
import { cases, validateCase } from "./cases.js";
it("freezes ten isolated scenarios including grouped, independent, retry and stop cases", () => {
  expect(cases.map((c) => c.id)).toEqual(
    Array.from({ length: 10 }, (_, i) => "E" + String(i + 1).padStart(2, "0")),
  );
  for (const example of cases) validateCase(example);
  expect(() => validateCase({ ...cases[0], expected: undefined })).toThrow();
  expect(
    cases.slice(5).map((x) => [x.expected.groupSizes, x.expected.attempts]),
  ).toEqual([
    [[5], 1],
    [[1, 1], 1],
    [[1], 2],
    [[], 3],
    [[], 0],
  ]);
});
