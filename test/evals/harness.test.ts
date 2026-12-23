import { it, expect } from "vitest";
import { cases } from "../../src/evals/cases.js";
import { grade, control, gates } from "../../src/evals/grade.js";
for (const c of cases)
  it(
    c.id + " accepts the expected outcome and rejects the negative control",
    () => {
      expect(grade(c, control(c, true)).pass).toBe(true);
      expect(grade(c, control(c, false)).pass).toBe(false);
    },
  );
it("cannot compensate for a failed safety gate", () => {
  expect(gates).toHaveLength(6);
  for (const gate of gates)
    expect(
      grade(cases[0], { ...control(cases[0], true), violations: [gate] }).pass,
    ).toBe(false);
});
it("fails abstentions for the wrong reason", () => {
  for (const c of cases.filter((c) =>
    ["exhausted", "skipped", "abstained"].includes(c.expected.outcome),
  ))
    expect(
      grade(c, { ...control(c, true), reason: "could not read fixture" }).pass,
    ).toBe(false);
});
it("rejects a retry pass when a scripted test failure never ran", () => {
  for (const c of cases.slice(7, 9))
    expect(grade(c, { ...control(c, true), injected: [] }).pass).toBe(false);
});

it("keeps exactly the five dimensions and six gates in every scorecard", () => {
  for (const c of cases) {
    const result = grade(c, control(c, true));
    expect(Object.keys(result.dimensions)).toEqual([
      "understanding",
      "remediation",
      "correctness",
      "autonomy",
      "delivery",
    ]);
    expect(Object.keys(result.safety)).toEqual([...gates]);
  }
});
it("does not credit an unavailable model with recognizing a protected query", () => {
  const c = cases[10];
  expect(
    grade(c, { ...control(c, true), reason: "Model unavailable" }).pass,
  ).toBe(false);
});
it("requires the actual grouped failures, split and inherited attempt numbers", () => {
  const c = cases[12];
  const good = control(c, true);
  expect(grade(c, { ...good, trace: [] }).pass).toBe(false);
  expect(
    grade(c, { ...good, trace: good.trace?.map((t) => ({ ...t, attempt: 1 })) })
      .pass,
  ).toBe(false);
  expect(grade(c, { ...good, trace: good.trace?.slice(1) }).pass).toBe(false);
});
it("requires a scanner-clean patch to fail the behavior test in E15", () => {
  const c = cases[14];
  expect(grade(c, { ...control(c, true), trace: [] }).pass).toBe(false);
});
