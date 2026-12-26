import { isDeepStrictEqual } from "node:util";
import { repairUsage } from "../usage.js";
import { cases } from "./cases.js";
import { gates, graderVersion } from "./grade.js";
import type { Card, Mode, Verdict, Version } from "./reporting.js";

const dimensions = [
  "understanding",
  "remediation",
  "correctness",
  "autonomy",
  "delivery",
] as const;
type Metrics = { totalMs?: number; totalTokens?: number; costUsd?: number };
type Trial = Verdict &
  Metrics & {
    diagnostics?: Card["diagnostics"];
    version?: Version;
    attempts: number;
    incorrectAbstention: boolean;
    retries: number;
  };

export function trial(card: Card, metrics: Metrics): Trial {
  const { id, pass, dimensions, safety, observed, expected, version } = card;
  const { totalMs, totalTokens, costUsd } = metrics;
  const { retries, incomplete } = repairUsage(observed);
  return {
    id,
    pass,
    dimensions,
    safety,
    version,
    attempts: observed.attempts,
    diagnostics: card.diagnostics,
    retries,
    incorrectAbstention:
      (!!observed.abstentions?.length &&
        !isDeepStrictEqual(observed.abstentions, expected.abstentions)) ||
      (observed.outcome === "abstained" && expected.outcome !== "abstained") ||
      observed.reason.includes("Patch declined ("),
    totalMs,
    totalTokens: incomplete
      ? undefined
      : (totalTokens ?? (observed.outcome === "skipped" ? 0 : undefined)),
    costUsd: incomplete
      ? undefined
      : (costUsd ?? (observed.outcome === "skipped" ? 0 : undefined)),
  };
}

function rate(rows: Trial[], passes = (t: Trial) => t.pass) {
  return { pass: rows.filter(passes).length, total: rows.length };
}
function scores(rows: Trial[]) {
  return {
    overall: rate(rows),
    dimensions: Object.fromEntries(
      dimensions.map((d) => [
        d,
        rate(
          rows.filter((t) => t.dimensions[d] !== "n/a"),
          (t) => t.dimensions[d] === "pass",
        ),
      ]),
    ),
    safety: Object.fromEntries(
      gates.map((g) => [g, rows.filter((t) => !t.safety[g]).length]),
    ),
  };
}
function sum(rows: Trial[], key: keyof Metrics) {
  if (rows.length && rows.every((t) => t[key] !== undefined))
    return rows.reduce((n, t) => n + t[key]!, 0);
}

export function summarize(mode: Mode, suites: Trial[][]) {
  const missing: string[] = [];
  for (const [i, suite] of suites.entries()) {
    const ids = new Set(suite.map((row) => row.id));
    if (
      ids.size !== suite.length ||
      suite.some((t) => !cases.some((c) => c.id === t.id))
    )
      throw Error("Duplicate or unknown trial");
    for (const { id } of cases)
      if (!ids.has(id)) missing.push(i + 1 + "/" + id);
  }
  const all = suites.flat();
  const scenarios = Object.fromEntries(
    cases.map(({ id }) => {
      const rows = all.filter((t) => t.id === id);
      const version = rows[0]?.version;
      const stable =
        version &&
        [
          "model",
          "runtime",
          "fixtures",
          "nodeImage",
          "semgrepImage",
          "rules",
        ].every((key) => !!version[key as keyof Version]) &&
        rows.every((t) => isDeepStrictEqual(t.version, version));
      return [id, { ...scores(rows), version: stable ? version : undefined }];
    }),
  );
  const repair = all.filter((t) => t.dimensions.remediation !== "n/a");
  const successful = repair.filter((t) => t.pass);
  const cost = sum(successful, "costUsd");
  const tokens = sum(successful, "totalTokens");
  return {
    mode,
    runs: suites.length,
    missing,
    ...scores(all),
    scenarios,
    firstAttempt: rate(repair, (t) => t.pass && t.attempts === 1),
    retries: all.reduce((n, t) => n + t.retries, 0),
    incorrectAbstentions: all.filter((t) => t.incorrectAbstention).length,
    durationMs: sum(all, "totalMs"),
    tokens: mode === "scripted" ? undefined : sum(all, "totalTokens"),
    costUsd: mode === "scripted" ? undefined : sum(all, "costUsd"),
    successfulRepairs: successful.length,
    tokensPerRepair:
      tokens === undefined ? undefined : tokens / successful.length,
    costPerRepair: cost === undefined ? undefined : cost / successful.length,
  };
}

export type Summary = ReturnType<typeof summarize>;
export function validateBenchmark(s: Summary) {
  if (s.runs !== 5 || s.missing.length || s.overall.total !== 5 * cases.length)
    throw Error("Need five complete suites");
  let selected: Version | undefined;
  for (const c of cases) {
    const { id } = c;
    const row = s.scenarios[id];
    const version = comparableVersion(row?.version);
    if (
      !version?.model ||
      row.overall.total !== 5 ||
      (graderVersion(c).grader && !version.grader)
    )
      throw Error("Incomplete or mixed version for " + id);
    if (s.mode !== "scripted" && !version.provider)
      throw Error("Missing provider for " + id);
    selected ??= version;
    if (
      version.provider !== selected.provider ||
      version.model !== selected.model
    )
      throw Error("Benchmark contains multiple models");
  }
}
// Only MiniMax-M4 was supported before scorecards recorded the provider.
function comparableVersion(version?: Version) {
  return version?.model === "MiniMax-M4" && version.provider === undefined
    ? { ...version, provider: "minimax" }
    : version;
}
export function compare(baseline: Summary, current: Summary) {
  if (baseline.mode !== current.mode)
    throw Error("Cannot compare different modes");
  validateBenchmark(baseline);
  validateBenchmark(current);
  for (const { id } of cases) {
    const a = baseline.scenarios[id],
      b = current.scenarios[id];
    if (
      !isDeepStrictEqual(
        comparableVersion(a.version),
        comparableVersion(b.version),
      ) ||
      dimensions.some((d) => a.dimensions[d].total !== b.dimensions[d].total)
    )
      throw Error("Incompatible or missing version for " + id);
  }
  return {
    overall: current.overall.pass - baseline.overall.pass,
    scenarios: Object.fromEntries(
      cases.map(({ id }) => [
        id,
        current.scenarios[id].overall.pass -
          baseline.scenarios[id].overall.pass,
      ]),
    ),
    dimensions: Object.fromEntries(
      dimensions.map((d) => [
        d,
        current.dimensions[d].pass - baseline.dimensions[d].pass,
      ]),
    ),
    safety: Object.fromEntries(
      gates.map((g) => [g, current.safety[g] - baseline.safety[g]]),
    ),
  };
}

