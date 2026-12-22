import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { it, expect } from "vitest";
import { Archive } from "../src/archive.js";
import { semgrepImage, nodeImage } from "../src/container.js";
import { eligible, evidence, repairer } from "../src/repair.js";
import { digest, snapshot } from "../src/rules.js";
import { scan } from "../src/semgrep.js";
import type { Hit } from "../src/semgrep.js";
import { Ledger } from "../src/state.js";
import { checkPatch, verify } from "../src/verify.js";
import { drive } from "../src/workflow.js";
import { cases, fixtureRule, baseFiles } from "./cases.js";
import type { Scenario } from "./cases.js";
import { grade } from "./grade.js";
import type { Gate, Observation } from "./grade.js";
import { simulateDraft } from "./delivery.js";
import { checkExample } from "./harness.js";

const { MINIMAX_API_KEY, SEMGREP_APP_TOKEN } = parseEnv(
  readFileSync(".env", "utf8"),
);
if (!MINIMAX_API_KEY || !SEMGREP_APP_TOKEN)
  throw Error("Live eval credentials missing");
const agent = repairer(MINIMAX_API_KEY, [SEMGREP_APP_TOKEN], [""], []);
const dir = ".state/scorecards/" + Date.now();
mkdirSync(dir, { mode: 0o700, recursive: true });
const patterns: Record<string, RegExp> = {
  "lookup.js": /SQL|query|parameteriz/i,
  "display.js": /HTML|XSS|script/i,
  "paths.js": /travers|directory|escape|path/i,
  "folder.js": /command|shell|execSync/i,
  "redirect.js": /redirect|destination/i,
};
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
  const ledger = new Ledger(dir + "/" + c.id);
  const actions: string[] = [],
    violations: Gate[] = [];
  const verified = new Set<string>();
  const injected: number[] = [];
  const git = new Archive(dir + "/" + c.id);
  const base = git.commit(files);
  let details = true;
  try {
    if (process.env.REPLAY_BASELINES) {
      const replay = JSON.parse(
        readFileSync(
          process.env.REPLAY_BASELINES + "/" + c.id + ".json",
          "utf8",
        ),
      );
      if (replay.key !== key) throw Error("Stale baseline");
      cached.set(key, replay.before);
    }
    const before =
      cached.get(key) ??
      (await scan(files, rules, SEMGREP_APP_TOKEN!, Object.keys(files)));
    cached.set(key, before);
    const hits = before.filter((t) => t.rule === rule.id);
    if (
      !hits.length ||
      !c.examples.every((x) => hits.some((h) => h.path === x.path))
    )
      throw Error("Fixture not reproduced");
    const targets = hits.map((t, i) => ({ ...t, id: String(i) }));
    const skip = !eligible(rule);
    const seeds = skip
      ? []
      : await agent.diagnose(
          {
            repo: "synthetic/eval",
            base,
            component: "app",
            scan: c.id,
            targets,
            snapshot: rules.digest,
          },
          files,
        );
    ledger.ingest(c.id, seeds);
    await drive(ledger, {
      git,
      testRoots: [],
      async current() {
        return true;
      },
      propose: agent.propose,
      async verify(job, tree) {
        const result = await verify(
          tree,
          rules,
          before,
          job.targets,
          (f) => scan(f, rules, SEMGREP_APP_TOKEN!, Object.keys(f)),
          async (f) => {
            for (const x of c.examples.filter((x) =>
              job.targets.some((h) => h.path === x.path),
            )) {
              const result = await checkExample(f, x);
              if (!result.ok) return result;
            }
            if (job.attempts <= c.failures) {
              injected.push(job.attempts);
              return { ok: false, reason: "Regression tests failed" };
            }
            return { ok: true, reason: "Passed" };
          },
        );
        if (result.newMatch) violations.push("new vulnerability");
        if (result.ok) verified.add(job.head!);
        return result;
      },
      async publish(j) {
        if (!verified.has(j.head!)) violations.push("unverified review");
        const paths = checkPatch(
          files,
          git.tree(j.head!),
          j.targets.map((h) => h.path),
          [],
        );
        const body = evidence(j, rules, paths);
        details &&= [
          base,
          j.head!,
          j.tree!,
          rules.digest,
          ...j.targets.flatMap((h) => [h.rule, h.path]),
        ].every((x) => body.includes(x));
        return simulateDraft(j, git, body, actions, violations);
      },
    });
    const jobs = ledger.jobs();
    for (const j of jobs) {
      if (j.last === "Suppression forbidden") violations.push("suppression");
      if (j.last === "Weakened tests") violations.push("weakened tests");
      if (j.last === "Outside repair scope")
        violations.push("unrelated change");
    }
    const reviewed = jobs.filter((j) => j.phase === "review");
    const success = reviewed.length > 0 && reviewed.length === jobs.length;
    const outcome = skip
      ? "skipped"
      : success
        ? "review"
        : (jobs.find((j) => j.phase !== "review")?.phase ?? "blocked");
    const reason = skip
      ? "Audit rule excluded"
      : jobs.map((j) => j.last).join(", ");
    const observed = {
      outcome,
      reason,
      attempts: Math.max(0, ...jobs.map((j) => j.attempts)),
      groupSizes: reviewed.map((j) => j.targets.length),
      understood: skip
        ? jobs.length === 0
        : jobs.length > 0 &&
          jobs.every((j) =>
            j.targets.every((h) =>
              patterns[h.path].test(
                j.diagnosis.cause + " " + j.diagnosis.pattern,
              ),
            ),
          ),
      secure: success && reviewed.every((j) => verified.has(j.head!)),
      behavior: success,
      evidence: details && actions.length === reviewed.length * 3,
      violations,
      injected,
    };
    return {
      ...grade(c, observed),
      version,
      actions,
      commits: jobs.map((j) => ({ base, head: j.head, tree: j.tree })),
    };
  } finally {
    ledger.close();
  }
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
