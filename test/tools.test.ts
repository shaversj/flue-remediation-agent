import { expect, it } from "vitest";
import { sourceView, edit, validateGroups, safeText } from "../src/tools.js";
const base = {
  "src/a.js": "let q = db.read(y)",
  "src/b.js": "export const x=1",
  ".github/workflows/f.yml": "secret",
  ".env": "KEY=sensitive",
  "../out.js": "secret",
  "src/c.js": 'let token="synthetic_private_token"',
};
it("never exposes off-component paths or credentials to tools", () => {
  expect(sourceView(base, ["src/"], ["private_token"])).toEqual({
    "src/a.js": base["src/a.js"],
    "src/b.js": base["src/b.js"],
  });
  expect(() =>
    safeText("copy synthetic_private_token", ["private_token"]),
  ).toThrow();
});
it("restricts edits to a unique anchored change or new test", () => {
  const change = { path: "src/a.js", before: "db.read(y)", after: "db.get(y)" };
  expect(edit(base, [change], ["src/a.js"], [])["src/a.js"]).toBe(
    "let q = db.get(y)",
  );
  for (const c of [
    { ...change, path: "src/b.js" },
    { ...change, path: "../out.js" },
    { ...change, before: "absent" },
    { ...change, after: "// nosemgrep" },
  ])
    expect(() => edit(base, [c], ["src/a.js"], [])).toThrow();
});
it("requires each diagnosis to match the actual issue and source, once", () => {
  const hits = [
    { path: "src/a.js", line: 1, end: 1, rule: "id", signature: "test" },
  ];
  const group = {
    members: [{ index: 0, quote: "db.read(y)" }],
    cause: "Unvalidated SQL input",
    callers: "Callers pass a string",
    pattern: "Bind SQL input",
  };
  expect(validateGroups([group], hits, base, [])).toHaveLength(1);
  for (const wrong of [
    [],
    [group, group],
    [{ ...group, members: [{ index: 0, quote: "foo" }] }],
  ])
    expect(() => validateGroups(wrong, hits, base, [])).toThrow();
});
it("rejects narrowed tests even when a real repair is included", () => {
  expect(() =>
    edit(
      base,
      [
        { path: "src/a.js", before: "db.read", after: "db.get" },
        { path: "test/x.test.js", before: "", after: "test.only('one')" },
      ],
      ["src/a.js"],
      ["test/"],
    ),
  ).toThrow("Weakened tests");
});
it("protects quoted credentials and private test roots from read tools", () => {
  const tree = {
    "src/settings.js": 'export const config={"password":"sample_secret_only"}',
    "src/qa/internal.js": "fixture contents",
    "src/public.js": "export const n=1",
  };
  expect(Object.keys(sourceView(tree, ["src/"], [], ["src/qa/"]))).toEqual([
    "src/public.js",
  ]);
});
it("rejects collisions with protected test paths absent from the model view", () => {
  expect(() =>
    edit(
      base,
      [
        { path: "src/a.js", before: "db.read", after: "db.get" },
        { path: "qa/old.test.js", before: "", after: "test('new')" },
      ],
      ["src/a.js"],
      ["qa/"],
      ["qa/old.test.js"],
    ),
  ).toThrow();
});
