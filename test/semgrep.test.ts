import { expect, it } from "vitest";
import { resolveRules, selectPacks, common } from "../src/rules.js";
import { parseReport, compare, match } from "../src/semgrep.js";
it("pins all six packs and each in-scope language once", () => {
  expect(common).toEqual([
    "p/default",
    "p/owasp-top-ten",
    "p/comment",
    "p/cwe-top-25",
    "p/r2c-security-audit",
    "p/secure-defaults",
  ]);
  for (const [ext, pack] of Object.entries({
    java: "java",
    go: "golang",
    py: "python",
    js: "javascript",
    ts: "typescript",
  }))
    expect(selectPacks(["app." + ext]).packs).toEqual([...common, "p/" + pack]);
  expect(selectPacks(["a.py", "b.py", "ui/app.js"]).packs).toEqual([
    ...common,
    "p/javascript",
    "p/python",
  ]);
  expect(selectPacks(["lib.zig"]).unknown).toEqual(["lib.zig"]);
});
it("blocks missing or conflicting packs and merges identical rules", () => {
  const r = { id: "rule", pattern: "x" };
  expect(() => resolveRules(["a", "b"], { a: [r] })).toThrow();
  expect(() =>
    resolveRules(["a", "b"], { a: [r], b: [{ ...r, pattern: "y" }] }),
  ).toThrow();
  expect(resolveRules(["a", "b"], { a: [r], b: [r] }).rules).toEqual([r]);
});
const files = { "app.js": "bad(1)\nbad(2)\n" };
const result = {
  check_id: "x",
  path: "app.js",
  start: { line: 1, col: 1 },
  end: { line: 1, col: 7 },
};
const raw = {
  version: "1.145.0",
  errors: [],
  skipped_rules: [],
  results: [result],
  engine_requested: "PRO",
  paths: { scanned: ["app.js"] },
};
it("rejects incomplete Pro coverage", () => {
  for (const patch of [
    { engine_requested: "OSS" },
    { errors: [{}] },
    { paths: { scanned: [] } },
    { skipped_rules: [{}] },
  ])
    expect(() =>
      parseReport({ ...raw, ...patch }, files, ["app.js"]),
    ).toThrow();
});
it("requires a uniquely reproduced issue, allowing only unrelated baseline matches to remain", () => {
  const hits = parseReport(
    {
      ...raw,
      results: [
        result,
        { ...result, start: { line: 2, col: 1 }, end: { line: 2, col: 7 } },
      ],
    },
    files,
    ["app.js"],
  );
  expect(match(hits, { rule: "x", path: "app.js", line: 1 })).toEqual(hits[0]);
  expect(() => match(hits, { rule: "x", path: "app.js", line: 3 })).toThrow();
  expect(compare(hits, [hits[0]], [hits[1]])).toEqual([]);
  expect(compare(hits, [hits[0]], hits)).not.toEqual([]);
  expect(
    compare(hits, [hits[0]], [{ ...hits[0], path: "else.js" }]),
  ).not.toEqual([]);
});
it("detects a moved match and cannot credit fixing the wrong identical occurrence", () => {
  const [first] = parseReport(raw, files, ["app.js"]);
  const second = { ...first, line: 2, end: 2 };
  expect(compare([first, second], [first], [first])).toHaveLength(1);
  expect(compare([first], [], [second])).toHaveLength(1);
});
it("rejects invalid source spans", () => {
  expect(() =>
    parseReport(
      { ...raw, results: [{ ...result, end: { line: 1, col: 200 } }] },
      files,
      ["app.js"],
    ),
  ).toThrow();
});

it("keeps byte coordinates for precisely identifying the unsafe operation in a single line", () => {
  const snippet = "é; bad(1); ok()";
  const report = {
    ...raw,
    results: [
      {
        ...result,
        start: { line: 1, col: 5, offset: 4 },
        end: { line: 1, col: 11, offset: 10 },
      },
    ],
  };
  const [hit] = parseReport(report, { "app.js": snippet }, ["app.js"]);
  expect(hit.range).toEqual([4, 10]);
  expect(JSON.stringify(hit)).not.toContain("bad(1)");
});
