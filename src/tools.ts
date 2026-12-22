import type { Tree } from "./container.js";
import type { Hit } from "./semgrep.js";
import { checkPatch, sourcePath } from "./verify.js";

export type Diagnosis = { cause: string; callers: string; pattern: string };
export type Group = Diagnosis & { members: { index: number; quote: string }[] };
export type Edit = { path: string; before: string; after: string };
export type Proposal = { edits: Edit[]; rationale: string; coverage: string };
export type Request = {
  files: Tree;
  targets: Hit[];
  testRoots: string[];
  diagnosis?: Diagnosis;
  failure?: string;
  occupiedTests?: string[];
};
const sensitive =
  /-----BEGIN .*PRIVATE KEY|(?:api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'`][^"'`]{4,}|(?:gh[pousr]_|github_pat_|sk-)[\w-]{10,}|Bearer\s+\S{8,}/i;
export function safeText(text: string, secrets: string[]) {
  if (
    !text.trim() ||
    text.length > 800 ||
    sensitive.test(text) ||
    secrets.some((s) => s && text.includes(s))
  )
    throw Error("Unsafe evidence");
  return text.trim();
}
export function sourceView(
  tree: Tree,
  roots: string[],
  secrets: string[],
  testRoots: string[] = [],
): Tree {
  return Object.fromEntries(
    Object.entries(tree).filter(
      ([p, s]) =>
        sourcePath(p, testRoots) &&
        roots.some((r) => p.startsWith(r)) &&
        s.length <= 250000 &&
        !sensitive.test(p + s) &&
        !secrets.some((key) => key && s.includes(key)),
    ),
  );
}
export function validateGroups(
  groups: Group[],
  hits: Hit[],
  files: Tree,
  secrets: string[],
) {
  const used = new Set<number>();
  for (const g of groups) {
    for (const text of [g.cause, g.pattern, g.callers]) safeText(text, secrets);
    if (!g.members.length) throw Error("Empty diagnosis");
    for (const { index, quote } of g.members) {
      const h = hits[index];
      if (
        !h ||
        used.has(index) ||
        !quote.trim() ||
        !files[h.path]
          ?.split("\n")
          .slice(h.line - 1, h.end)
          .join("\n")
          .includes(quote)
      )
        throw Error("Unconfirmed diagnosis");
      used.add(index);
    }
  }
  if (used.size !== hits.length) throw Error("Incomplete diagnosis");
  return groups;
}
export function edit(
  base: Tree,
  edits: Edit[],
  allowed: string[],
  testRoots: string[],
  occupiedTests: string[] = [],
) {
  const tree = { ...base };
  for (const e of edits) {
    if (!Object.hasOwn(tree, e.path)) {
      if (
        occupiedTests.includes(e.path) ||
        e.before !== "" ||
        !testRoots.some((root) => e.path.startsWith(root))
      )
        throw Error("Unknown source");
      tree[e.path] = e.after;
    } else {
      const s = tree[e.path];
      if (
        !allowed.includes(e.path) ||
        !e.before ||
        s.split(e.before).length !== 2
      )
        throw Error("Change needs one exact anchor");
      tree[e.path] = s.replace(e.before, () => e.after);
    }
  }
  checkPatch(base, tree, allowed, testRoots);
  return tree;
}
