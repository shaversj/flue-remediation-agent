import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { semgrepImage, nodeImage } from "../container.js";
import { repairer } from "../repair.js";
import { digest, snapshot } from "../rules.js";
import { scan } from "../semgrep.js";
import type { Hit } from "../semgrep.js";
import { baseFiles, fixtureRule } from "./cases.js";
import { checkExample } from "./harness.js";
import { blocked } from "./reporting.js";
import { runCase } from "./runner.js";
import { register } from "./suite.js";

const env = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
const key = process.env.MINIMAX_API_KEY || env.MINIMAX_API_KEY;
const token = process.env.SEMGREP_APP_TOKEN || env.SEMGREP_APP_TOKEN;
const replayDir = process.env.REPLAY_BASELINES;
const cached = new Map<string, Hit[]>();
register(replayDir ? "replay" : "live", async (c, dir, turns) => {
  if (!key || !token) throw Error("Live eval credentials missing");
  const files = baseFiles(c);
  const rules = snapshot(Object.keys(files), ".state/pro-rules", [
    fixtureRule(c),
  ]);
  const cacheKey = digest(JSON.stringify([semgrepImage, rules.digest, files]));
  const version = {
    model: "MiniMax-M4",
    semgrepImage,
    nodeImage,
    rules: rules.digest,
    fixtures: digest(JSON.stringify(c)),
    ...(c.canary ? { grader: "source-and-pr-evidence-v2" } : {}),
    runtime: JSON.parse(readFileSync("package.json", "utf8")).dependencies[
      "@flue/runtime"
    ],
  };
  try {
    if (replayDir) {
      const replay = JSON.parse(
        readFileSync(replayDir + "/" + c.id + ".json", "utf8"),
      );
      if (replay.key !== cacheKey) throw Error("Stale baseline");
      cached.set(cacheKey, replay.before);
    }
    const before =
      cached.get(cacheKey) ??
      (await scan(files, rules, token, Object.keys(files)));
    cached.set(cacheKey, before);
    const score = await runCase(c, {
      dir,
      rules,
      before,
      agent: repairer(key, [token], [""], [], (turn) => turns.push(turn)),
      rescan: (f) => scan(f, rules, token, Object.keys(f)),
      check: checkExample,
    });
    return { ...score, version };
  } catch (error) {
    return { ...blocked(c, error), version };
  }
});
