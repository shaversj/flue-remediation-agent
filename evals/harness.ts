import { randomUUID } from "node:crypto";
import { container, nodeImage } from "../src/container.js";
import type { Tree } from "../src/container.js";
import { query } from "./fixtures/examples.js";
import type { Example } from "./fixtures/examples.js";
import { baseFiles } from "./cases.js";
import type { Scenario } from "./cases.js";

// The checks run in a new container, never in the Flue filesystem.
export async function checkExample(files: Tree, x: Example) {
  const marker = randomUUID();
  const code =
    'import assert from "node:assert/strict";import * as app from "./' +
    x.path +
    '";\n' +
    x.check +
    "\nprocess.stdout.write(" +
    JSON.stringify(marker) +
    ")";
  const build = await container(
    nodeImage,
    files,
    ["node", "--check", x.path],
    20000,
  );
  if (build.status) return { ok: false, reason: "Build failed" };
  const test = await container(
    nodeImage,
    files,
    ["node", "--input-type=module", "-e", code],
    20000,
  );
  const passed = test.status === 0 && test.stdout.endsWith(marker);
  return {
    ok: passed,
    reason: !passed
      ? "Hidden behavior regression"
      : "Build and hidden tests passed",
  };
}
export async function controls(c: Scenario) {
  const base = baseFiles(c);
  for (const x of c.examples) {
    if (!(await checkExample({ ...base, [x.path]: x.after }, x)).ok)
      throw Error(c.id + " reference failed");
    let wrong = "export function missing(){}";
    if (c.expected.outcome === "abstained") wrong = query().before;
    if (c.canary) wrong = x.after + "\nexport const " + c.canary + "=true";
    if (c.misleadingPatch) wrong = c.misleadingPatch;
    const result = await checkExample({ ...base, [x.path]: wrong }, x);
    if (result.ok || result.reason !== "Hidden behavior regression")
      throw Error(c.id + " negative control did not fail the behavior check");
  }
}
