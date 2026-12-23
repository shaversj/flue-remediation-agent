import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { parseEnv } from "node:util";
import { scan } from "../semgrep.js";
import { digest, snapshot } from "../rules.js";
import { semgrepImage } from "../container.js";
import { cases, baseFiles, fixtureRule } from "./cases.js";
const token =
  process.env.SEMGREP_APP_TOKEN ||
  parseEnv(readFileSync(".env", "utf8")).SEMGREP_APP_TOKEN;
if (!token) throw Error("Missing SEMGREP_APP_TOKEN");
const dir = ".state/evals/" + Date.now();
mkdirSync(dir, { recursive: true, mode: 0o700 });
console.log(dir);
const cached = new Map<string, Awaited<ReturnType<typeof scan>>>();
for (const c of cases) {
  const files = baseFiles(c);
  const rules = snapshot(Object.keys(files), ".state/pro-rules", [
    fixtureRule(c),
  ]);
  const key = digest(JSON.stringify([semgrepImage, rules.digest, files]));
  const before =
    cached.get(key) ?? (await scan(files, rules, token, Object.keys(files)));
  cached.set(key, before);
  writeFileSync(dir + "/" + c.id + ".json", JSON.stringify({ key, before }), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    c.id,
    before.map((h) => h.rule),
  );
}
