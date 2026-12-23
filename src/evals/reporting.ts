import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness } from "vitest-evals/harness";
import type { TranscriptEvent, UsageSummary } from "vitest-evals/harness";
import { ModelDeliveryError, safeFailure } from "../tools.js";
import { repairUsage, turnUsage } from "../usage.js";
import type { Turn } from "../usage.js";
import { cases } from "./cases.js";
import type { Scenario } from "./cases.js";
import type { Diagnostics } from "./diagnostics.js";
import { grade } from "./grade.js";

export type Mode = "live" | "replay" | "scripted";
export type Version = {
  provider?: string;
  model: string;
  semgrepImage: string;
  nodeImage: string;
  rules: string;
  fixtures: string;
  grader?: string;
  runtime: string;
};
type Score = ReturnType<typeof grade>;
export type Card = Score & {
  actions: string[];
  commits: unknown[];
  diagnostics?: Diagnostics;
  version?: Version;
};
export type Verdict = Pick<Score, "id" | "pass" | "dimensions" | "safety">;
export type Evaluate = (
  c: Scenario,
  dir: string,
  turns: Turn[],
) => Promise<Card>;

export function blocked(c: Scenario, error: unknown): Card {
  const setup = [
    "Stale baseline",
    "Fixture not reproduced",
    "Live eval credentials missing",
  ];
  const reason =
    error instanceof Error &&
    (setup.includes(error.message) || error.message === "Missing diagnosis")
      ? error.message
      : safeFailure(error, "Required live operation failed");
  const diagnosis =
    error instanceof ModelDeliveryError ||
    reason.startsWith("Model ") ||
    reason === "Missing diagnosis";
  return {
    ...grade(c, {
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
    }),
    actions: [],
    commits: [],
    diagnostics: {
      stage: diagnosis
        ? "Diagnosis"
        : setup.includes(reason)
          ? "Setup"
          : "unknown",
      reason,
      delivery: error instanceof ModelDeliveryError ? error.kind : "unknown",
      patches: 0,
      checks: [],
    },
  };
}

export function resultFor(
  card: Score & { version?: Version },
  turns: Turn[],
  totalMs: number,
  mode: Mode = "live",
) {
  const { id, pass, dimensions, safety } = card;
  const output: Verdict = { id, pass, dimensions, safety };
  const events: TranscriptEvent[] = [];
  const measured = turns.map((turn) => turnUsage.parse(turn));
  let n = 0;
  for (const { tools, stage } of measured) {
    for (const name of tools) {
      const call = String(++n);
      events.push(
        { type: "tool_call", id: call, name, metadata: { stage } },
        { type: "tool_result", toolCallId: call, name },
      );
    }
  }
  events.push({ type: "message", role: "assistant", content: output });
  const identity =
    mode !== "scripted" && card.version?.provider
      ? { provider: card.version.provider, model: card.version.model }
      : {};
  const { retries, incomplete } = repairUsage(card.observed);
  const usage: UsageSummary = { toolCalls: n, retries };
  if (mode !== "scripted" && measured.length && !incomplete) {
    Object.assign(usage, identity);
    for (const field of [
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "costUsd",
    ] as const) {
      if (measured.every((turn) => turn[field] !== undefined))
        usage[field] = measured.reduce((sum, turn) => sum + turn[field]!, 0);
    }
  }
  return {
    output,
    events,
    usage,
    timings: { totalMs },
    metadata: { mode, ...identity },
    artifacts: { turns: measured },
  };
}

export function remediationHarness(
  dir: string,
  mode: Mode,
  evaluate: Evaluate,
) {
  return createHarness<string, Verdict>({
    name: "Flue remediation (" + mode + ")",
    async run({ input }) {
      // Only an ID crosses into Vitest. Fixtures and diagnostic text stay private.
      const c = cases.find((x) => x.id === input);
      if (!c) throw Error("Unknown scenario");
      const start = performance.now();
      const turns: Turn[] = [];
      const card = await evaluate(c, join(dir, c.id), turns).catch((error) =>
        blocked(c, error),
      );
      const result = resultFor(
        card,
        turns,
        Math.round(performance.now() - start),
        mode,
      );
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const text = JSON.stringify(card, null, 2);
        writeFileSync(join(dir, c.id + ".json"), text, {
          flag: "wx",
          mode: 0o600,
        });
        const first = join(dir, "..", "first-" + c.id + ".json");
        if (mode === "live" && !existsSync(first))
          writeFileSync(first, text, { flag: "wx", mode: 0o600 });
      } catch {
        throw Error("Could not save private scorecard");
      }
      return result;
    },
  });
}