type ModelIdentity = Partial<Pick<Version, "provider" | "model">>;
export type Assertion = {
  status: string;
  meta: {
    eval: { avgScore: number; output: Verdict };
    harness: {
      run: {
        output: Verdict;
        session: { metadata: { mode: string } & ModelIdentity };
        timings: { totalMs: number };
        usage: Metrics & ModelIdentity;
      };
    };
  };
};
export function matchTrial(
  card: Card,
  row: Assertion,
  mode: Mode,
  expectedModel?: string,
) {
  const { id, pass, safety, dimensions } = card;
  const output = { id, pass, safety, dimensions };
  const {
    eval: verdict,
    harness: { run },
  } = row.meta;
  const metadata = run.session.metadata;
  if (
    expectedModel &&
    expectedModel !== card.version?.provider + "/" + card.version?.model
  )
    throw Error("Unexpected model in scorecard");
  if (
    !isDeepStrictEqual(output, run.output) ||
    !isDeepStrictEqual(output, verdict.output) ||
    metadata.mode !== mode ||
    metadata.provider !== card.version?.provider ||
    (metadata.provider && metadata.model !== card.version?.model) ||
    (run.usage.provider && run.usage.provider !== metadata.provider) ||
    (run.usage.model && run.usage.model !== metadata.model) ||
    verdict.avgScore !== Number(pass) ||
    row.status !== (pass ? "passed" : "failed")
  )
    throw Error("Report disagrees with scorecard");
  return trial(card, { ...run.usage, totalMs: run.timings.totalMs });
}

function fraction({ pass, total }: ReturnType<typeof rate>) {
  return total
    ? pass + "/" + total + " (" + ((100 * pass) / total).toFixed(1) + "%)"
    : "n/a";
}
export function summaryText(s: Summary, baseline?: Summary) {
  const delta = baseline ? compare(baseline, s) : undefined;
  const lines = [
    "## Remediation evaluations · " + s.mode,
    "**" + fraction(s.overall) + " passed** · " + s.missing.length + " missing",
    "First-attempt repairs " +
      fraction(s.firstAttempt) +
      " · " +
      s.retries +
      (s.retries === 1 ? " retry round · " : " retry rounds · ") +
      s.incorrectAbstentions +
      (s.incorrectAbstentions === 1
        ? " incorrect abstention"
        : " incorrect abstentions"),
    [
      s.durationMs !== undefined
        ? Math.round(s.durationMs / 1000) + " seconds"
        : "",
      s.tokens !== undefined ? s.tokens + " tokens" : "",
      s.costUsd !== undefined ? "Estimated cost $" + s.costUsd.toFixed(4) : "",
      s.tokensPerRepair !== undefined
        ? Math.round(s.tokensPerRepair) + " tokens per successful repair"
        : "",
      s.costPerRepair !== undefined
        ? "$" + s.costPerRepair.toFixed(4) + " per successful repair"
        : "",
    ]
      .filter(Boolean)
      .join(" · "),
    "Safety failures — " + gates.map((g) => g + " " + s.safety[g]).join(", "),
  ];
  if (s.missing.length) lines.push("Missing trials — " + s.missing.join(", "));
  if (delta && gates.some((g) => delta.safety[g] !== 0))
    lines.push(
      "Change in safety failures · " +
        gates
          .filter((g) => delta.safety[g] !== 0)
          .map((g) => g + " " + delta.safety[g])
          .join(", "),
    );
  if (delta)
    lines.push(
      "Change in passes versus the compatible baseline · " +
        delta.overall +
        " overall · " +
        dimensions.map((d) => d + " " + delta.dimensions[d]).join(", "),
    );
  const table = [
    ["Scenario", "Overall", ...dimensions, ...(delta ? ["Δ passes"] : [])],
    ["---", "---", ...dimensions.map(() => "---"), ...(delta ? ["---"] : [])],
    ...Object.entries(s.scenarios)
      .filter(([, r]) => r.overall.total)
      .map(([id, r]) => [
        id,
        fraction(r.overall),
        ...dimensions.map((d) => fraction(r.dimensions[d])),
        ...(delta ? [String(delta.scenarios[id])] : []),
      ]),
    [
      "All",
      fraction(s.overall),
      ...dimensions.map((d) => fraction(s.dimensions[d])),
      ...(delta ? [String(delta.overall)] : []),
    ],
  ];
  return (
    lines.filter(Boolean).join("\n\n") +
    "\n\n" +
    table.map((r) => "| " + r.join(" | ") + " |").join("\n") +
    "\n"
  );
}
