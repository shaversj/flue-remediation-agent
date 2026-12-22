import { z } from "zod";
import { container, semgrepImage } from "./container.js";
import type { Tree } from "./container.js";
import { digest, selectPacks } from "./rules.js";
import type { RuleSnapshot } from "./rules.js";

const location = z.object({
  line: z.number().int().positive(),
  col: z.number().int().positive(),
  offset: z.number().int().nonnegative().optional(),
});
const schema = z.object({
  version: z.string(),
  engine_requested: z.literal("PRO"),
  errors: z.array(z.unknown()).length(0),
  skipped_rules: z.array(z.unknown()).length(0),
  paths: z.object({ scanned: z.array(z.string()) }),
  results: z.array(
    z.object({
      check_id: z.string(),
      path: z.string(),
      start: location,
      end: location,
    }),
  ),
});
export type Hit = {
  rule: string;
  path: string;
  line: number;
  end: number;
  signature: string;
  range?: [number, number];
};
export type Target = Pick<Hit, "rule" | "path" | "line">;
const reportPath = (path: string) => path.replace(/^\.\//, "");
export function parseReport(
  raw: unknown,
  tree: Tree,
  required: string[],
): Hit[] {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw Error("Incomplete Semgrep Pro report");
  const { paths, results } = parsed.data;
  const scanned = new Set(paths.scanned.map(reportPath));
  if (!scanned.size || required.some((p) => !scanned.has(p)))
    throw Error("Missing scanned files");
  return results.map((r) => {
    const path = reportPath(r.path);
    if (!scanned.has(path) || !Object.hasOwn(tree, path))
      throw Error("Untracked match");
    const lines = tree[path].split("\n");
    const { start, end } = r;
    const first = lines[start.line - 1],
      last = lines[end.line - 1];
    if (
      first === undefined ||
      last === undefined ||
      end.line < start.line ||
      (start.line === end.line && end.col <= start.col) ||
      start.col > Buffer.byteLength(first) + 1 ||
      end.col > Buffer.byteLength(last) + 1
    )
      throw Error("Invalid match");
    let span: string;
    let range: Hit["range"];
    if (start.offset !== undefined && end.offset !== undefined) {
      const bytes = Buffer.from(tree[path]);
      if (start.offset >= end.offset || end.offset > bytes.length)
        throw Error("Invalid offset");
      range = [start.offset, end.offset];
      span = bytes.toString("utf8", start.offset, end.offset);
    } else {
      const part = lines.slice(start.line - 1, end.line);
      part[part.length - 1] = last.slice(0, end.col - 1);
      part[0] = part[0].slice(start.col - 1);
      span = part.join("\n");
    }
    return {
      path,
      rule: r.check_id,
      line: r.start.line,
      end: r.end.line,
      signature: digest(JSON.stringify([path, r.check_id, span])),
      range,
    };
  });
}
export function match(hits: Hit[], target: Target) {
  const same = hits.filter(
    (h) =>
      h.rule === target.rule &&
      h.path === target.path &&
      h.line === target.line,
  );
  if (same.length !== 1)
    throw Error("Finding could not be reproduced uniquely");
  return same[0];
}
export function compare(before: Hit[], targets: Hit[], after: Hit[]) {
  const key = (h: Hit) =>
    JSON.stringify([h.path, h.rule, h.line, h.end, h.signature]);
  const excluded = new Set(targets.map(key));
  const counts = new Map<string, number>();
  for (const h of before) {
    const id = key(h);
    if (!excluded.has(id)) counts.set(id, 1 + (counts.get(id) ?? 0));
  }
  return after.filter((h) => {
    const id = key(h);
    const count = counts.get(id) ?? 0;
    if (!count) return true;
    counts.set(id, count - 1);
    return false;
  });
}

export async function scan(
  files: Tree,
  rules: RuleSnapshot,
  token: string,
  required: string[],
  image = semgrepImage,
) {
  if (!token || !rules.rules.length)
    throw Error("Pro credentials and pinned rules required");
  if (
    selectPacks(Object.keys(files)).packs.some(
      (pack) => !rules.packs.includes(pack),
    )
  )
    throw Error("Incomplete pack selection");
  // Only the isolated scanner gets the token. Neither argv nor Docker metadata contains it.
  const run = await container(
    image,
    files,
    [
      "sh",
      "-ec",
      `export SEMGREP_APP_TOKEN="$(cat /tmp/private/token)"
 exec semgrep scan --config /tmp/private/rules.json --pro --no-rewrite-rule-ids --no-git-ignore --disable-nosem --strict --metrics=off --disable-version-check --json --jobs=2 .`,
    ],
    180000,
    { "rules.json": JSON.stringify({ rules: rules.rules }), token },
  );
  let output;
  try {
    output = JSON.parse(run.stdout);
  } catch {
    throw Error("Pro returned no usable report");
  }
  if (
    run.status ||
    /fallback|falling back|timed out|skipped .*rules?|partial parsing/i.test(
      run.stderr,
    ) ||
    output.errors?.length
  ) {
    const types = (output.errors ?? [])
      .map((x: { type: unknown }) =>
        typeof x.type === "string" ? x.type : "scan error",
      )
      .slice(0, 4);
    throw Error(
      "Incomplete Pro scan (" + run.status + ", " + types.join(",") + ")",
    );
  }
  return parseReport(output, files, required);
}
