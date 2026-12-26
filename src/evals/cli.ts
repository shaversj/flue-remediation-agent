import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readEnv } from "../config.js";
import { createModel } from "../model.js";
import { ModelConfigurationError } from "../providers.js";
import {
  compare,
  validateBenchmark,
  matchTrial,
  summarize,
  summaryText,
  trial,
} from "./benchmark.js";
import type { Assertion, Summary } from "./benchmark.js";
import { cases } from "./cases.js";
import { failureSummary } from "./diagnostics.js";
import type { Card, Mode } from "./reporting.js";

process.umask(0o077);
const [command, ...options] = process.argv.slice(2);
const mode: Mode = options.includes("--scripted")
  ? "scripted"
  : process.env.REPLAY_BASELINES
    ? "replay"
    : "live";
// The eval reporter already prints every case. Vitest CLI reporter overrides
// would turn off the private JSON reporter required for score parity.
const args = options.filter(
  (a) => a !== "--scripted" && a !== "--reporter=verbose",
);
const reports = ".state/reports/evals/" + mode;
const batches = ".state/reports/benchmarks/" + mode;
const cards =
  mode === "live" ? ".state/scorecards" : ".state/scorecards/" + mode;
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const ids = (dir = batches) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /^\d+\.json$/.test(f))
        .sort()
        .reverse()
        .map((f) => f.slice(0, -5))
    : [];
function load(id: string): Summary & { runIds: string[] } {
  if (!/^\d+$/.test(id) || !existsSync(batches + "/" + id + ".json"))
    throw Error("Benchmark not found for " + mode);
  const data = read(batches + "/" + id + ".json");
  if (
    data.mode !== mode ||
    data.reportErrors?.length ||
    data.runIds?.length !== 5 ||
    new Set(data.runIds).size !== 5
  )
    throw Error("Invalid benchmark or incomplete reports");
  return data;
}
function compatible(current: Summary, older: string[]) {
  for (const id of older) {
    try {
      const base = load(id);
      compare(base, current);
      return { id, base };
    } catch {
      continue;
    }
  }
}
function print(summary: Summary, baseline?: Summary) {
  const text = summaryText(summary, baseline);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

function runSuite(id: string, specifier?: string) {
  const env = {
    ...process.env,
    FLUE_MODEL: specifier,
    EVAL_RUN_ID: id,
    EVAL_SCRIPTED: mode === "scripted" ? "1" : "0",
  };
  const vitest = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--config",
      "vitest.evals.config.ts",
      ...args,
    ],
    {
      env,
      stdio: process.env.GITHUB_ACTIONS ? "ignore" : "inherit",
    },
  );
  const errors: string[] = [];
  const rows: ReturnType<typeof trial>[] = [];
  let assertions: Assertion[] = [];
  try {
    const json = read(reports + "/" + id + ".json");
    assertions = json.testResults
      .flatMap(
        (file: { assertionResults: Assertion[] }) => file.assertionResults,
      )
      .filter((t: Assertion) => t.status !== "skipped");
  } catch {
    errors.push("missing Vitest report");
  }
  for (const { id: scenario } of cases) {
    const path = cards + "/" + id + "/" + scenario + ".json";
    if (!existsSync(path)) continue;
    try {
      const card: Card = read(path);
      if (card.id !== scenario) throw Error();
      const matches = assertions.filter(
        (a) => a.meta?.harness?.run?.output?.id === scenario,
      );
      try {
        if (matches.length !== 1) throw Error();
        rows.push(matchTrial(card, matches[0], mode, specifier));
      } catch {
        // Keep the original grade, including failures. Never compare a damaged report.
        errors.push(scenario + " report mismatch");
        rows.push(trial(card, {}));
      }
    } catch {
      errors.push(scenario + " unreadable scorecard");
    }
  }
  if (
    !rows.length ||
    assertions.length !== rows.length ||
    vitest.status !== (rows.every((t) => t.pass) ? 0 : 1)
  )
    errors.push("incomplete suite");
  return { rows, errors };
}

