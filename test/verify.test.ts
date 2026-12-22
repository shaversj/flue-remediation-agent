import { expect, it } from "vitest";
import { selectPacks } from "../src/rules.js";
import { checkPatch, verify } from "../src/verify.js";
it("blocks out-of-scope edits, reduced checks and suppressions", () => {
  const base = { "a.js": "a\n", "b.js": "b\n" };
  const patches: Record<string, string>[] = [
    { "a.js": "// nosemgrep\nx" },
    { "b.js": "x" },
    { "a.js": "" },
    { "test/x.test.js": "test.only('one')" },
    { "../key.js": "x" },
    { ".github/workflows/bad.yml": "x" },
  ];
  for (const patch of patches)
    expect(() =>
      checkPatch(base, { ...base, ...patch }, ["a.js"], ["test/"]),
    ).toThrow();
  expect(checkPatch(base, { ...base, "a.js": "fix\n" }, ["a.js"], [])).toEqual([
    "a.js",
  ]);
});
it("rejects editing existing tests even when incorrectly listed as sources", () => {
  for (const path of [
    "a_test.go",
    "FooTest.java",
    "test_unit.py",
    "qa/helper.js",
  ]) {
    expect(() =>
      checkPatch({ [path]: "test" }, { [path]: "disabled" }, [path], ["qa/"]),
    ).toThrow("Outside repair scope");
  }
});
it("blocks uncovered languages introduced in new test files before scanning", async () => {
  const rules = { ...selectPacks(["app.js"]), digest: "test", rules: [] };
  await expect(
    verify(
      { "app.js": "fix", "tests/test_case.py": "pass" },
      rules,
      [],
      [],
      async () => [],
      async () => ({ ok: true, reason: "pass" }),
    ),
  ).rejects.toThrow("Uncovered language");
});
