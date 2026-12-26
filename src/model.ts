import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { remaining } from "./deadline.js";
import type { Tree } from "./container.js";
import {
  ModelConfigurationError,
  providerKeys,
  selectModel,
} from "./providers.js";
import { turnUsage } from "./usage.js";
import type { Collect } from "./usage.js";
import type { Group, Proposal, Request } from "./tools.js";
import {
  Abstention,
  confirmsHit,
  ModelDeliveryError,
  safeFailure,
  sourceView,
  stopReasons,
  validateGroups,
  validateProposal,
} from "./tools.js";

// Only this child-owned envelope can release a reservation. Model output
// (including any similarly named fields) is always nested under result.
const deliveryFailure = z.strictObject({
  failure: z.enum(["transient", "unavailable"]),
  turns: z.array(turnUsage),
});
const abstention = z.strictObject({
  abstention: z.enum(stopReasons),
  index: z.int().nonnegative(),
  quote: z.string(),
});

export function readDecision(
  response: unknown,
  req: Request,
  secrets: string[],
): Group[] | Proposal {
  if (!response || typeof response !== "object")
    throw Error("Unexpected tool response");
  if ("failure" in response) {
    const parsed = deliveryFailure.safeParse(response);
    const stage = req.diagnosis ? "repair" : "diagnosis";
    if (
      !parsed.success ||
      parsed.data.turns.some(
        (turn) =>
          turn.stage !== stage ||
          turn.tools.includes("submit_patch") ||
          turn.tools.includes("diagnose"),
      )
    )
      throw Error("Unexpected tool response");
    throw new ModelDeliveryError(parsed.data.failure);
  }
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
    const decision = abstention.safeParse(data).data;
    if (
      !decision ||
      !confirmsHit(req.targets[decision.index], decision.quote, req.files)
    )
      throw Error("Unexpected tool response");
    throw new Abstention(decision.abstention, decision.index);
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

type Environment = Record<string, string | undefined>;
export type ModelClient = ReturnType<typeof createModel>;

export function createModel({
  file,
  env = process.env,
  protectedValues = [],
}: {
  file: Environment;
  env?: Environment;
  protectedValues?: string[];
}) {
  const selection = selectModel(env.FLUE_MODEL, file.FLUE_MODEL);
  const { keyName, specifier } = selection;
  const key = (env[keyName] ?? file[keyName])?.trim();
  if (!key) throw new ModelConfigurationError("Missing " + keyName);

  // Keep credentials in the parent closure. Filter even inactive and overridden
  // keys, but only pass the selected credential across the process boundary.
  const providerSecrets = providerKeys
    .flatMap((name) => [env[name]?.trim(), file[name]?.trim()])
    .filter((s): s is string => !!s);
  // The installation can refresh credentials during a long batch.
  const secrets = () => [
    ...providerSecrets,
    ...protectedValues.filter(Boolean),
  ];

  return {
    selection,
    source(files: Tree, roots: string[], testRoots?: string[]) {
      return sourceView(files, roots, secrets(), testRoots);
    },
    async ask(req: Request, collect?: Collect) {
      const input = JSON.stringify(req);
      if (
        secrets().some((s) => input.includes(s)) ||
        req.targets.some((t) => !Object.hasOwn(req.files, t.path))
      )
        throw Error("Missing approved model input");
      const response = await exchange(
        req,
        { FLUE_MODEL: specifier, [keyName]: key },
        collect,
      );
      return readDecision(response, req, secrets());
    },
  } as const;
}

async function exchange(
  req: Request,
  credentials: NodeJS.ProcessEnv,
  collect?: Collect,
) {
  const cwd = mkdtempSync(join(tmpdir(), "repair-"));
  try {
    // Vitest loads this module from src/, but the child always needs the built entry.
    const entry = join(process.cwd(), "dist/src/agents/repair.js");
    const child = fork(entry, [], {
      execArgv: [],
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, ...credentials },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      timeout: remaining(180000),
      killSignal: "SIGKILL",
    });
    const response = await new Promise<unknown>((resolve, reject) => {
      child.once("error", () => reject(Error("Model unavailable")));
      child.once("exit", () =>
        reject(
          Error(child.killed ? "Model timed out" : "Model process exited"),
        ),
      );
      child.once("message", resolve);
      child.send(collect ? { ...req, measure: true } : req);
    }).finally(() => child.kill());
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
    return response;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
