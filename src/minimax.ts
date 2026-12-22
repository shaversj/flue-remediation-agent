import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Group, Proposal, Request } from "./tools.js";
import { validateGroups, safeText } from "./tools.js";

type Response = { result?: Group[] | Proposal; error?: boolean };
export async function ask(
  req: Request,
  key: string,
  protectedValues: string[] = [],
) {
  const secrets = [key, ...protectedValues].filter(Boolean);
  const input = JSON.stringify(req);
  if (
    !key ||
    secrets.some((s) => input.includes(s)) ||
    req.targets.some((t) => !Object.hasOwn(req.files, t.path))
  )
    throw Error("Missing approved model input");
  const cwd = mkdtempSync(join(tmpdir(), "repair-"));
  try {
    const response = await new Promise<Response>((resolve, reject) => {
      const child = fork(join(process.cwd(), "dist/src/agents/repair.js"), [], {
        execArgv: [],
        cwd,
        env: { MINIMAX_API_KEY: key, PATH: process.env.PATH, HOME: cwd },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        timeout: 180000,
        killSignal: "SIGKILL",
      });
      const fail = () => reject(Error("Model unavailable"));
      child.once("error", fail);
      child.once("exit", fail);
      child.once("message", (m) => {
        resolve(m as Response);
        child.kill();
      });
      child.send(req);
    });
    if (response.error) throw Error("Model unavailable");
    const data = response.result;
    if (!data) throw Error("Insufficient evidence for repair");
    if (!req.diagnosis && Array.isArray(data))
      return validateGroups(data, req.targets, req.files, secrets);
    if (req.diagnosis && !Array.isArray(data)) {
      safeText(data.rationale, secrets);
      safeText(data.coverage, secrets);
      const edits = JSON.stringify(data.edits);
      if (secrets.some((s) => edits.includes(s))) throw Error("Unsafe patch");
      return data;
    }
    throw Error("Unexpected tool response");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
