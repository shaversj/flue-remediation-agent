import { readFileSync } from "node:fs";
import { readEnv } from "../config.js";
import { semgrepImage, nodeImage } from "../container.js";
import { createModel } from "../model.js";
import { repairer } from "../repair.js";
import { digest, snapshot } from "../rules.js";
import { scan } from "../semgrep.js";
import type { Hit } from "../semgrep.js";
import { baseFiles, fixtureRule } from "./cases.js";
import { graderVersion } from "./grade.js";
import { checkExample } from "./harness.js";
import { blocked } from "./reporting.js";
import { runCase } from "./runner.js";
import { register } from "./suite.js";

const env = readEnv();
const token = process.env.SEMGREP_APP_TOKEN || env.SEMGREP_APP_TOKEN;
const model = createModel({ file: env, protectedValues: [token ?? ""] });
const replayDir = process.env.REPLAY_BASELINES;
const cached = new Map<string, Hit[]>();
register(replayDir ? "replay" : "live", async (c, dir, turns) => {
  if (!token) throw Error("Live eval credentials missing");
  const files = baseFiles(c);
  const rules = snapshot(Object.keys(files), ".state/pro-rules", [
    fixtureRule(c),
  ]);
  const cacheKey = digest(JSON.stringify([semgrepImage, rules.digest, files]));
  const version = {
    provider: model.selection.provider,
    model: model.selection.id,
    semgrepImage,
    nodeImage,
    rules: rules.digest,
    fixtures: digest(JSON.stringify(c)),
    ...graderVersion(c),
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
      agent: repairer(model, { root: "", testRoots: [] }, (turn) =>
        turns.push(turn),
      ),
      rescan: (f) => scan(f, rules, token, Object.keys(f)),
      check: checkExample,
    });
    return { ...score, version };
  } catch (error) {
    return { ...blocked(c, error), version };
  }
});
