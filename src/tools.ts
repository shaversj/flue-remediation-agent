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
  previous?: Record<string, string>;
  occupiedTests?: string[];
};
export const stopReasons = [
  "already_protected",
  "missing_context",
  "unsafe_change",
] as const;
export type StopReason = (typeof stopReasons)[number];
export class Abstention extends Error {
  constructor(
    readonly reason: StopReason,
    readonly index: number,
  ) {
    super("Insufficient evidence for repair");
  }
}

export class ModelDeliveryError extends Error {
  constructor(readonly kind: "transient" | "unavailable") {
    super(
      kind === "transient"
        ? "Model temporarily unavailable"
        : "Model unavailable",
    );
  }
}

// These labels can cross the child-process boundary and enter the journal.
// Never forward arbitrary exceptions, source fragments or provider messages.
const reportable = new Set([
  "Model unavailable",
  "Model temporarily unavailable",
  "Model timed out",
  "Model process exited",
  "Missing tool decision",
  "Unexpected tool response",
  "Missing approved model input",
  "Insufficient evidence for repair",
  "Unsafe evidence",
  "Unsafe patch",
  "Unsafe patch rationale",
  "Unsafe patch coverage",
  "Missing patch rationale",
  "Missing patch coverage",
  "Unknown source",
  "Use the validated path instead of rebuilding it from raw input",
  "Keep SQL parameter binding when revising the query",
  "Change needs one exact anchor",
  "Invalid source change",
  "Suppression forbidden",
  "Weakened tests",
  "Outside repair scope",
  "No source repair",
  "Empty diagnosis",
  "Incomplete diagnosis",
  "Unconfirmed diagnosis",
  "Unconfirmed abstention",
  "Missing candidate",
  "Git operation failed",
  "Invalid Git revision",
  "Invalid Git path",
  "Unsupported Git entry",
]);
export function safeFailure(error: unknown, fallback: string) {
  return error instanceof Error && reportable.has(error.message)
    ? error.message
    : fallback;
}

export const sensitive =
  /-----BEGIN .*PRIVATE KEY|(?:api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'`][^"'`]{4,}|(?:gh[pousr]_|github_pat_|\bsk-)[\w-]{10,}|Bearer\s+\S{8,}/i;
export function safeText(text: string, secrets: string[], label = "evidence") {
  if (
    !text.trim() ||
    text.length > 800 ||
    sensitive.test(text) ||
    secrets.some((s) => s && text.includes(s))
  )
    throw Error("Unsafe " + label);
  return text.trim();
}
export function validateProposal(p: Proposal, secrets: string[]) {
  for (const field of ["rationale", "coverage"] as const) {
    if (!p[field]?.trim()) throw Error("Missing patch " + field);
    safeText(p[field], secrets, "patch " + field);
  }
  const edits = JSON.stringify(p.edits);
  if (secrets.some((s) => s && edits.includes(s))) throw Error("Unsafe patch");
  return p;
}

export function confirmsHit(h: Hit | undefined, quote: string, files: Tree) {
  return Boolean(
    h &&
    quote.trim() &&
    files[h.path]
      ?.split("\n")
      .slice(h.line - 1, h.end)
      .join("\n")
      .includes(quote),
  );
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
        !sensitive.test(p) &&
        !sensitive.test(s) &&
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
      if (used.has(index) || !confirmsHit(h, quote, files))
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
