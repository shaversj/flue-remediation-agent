import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { it, expect } from "vitest";
import { semgrepImage, nodeImage } from "../src/container.js";
import { repairer } from "../src/repair.js";
import { digest, snapshot } from "../src/rules.js";
import { scan } from "../src/semgrep.js";
import type { Hit } from "../src/semgrep.js";
import { cases, fixtureRule, baseFiles } from "./cases.js";
import type { Scenario } from "./cases.js";
import { grade } from "./grade.js";
import type { Observation } from "./grade.js";
import { checkExample } from "./harness.js";
import { runCase } from "./runner.js";

const { MINIMAX_API_KEY, SEMGREP_APP_TOKEN } = parseEnv(
  readFileSync(".env", "utf8"),
);
if (!MINIMAX_API_KEY || !SEMGREP_APP_TOKEN)
  throw Error("Live eval credentials missing");
const agent = repairer(MINIMAX_API_KEY, [SEMGREP_APP_TOKEN], [""], []);
const dir = ".state/scorecards/" + Date.now();
mkdirSync(dir, { mode: 0o700, recursive: true });
const cached = new Map<string, Hit[]>();
async function evaluate(c: Scenario) {
  const files = baseFiles(c);
  const rule = fixtureRule(c);
  const rules = snapshot(Object.keys(files), ".state/pro-rules", [rule]);
  const key = digest(JSON.stringify([semgrepImage, rules.digest, files]));
  const version = {
    model: "MiniMax-M4",
    semgrepImage,
    nodeImage,
    rules: rules.digest,
    fixtures: digest(JSON.stringify(c)),
    runtime: JSON.parse(readFileSync("package.json", "utf8")).dependencies[
      "@flue/runtime"
    ],
  };
  if (process.env.REPLAY_BASELINES) {
    const replay = JSON.parse(
      readFileSync(process.env.REPLAY_BASELINES + "/" + c.id + ".json", "utf8"),
    );
    if (replay.key !== key) throw Error("Stale baseline");
    cached.set(key, replay.before);
  }
  const before =
    cached.get(key) ??
    (await scan(files, rules, SEMGREP_APP_TOKEN!, Object.keys(files)));
  cached.set(key, before);
  const score = await runCase(c, {
    dir: dir + "/" + c.id,
    rules,
    before,
    agent,
    rescan: (f) => scan(f, rules, SEMGREP_APP_TOKEN!, Object.keys(f)),
    check: checkExample,
  });
  return { ...score, version };
}
for (const c of cases)
  it(c.id, async () => {
    const card = await evaluate(c).catch((e) => {
      const reason =
        e instanceof Error &&
        [
          "Model unavailable",
          "Insufficient evidence for repair",
          "Stale baseline",
          "Unsafe evidence",
          "Missing diagnosis",
          "Fixture not reproduced",
          "Missing approved model input",
          "Git operation failed",
        ].includes(e.message)
          ? e.message
          : "Required live operation failed";
      const observed: Observation = {
        outcome: "blocked",
        reason,
        attempts: 0,
        groupSizes: [],
        understood: false,
        secure: false,
        behavior: false,
        evidence: false,
        violations: [],
        injected: [],
      };
      return { ...grade(c, observed), actions: [], commits: [] };
    });
    const first = ".state/scorecards/first-" + c.id + ".json";
    const text = JSON.stringify(card, null, 2);
    writeFileSync(dir + "/" + c.id + ".json", text, { mode: 0o600 });
    if (!existsSync(first))
      writeFileSync(first, text, { flag: "wx", mode: 0o600 });
    const initial = JSON.parse(readFileSync(first, "utf8"));
    const comparable =
      "version" in card &&
      JSON.stringify(initial.version) === JSON.stringify(card.version);
    console.log(
      c.id,
      comparable ? "first=" + initial.pass : "baseline unavailable or changed",
      "current=" + card.pass,
    );
    expect(card.pass, card.observed.reason).toBe(true);
  });
