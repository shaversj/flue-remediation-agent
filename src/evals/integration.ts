import { strict as assert } from "node:assert";
import { container, nodeImage, executables } from "../container.js";
import { cases } from "./cases.js";
import { controls } from "./harness.js";
const result = await container(
  nodeImage,
  {
    "probe.js": `
const assert=require('node:assert/strict')
const fs=require('node:fs')
assert.equal(process.getuid(),10001)
assert.equal(process.env.MINIMAX_API_KEY,undefined)
assert.equal(process.env.OPENAI_API_KEY,undefined)
assert.equal(process.env.ANTHROPIC_API_KEY,undefined)
assert.equal(process.env.SEMGREP_APP_TOKEN,undefined)
assert(!fs.existsSync('/var/run/docker.sock')&&!fs.existsSync('/Users')&&!fs.existsSync('.env'))
assert.deepEqual(Object.keys(require('node:os').networkInterfaces()),['lo'])
`,
  },
  ["node", "probe.js"],
  20000,
);
assert.equal(result.status, 0);
for (const c of cases) {
  await controls(c);
  console.log(c.id, "controls passed");
}
const script = await container(
  nodeImage,
  { run: "#!/bin/sh\necho runnable\n", [executables]: new Set(["run"]) },
  ["./run"],
  15000,
);
assert.equal(script.status, 0);
assert.equal(script.stdout.trim(), "runnable");
console.log("Executable build script passed");
