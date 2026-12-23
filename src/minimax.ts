import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turnUsage } from "./usage.js";
import type { Collect } from "./usage.js";
import type { Group, Proposal, Request } from "./tools.js";
import {
  Abstention,
  safeFailure,
  stopReasons,
  validateGroups,
  validateProposal,
} from "./tools.js";

export function readDecision(
  response: unknown,
  req: Request,
  secrets: string[],
): Group[] | Proposal {
  if (!response || typeof response !== "object")
    throw Error("Unexpected tool response");
  if ("error" in response) {
    const message = typeof response.error === "string" ? response.error : "";
    throw Error(safeFailure(Error(message), "Model unavailable"));
  }
  if (
    !("result" in response) ||
    !response.result ||
    typeof response.result !== "object"
  )
    throw Error("Unexpected tool response");
  const data = response.result;
  if ("abstention" in data) {
    const reason = stopReasons.find((r) => r === data.abstention);
    if (!reason) throw Error("Unexpected tool response");
    throw new Abstention(reason);
  }
  if (!req.diagnosis && Array.isArray(data))
    return validateGroups(data, req.targets, req.files, secrets);
  if (
    req.diagnosis &&
    "edits" in data &&
    Array.isArray(data.edits) &&
    "rationale" in data &&
    typeof data.rationale === "string" &&
    "coverage" in data &&
    typeof data.coverage === "string"
  )
    return validateProposal(
      { edits: data.edits, rationale: data.rationale, coverage: data.coverage },
      secrets,
    );
  throw Error("Unexpected tool response");
}

export async function ask(
  req: Request,
  key: string,
  protectedValues: string[] = [],
  collect?: Collect,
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
    const response = await new Promise<unknown>((resolve, reject) => {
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
      child.once("exit", () =>
        reject(
          Error(child.killed ? "Model timed out" : "Model process exited"),
        ),
      );
      child.once("message", (m) => {
        resolve(m);
        child.kill();
      });
      child.send(collect ? { ...req, measure: true } : req);
    });
    if (
      collect &&
      response &&
      typeof response === "object" &&
      "turns" in response &&
      Array.isArray(response.turns)
    ) {
      for (const turn of response.turns) {
        const parsed = turnUsage.safeParse(turn);
        if (parsed.success) collect(parsed.data);
      }
    }
    return readDecision(response, req, secrets);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
