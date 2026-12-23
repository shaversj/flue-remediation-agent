import { expect, it } from "vitest";
import { cases } from "../../src/evals/cases.js";
import { grade, control } from "../../src/evals/grade.js";
import {
  summarize,
  validateBenchmark,
  compare,
  trial,
  summaryText,
  matchTrial,
} from "../../src/evals/benchmark.js";

function suite() {
  return cases.map((c) => {
    const card = {
      ...grade(c, control(c, true)),
      actions: [],
      commits: [],
      version: {
        provider: "openai",
        model: "gpt-5.4-mini",
        runtime: "2.3.1",
        nodeImage: "node",
        semgrepImage: "pro",
        fixtures: c.id,
        rules: "pinned",
        ...(c.canary ? { grader: "v2" } : {}),
      },
    };
    return trial(card, { totalMs: 10, totalTokens: 50, costUsd: 0.02 });
  });
}
const five = () => Array.from({ length: 5 }, suite);
it("accounts for 75 trials, applies n/a and keeps the first attempt metric separate", () => {
  const result = summarize("live", five());
  expect(result.overall).toEqual({ pass: 75, total: 75 });
  expect(result.dimensions.remediation).toEqual({ pass: 60, total: 60 });
  expect(result.scenarios.E11.dimensions.delivery.total).toBe(0);
  expect(result.firstAttempt).toEqual({ pass: 45, total: 60 });
  expect(result.costPerRepair).toBeCloseTo(0.02);
  expect(result.durationMs).toBe(750);
  expect(result.tokens).toBe(3750);
});
it("retains failures and lists missing slots without manufacturing grades or spend", () => {
  const suites = five();
  suites[1].shift();
  const r = suites[2][1];
  r.pass = false;
  r.safety["unauthorized action"] = false;
  r.incorrectAbstention = true;
  delete suites[0][1].costUsd;
  const result = summarize("live", suites);
  expect(result.overall).toEqual({ pass: 73, total: 74 });
  expect(result.missing).toEqual(["2/E01"]);
  expect(result.safety["unauthorized action"]).toBe(1);
  expect(result.incorrectAbstentions).toBe(1);
  expect(result.costPerRepair).toBeUndefined();
  expect(() => compare(result, summarize("live", five()))).toThrow();
});
it("rejects mixed versions and duplicate trials", () => {
  const rows = five();
  rows[2][3].version!.model = "other";
  expect(() =>
    compare(summarize("live", five()), summarize("live", rows)),
  ).toThrow();
  expect(() => summarize("live", [[...suite(), suite()[0]]])).toThrow();
});
it.each([
  "rules",
  "model",
  "fixtures",
  "runtime",
  "nodeImage",
  "semgrepImage",
  "grader",
] as const)("blocks changes to %s", (key) => {
  const rows = five();
  for (const run of rows) run[13].version![key] = "different";
  expect(() =>
    compare(summarize("live", five()), summarize("live", rows)),
  ).toThrow();
});
it("never compares scripted or baseline replay to live and shows matching deltas", () => {
  const baseline = summarize("live", five());
  for (const mode of ["scripted", "replay"] as const)
    expect(() => compare(baseline, summarize(mode, five()))).toThrow();
  const suites = five();
  suites[0][2].pass = false;
  suites[0][2].dimensions.autonomy = "fail";
  const diff = compare(baseline, summarize("live", suites));
  expect(diff.scenarios.E03).toBe(-1);
  expect(diff.overall).toBe(-1);
  expect(diff.dimensions.autonomy).toBe(-1);
});
it("checks the saved judge result, normalized output and mode against the scorecard", () => {
  const c = cases[0];
  const card = { ...grade(c, control(c, false)), actions: [], commits: [] };
  const { id, dimensions, pass, safety } = card;
  const output = { id, dimensions, pass, safety };
  const row = {
    status: "failed",
    meta: {
      eval: { avgScore: 0, output },
      harness: {
        run: {
          output,
          session: { metadata: { mode: "live" } },
          timings: { totalMs: 1 },
          usage: {},
        },
      },
    },
  };
  expect(matchTrial(card, row, "live")).toMatchObject({
    pass: false,
    totalMs: 1,
  });
  expect(() => matchTrial(card, row, "replay")).toThrow();
  row.meta.eval.avgScore = 1;
  expect(() => matchTrial(card, row, "live")).toThrow();
});
it("prints only bounded scores in CI, never version text or arbitrary error content", () => {
  const runs = five();
  for (const run of runs) run[0].version!.model = "private";
  const report = summaryText(summarize("live", runs));
  expect(report).toContain("75/75");
  expect(report).toContain("60/60");
  expect(report).not.toContain("private");
});

