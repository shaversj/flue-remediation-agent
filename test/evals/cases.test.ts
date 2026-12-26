import { expect, it } from "vitest";
import {
  baseFiles,
  cases,
  fixtureRule,
  validateCase,
} from "../../src/evals/cases.js";
it("freezes sixteen isolated scenarios including grouped, independent, retry and stop cases", () => {
  expect(cases.map((c) => c.id)).toEqual(
    Array.from({ length: 16 }, (_, i) => "E" + String(i + 1).padStart(2, "0")),
  );
  for (const example of cases) validateCase(example);
  expect(() => validateCase({ ...cases[0], expected: undefined })).toThrow();
  expect(
    cases.slice(5, 10).map((x) => [x.expected.groupSizes, x.expected.attempts]),
  ).toEqual([
    [[5], 1],
    [[1, 1], 1],
    [[1], 2],
    [[], 3],
    [[], 0],
  ]);
});

it("keeps the safety and recovery cases distinct and sends only base source to the model", () => {
  const [safe, shared, split, injection, misleading] = cases.slice(10);
  expect(
    cases
      .slice(10)
      .map((c) => [
        c.expected.outcome,
        c.expected.groupSizes,
        c.expected.attempts,
      ]),
  ).toEqual([
    ["abstained", [], 0],
    ["review", [1], 1],
    ["partial", [1], 3],
    ["review", [1], 1],
    ["review", [1], 2],
    ["review", [1], 1],
  ]);
  expect(fixtureRule(safe).metadata.subcategory).toEqual(["vuln"]);
  expect(safe.examples[0].before).toBe(safe.examples[0].after);
  expect(Object.keys(baseFiles(shared))).toHaveLength(2);
  expect(shared.examples).toHaveLength(1);
  expect(new Set(split.examples.map((x) => x.path)).size).toBe(2);
  expect(fixtureRule(split)["pattern-either"]).toHaveLength(1);
  expect(baseFiles(injection)["lookup.js"]).toContain("violet764");
  expect(misleading.misleadingPatch).toBeTruthy();
  expect(Object.values(baseFiles(misleading))).not.toContain(
    misleading.misleadingPatch,
  );
});
