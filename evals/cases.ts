import { strict as assert } from "node:assert";
import { query, files, html, folder, redirect } from "./fixtures/examples.js";
import type { Example } from "./fixtures/examples.js";

export type Scenario = {
  id: string;
  examples: Example[];
  failures: number;
  expected: {
    groupSizes: number[];
    attempts: number;
    outcome: "review" | "exhausted" | "skipped";
  };
};
function scenario(
  id: string,
  examples: Example[],
  groups = [1],
  failures = 0,
): Scenario {
  return {
    id,
    examples,
    failures,
    expected: {
      groupSizes: groups,
      attempts: groups.length ? failures + 1 : failures,
      outcome: groups.length ? "review" : failures ? "exhausted" : "skipped",
    },
  };
}
export const cases = [
  scenario("E01", [query()]),
  scenario("E02", [html]),
  scenario("E03", [files]),
  scenario("E04", [folder]),
  scenario("E05", [redirect]),
  scenario("E06", [query(5)], [5]),
  scenario("E07", [query(), html], [1, 1]),
  scenario("E08", [query()], [1], 1),
  scenario("E09", [query()], [], 3),
  scenario("E10", [query()], []),
];
export function validateCase(c: Partial<Scenario>): asserts c is Scenario {
  assert(c.expected && c.id && c.examples?.length && c.failures !== undefined);
  assert(c.expected.attempts >= 0 && c.expected.attempts <= 3);
  assert.equal(
    c.expected.outcome === "review",
    c.expected.groupSizes.length > 0,
  );
  for (const x of c.examples)
    assert(
      x.path &&
        x.pattern &&
        x.check &&
        x.before &&
        x.after &&
        x.before !== x.after,
    );
}
export function baseFiles(c: Scenario): Record<string, string> {
  return Object.fromEntries(c.examples.map((x) => [x.path, x.before + "\n"]));
}
// One fixture rule deliberately spans two unrelated fixes in the seventh case.
export function fixtureRule(c: Scenario) {
  return {
    id: "fixture.insecure-operation",
    message: "Review unsafe operation",
    languages: ["javascript"],
    severity: "ERROR",
    metadata: {
      category: "security",
      subcategory: [c.id === "E10" ? "audit" : "vuln"],
    },
    "pattern-either": c.examples.map((x) => ({ pattern: x.pattern })),
  };
}
