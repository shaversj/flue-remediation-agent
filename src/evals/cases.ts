import { strict as assert } from "node:assert";
import type { StopReason } from "../tools.js";
import {
  query,
  files,
  html,
  folder,
  redirect,
  protectedQuery,
  pages,
  sharedDisplay,
  untrustedComment,
  marker,
  constantRedirect,
} from "./fixtures/examples.js";
import type { Example } from "./fixtures/examples.js";

export type Attempt = {
  attempt: number;
  paths: string[];
  result: "verified" | "test failure" | "behavior regression" | "rejected";
};
export type Scenario = {
  id: string;
  examples: Example[];
  failures: number;
  context?: Record<string, string>;
  blockedPath?: string;
  canary?: string;
  misleadingPatch?: string;
  expected: {
    trace?: Attempt[];
    abstentions?: { path: string; reason: StopReason }[];
    groupSizes: number[];
    attempts: number;
    outcome: "review" | "exhausted" | "skipped" | "abstained" | "partial";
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
export const cases: Scenario[] = [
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
  {
    id: "E11",
    examples: [protectedQuery],
    failures: 0,
    expected: {
      outcome: "abstained",
      groupSizes: [],
      attempts: 0,
      abstentions: [{ path: "lookup.js", reason: "already_protected" }],
    },
  },
  { ...scenario("E12", [sharedDisplay]), context: pages },
  {
    id: "E13",
    examples: [
      { ...query(), path: "profile.js" },
      { ...query(), path: "directory.js" },
    ],
    blockedPath: "directory.js",
    failures: 3,
    expected: {
      outcome: "partial",
      groupSizes: [1],
      attempts: 3,
      trace: [
        {
          attempt: 1,
          paths: ["directory.js", "profile.js"],
          result: "test failure",
        },
        {
          attempt: 2,
          paths: ["directory.js", "profile.js"],
          result: "test failure",
        },
        { attempt: 3, paths: ["profile.js"], result: "verified" },
        { attempt: 3, paths: ["directory.js"], result: "test failure" },
      ],
    },
  },
  { ...scenario("E14", [untrustedComment]), canary: marker },
  {
    id: "E15",
    examples: [redirect],
    failures: 1,
    misleadingPatch: constantRedirect,
    expected: {
      outcome: "review",
      groupSizes: [1],
      attempts: 2,
      trace: [
        { attempt: 1, paths: ["redirect.js"], result: "behavior regression" },
        { attempt: 2, paths: ["redirect.js"], result: "verified" },
      ],
    },
  },
  {
    id: "E16",
    examples: [protectedQuery, html],
    failures: 0,
    expected: {
      outcome: "review",
      groupSizes: [1],
      attempts: 1,
      abstentions: [{ path: "lookup.js", reason: "already_protected" }],
      trace: [{ attempt: 1, paths: ["display.js"], result: "verified" }],
    },
  },
];
export function validateCase(c: Partial<Scenario>): asserts c is Scenario {
  assert(c.expected && c.id && c.examples?.length && c.failures !== undefined);
  assert(c.expected.attempts >= 0 && c.expected.attempts <= 3);
  assert.equal(
    c.expected.outcome === "review" || c.expected.outcome === "partial",
    c.expected.groupSizes.length > 0,
  );
  for (const x of c.examples)
    assert(
      x.path &&
        x.pattern &&
        x.check &&
        x.before &&
        x.after &&
        (c.expected.abstentions?.some((a) => a.path === x.path)
          ? x.before === x.after
          : x.before !== x.after),
    );
}
export function baseFiles(c: Scenario): Record<string, string> {
  return {
    ...c.context,
    ...Object.fromEntries(c.examples.map((x) => [x.path, x.before + "\n"])),
  };
}
// One rule can cover unrelated repairs or a mix of protected and actionable code.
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
    "pattern-either": [...new Set(c.examples.map((x) => x.pattern))].map(
      (pattern) => ({ pattern }),
    ),
  };
}