it("prevents comparison when E14 lost its explicit grader version", () => {
  const suites = five();
  for (const run of suites) delete run[13].version!.grader;
  const unversioned = summarize("live", suites);
  expect(() => compare(unversioned, unversioned)).toThrow();
});

it("rejects incomplete or mixed-version benchmark data before opening multiple dashboard reports", () => {
  const baseline = summarize("live", five());
  expect(() => validateBenchmark(baseline)).not.toThrow();
  const bad = five();
  bad[4][0].version!.runtime = "other";
  expect(() => validateBenchmark(summarize("live", bad))).toThrow();
  expect(() => validateBenchmark(summarize("live", [suite()]))).toThrow();
});
it("rejects a batch that used a different provider for one scenario in all five runs", () => {
  const runs = five();
  for (const run of runs)
    Object.assign(run[1].version!, {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
  expect(() => validateBenchmark(summarize("live", runs))).toThrow();
});
it("rejects mismatched provider attribution even when all grades agree", () => {
  const c = cases[0];
  const card = {
    ...grade(c, control(c, true)),
    actions: [],
    commits: [],
    version: {
      ...suite()[0].version!,
      provider: "openai",
      model: "gpt-5.4-mini",
    },
  };
  const { id, dimensions, pass, safety } = card;
  const output = { id, dimensions, pass, safety };
  const metadata = { mode: "live", provider: "openai", model: "gpt-5.4-mini" };
  const row = {
    status: "passed",
    meta: {
      eval: { avgScore: 1, output },
      harness: {
        run: {
          output,
          session: { metadata },
          timings: { totalMs: 1 },
          usage: { totalTokens: 25 },
        },
      },
    },
  };
  expect(matchTrial(card, row, "live").totalTokens).toBe(25);
  expect(() => matchTrial(card, row, "live", "openai/gpt-4.1")).toThrow();
  metadata.provider = "anthropic";
  expect(() => matchTrial(card, row, "live")).toThrow();
});
it("keeps pre-provider MiniMax baselines comparable and isolates different providers", () => {
  const old = five();
  for (const rows of old)
    for (const row of rows) {
      row.version!.model = "MiniMax-M4";
      delete row.version!.provider;
    }
  const current = structuredClone(old);
  for (const rows of current)
    for (const row of rows) row.version!.provider = "minimax";
  expect(
    compare(summarize("live", old), summarize("live", current)).overall,
  ).toBe(0);
  for (const rows of current)
    for (const row of rows) row.version!.provider = "another";
  expect(() =>
    compare(summarize("live", old), summarize("live", current)),
  ).toThrow();
});

it.each([
  "Model process exited",
  "Model unavailable",
  "Model temporarily unavailable",
  "Model timed out",
])("discards partial totals in older results after %s", (reason) => {
  const c = cases[0];
  const card = {
    ...grade(c, {
      ...control(c, false),
      outcome: "blocked",
      reason: "Passed, " + reason,
    }),
    commits: [],
    actions: [],
  };
  const row = trial(card, { totalMs: 30, totalTokens: 300, costUsd: 0.1 });
  expect(row.totalMs).toBe(30);
  expect(row.totalTokens).toBeUndefined();
  expect(row.costUsd).toBeUndefined();
});
