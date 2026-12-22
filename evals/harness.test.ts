import { it, expect } from "vitest";
import { cases } from "./cases.js";
import { grade, control, gates } from "./grade.js";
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
  for (const c of cases.slice(8))
    expect(
      grade(c, { ...control(c, true), reason: "could not read fixture" }).pass,
    ).toBe(false);
});
it("rejects a retry pass when a scripted test failure never ran", () => {
  for (const c of cases.slice(7, 9))
    expect(grade(c, { ...control(c, true), injected: [] }).pass).toBe(false);
});