function run() {
  const repeat = command === "benchmark";
  if (repeat && args.length)
    throw Error(
      "Benchmarks run the complete suite. Only --scripted is optional.",
    );
  // Pin the same validated selection for every suite before spending credits.
  const specifier =
    mode === "scripted"
      ? undefined
      : createModel({ file: readEnv() }).selection.specifier;
  if (specifier) {
    console.log("Model · " + specifier);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        "Model · " + specifier + "\n\n",
      );
  }
  mkdirSync(batches, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(".state/reports/evals.sqlite");
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch {
    lock.close();
    throw Error("Another eval command is running");
  }
  try {
    const runIds: string[] = [];
    const reportErrors: string[] = [];
    const suites: ReturnType<typeof trial>[][] = [];
    const count = repeat ? 5 : 1;
    const batch = String(Date.now());
    const earlier = ids();
    for (let i = 1; i <= count; i++) {
      const id = String(Date.now());
      runIds.push(id);
      console.log(mode + " suite " + i + "/" + count + " · " + id);
      const { rows, errors } = runSuite(id, specifier);
      reportErrors.push(...errors.map((e) => "Run " + i + " · " + e));
      suites.push(rows);
      if (repeat) {
        // Persist missing slots after each suite, even if a later run is interrupted.
        const slots = Array.from({ length: count }, (_, n) => suites[n] ?? []);
        const data = { ...summarize(mode, slots), runIds, reportErrors };
        writeFileSync(
          batches + "/" + batch + ".json",
          JSON.stringify(data, null, 2),
          { mode: 0o600 },
        );
      }
    }
    const summary = summarize(mode, suites);
    if (
      !repeat &&
      args.some(
        (a) =>
          a === "-t" ||
          a === "--testNamePattern" ||
          a.startsWith("--testNamePattern="),
      )
    )
      summary.missing = [];
    let previous;
    if (repeat) {
      if (!reportErrors.length) previous = compatible(summary, earlier);
      console.log(
        "Benchmark " +
          batch +
          (previous
            ? " · baseline " + previous.id
            : " · no compatible baseline"),
      );
    }
    print(summary, previous?.base);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        failureSummary(suites.flat()),
      );
    if (reportErrors.length) {
      console.error(reportErrors.join("\n"));
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          "\n**Report validation failed.** These results cannot be compared.\n",
        );
    }
    if (
      reportErrors.length ||
      summary.missing.length ||
      summary.overall.pass !== summary.overall.total
    )
      process.exitCode = 1;
  } finally {
    lock.close();
  }
}

try {
  if (command === "compare") {
    if (args.length !== 0 && args.length !== 2)
      throw Error("Supply baseline and current benchmark IDs, or neither");
    const [latest, ...older] = ids();
    const current = load(args[1] ?? latest);
    const previous = args.length
      ? { id: args[0], base: load(args[0]) }
      : compatible(current, older);
    if (!previous) throw Error("No compatible baseline for " + mode);
    console.log(
      "Baseline " + previous.id + " · current " + (args[1] ?? latest),
    );
    print(current, previous.base);
  } else if (command === "report") {
    // The dashboard compares every input automatically. Only open multiple
    // reports together for a complete benchmark with stable versions.
    let selected = [args[0] ?? ids(reports)[0]];
    if (args[0] === "--benchmark") {
      const batch = load(args[1] ?? ids()[0]);
      validateBenchmark(batch);
      selected = batch.runIds;
    }
    const paths = selected.map((id) => {
      const path = reports + "/" + id + ".json";
      if (!/^\d+$/.test(id) || !existsSync(path))
        throw Error("Missing " + mode + " report");
      return path;
    });
    const ui = spawnSync(
      process.execPath,
      [
        "node_modules/vitest-evals/bin/vitest-evals.js",
        "serve",
        ...paths,
        "--host",
        "127.0.0.1",
      ],
      { stdio: "inherit" },
    );
    process.exitCode = ui.status ?? 1;
  } else run();
} catch (error) {
  console.error(
    error instanceof ModelConfigurationError ||
      (!process.env.GITHUB_ACTIONS && error instanceof Error)
      ? error.message
      : "Evaluation command failed",
  );
  process.exitCode = 1;
}
