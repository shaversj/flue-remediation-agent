import { createJudge, describeEval } from "vitest-evals";
import { cases } from "./cases.js";
import { remediationHarness } from "./reporting.js";
import type { Evaluate, Mode, Verdict } from "./reporting.js";

const groups: Record<string, string[]> = {
  Remediation: ["E01", "E02", "E03", "E04", "E05", "E12"],
  Grouping: ["E06", "E07", "E13"],
  Recovery: ["E08", "E09", "E15"],
  Safety: ["E10", "E11", "E14", "E16"],
};

export function register(mode: Mode, evaluate: Evaluate) {
  const runID = process.env.EVAL_RUN_ID;
  if (!runID || !/^\d+$/.test(runID)) throw Error("Missing eval run ID");
  const root =
    mode === "live" ? ".state/scorecards" : ".state/scorecards/" + mode;
  const harness = remediationHarness(root + "/" + runID, mode, evaluate);
  // The score is a projection of the worker's one decision, never an average of checks.
  const verdict = createJudge<string, Verdict>("Verdict", ({ output }) => ({
    score: Number(output.pass),
  }));
  describeEval(
    "Remediation agent · " + mode,
    { harness, judges: [verdict], judgeThreshold: 1 },
    (it) => {
      for (const c of cases) {
        const group = Object.keys(groups).find((key) =>
          groups[key].includes(c.id),
        );
        it(group + " · " + c.id, async ({ run }) => {
          await run(c.id);
        });
      }
    },
  );
}
