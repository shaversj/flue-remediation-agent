import { mkdirSync } from "node:fs";
import { defineConfig } from "vitest/config";
import type { Reporter } from "vitest/node";
const runID = process.env.EVAL_RUN_ID ?? String(Date.now());
if (!/^\d+$/.test(runID)) throw Error("Invalid eval run ID");
const scripted = process.env.EVAL_SCRIPTED === "1";
const mode = scripted
  ? "scripted"
  : process.env.REPLAY_BASELINES
    ? "replay"
    : "live";
const dir = ".state/reports/evals/" + mode;
mkdirSync(dir, { recursive: true, mode: 0o700 });

// Vitest's JSON reporter includes stacks even for a simple failed assertion.
const redact: Reporter = {
  onTestRunEnd(modules) {
    for (const file of modules) {
      const errors = [
        ...file.errors(),
        ...[...file.children.allSuites()].flatMap((s) => s.errors()),
        ...[...file.children.allTests()].flatMap(
          (t) => t.result().errors ?? [],
        ),
      ];
      for (const error of errors) {
        error.message = "Evaluation failed";
        error.stack = undefined;
      }
    }
  },
};
export default defineConfig({
  test: {
    include: scripted
      ? ["test/evals/scripted.eval.ts"]
      : ["src/evals/**/*.eval.ts"],
    setupFiles: scripted ? ["./test/offline.ts"] : [],
    env: { EVAL_RUN_ID: runID },
    testTimeout: 1500000,
    fileParallelism: false,
    retry: 0,
    reporters: [
      redact,
      "vitest-evals/reporter",
      [
        "json",
        {
          outputFile: dir + "/" + runID + ".json",
          filterMeta: (key: string) => key === "eval" || key === "harness",
        },
      ],
    ],
  },
});
