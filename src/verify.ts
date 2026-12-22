import { container, safePath } from "./container.js";
import type { Tree } from "./container.js";
import { selectPacks } from "./rules.js";
import type { RuleSnapshot } from "./rules.js";
import { compare } from "./semgrep.js";
import type { Hit } from "./semgrep.js";

export function sourcePath(path: string, testRoots: string[] = []) {
  return (
    safePath(path) &&
    !testRoots.some((r) => path.startsWith(r)) &&
    !/(?:_test\.(go|py)|Test\.java|(?:^|\/)test_[^/]+\.py|_spec\.rb|Test\.php)$/.test(
      path,
    ) &&
    !/(^|\/)(\.|node_modules\/|vendor\/|dist\/|build\/|__tests__\/|tests?\/|secrets?\/)|\.(test|spec|config)\.|(^|\/)(?:credentials|secrets?|tokens?)[.]/i.test(
      path,
    ) &&
    /\.(?:go|py|java|[cm]?[tj]sx?|rb|php)$/.test(path)
  );
}
export function checkPatch(
  base: Tree,
  tree: Tree,
  allowed: string[],
  testRoots: string[],
) {
  const changes = Array.from(
    new Set([...Object.keys(base), ...Object.keys(tree)]),
  ).filter((path) => base[path] !== tree[path]);
  let fixed = false;
  for (const path of changes) {
    const body = tree[path];
    if (
      !safePath(path) ||
      !body?.trim() ||
      body.includes("\0") ||
      body.length > 1_000_000
    )
      throw Error("Invalid source change");
    if (/nosem(?:grep)?\b|semgrep-ignore/i.test(body))
      throw Error("Suppression forbidden");
    if (
      /\.(?:skip|only|todo)\b|@(?:Disabled|Ignore)|pytestmark|\b(?:xit|xdescribe|skipTest|t\.Skip)\b/.test(
        body,
      )
    )
      throw Error("Weakened tests");
    if (
      sourcePath(path, testRoots) &&
      allowed.includes(path) &&
      Object.hasOwn(base, path)
    )
      fixed = true;
    else if (
      Object.hasOwn(base, path) ||
      !testRoots.some((root) => path.startsWith(root)) ||
      !/(?:\.test\.[jt]s|_test\.(go|py)|Test\.java|\/test_\w+\.py)$/.test(
        path,
      ) ||
      path.split("/").some((p) => p.startsWith("."))
    )
      throw Error("Outside repair scope");
  }
  if (!fixed) throw Error("No source repair");
  return changes;
}
export type Checks = {
  image: string;
  build: string[];
  test: string[];
  expectedTests: string[];
  timeout: number;
};
export type CheckResult = { ok: boolean; reason: string };
export async function runChecks(
  tree: Tree,
  checks: Checks,
): Promise<CheckResult> {
  const run = async (cmd: string[]) =>
    container(checks.image, tree, cmd, checks.timeout);
  const build = await run(checks.build);
  if (build.status) return { ok: false, reason: "Build failed" };
  const tests = await run(checks.test);
  if (tests.status) return { ok: false, reason: "Regression tests failed" };
  const lines = new Set(tests.stdout.split(/\r?\n/).map((s) => s.trim()));
  if (
    !checks.expectedTests.length ||
    !checks.expectedTests.every((line) => lines.has(line))
  )
    throw Error("Missing required test evidence");
  return { ok: true, reason: "Build and tests passed" };
}
export type Verification = CheckResult & {
  unresolved?: string[];
  newMatch?: boolean;
};
export async function verify(
  tree: Tree,
  rules: RuleSnapshot,
  before: Hit[],
  targets: Hit[],
  scan: (files: Tree) => Promise<Hit[]>,
  test: (files: Tree) => Promise<CheckResult>,
): Promise<Verification> {
  const requiredPacks = selectPacks(Object.keys(tree)).packs;
  if (requiredPacks.some((p) => !rules.packs.includes(p)))
    throw Error("Uncovered language");
  const after = await scan(tree);
  const unexpected = compare(before, targets, after);
  if (unexpected.length) {
    const unresolved = [
      ...new Set(
        unexpected
          .filter((h) =>
            targets.some((t) => t.path === h.path && t.rule === h.rule),
          )
          .map((h) => h.path),
      ),
    ];
    const newMatch = unexpected.some(
      (h) => !before.some((t) => t.signature === h.signature),
    );
    return {
      ok: false,
      reason: "Semgrep reported remaining, new or moved findings",
      unresolved,
      newMatch,
    };
  }
  return test(tree);
}
