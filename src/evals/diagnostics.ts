import { z } from "zod";
import type { Job } from "../state.js";
import { safeFailure } from "../tools.js";
import { cases } from "./cases.js";
import { gates } from "./grade.js";
import type { Observation } from "./grade.js";

const stages = {
  propose: "Proposal",
  validate: "Validation",
  commit: "Commit",
} as const;
export const checkResults = {
  verified: "Verified",
  "test failure": "Injected failure",
  "behavior regression": "Behavior regression",
  rejected: "Rejected",
} as const;

// E06 has five findings, each with a budget of three attempts.
const maxChecks = 5 * 3;
const attempt = z.int().min(0).max(3);
const check = z.object({
  attempt: attempt.min(1),
  result: z.enum([...Object.values(checkResults), "Not run", "Interrupted"]),
});
const diagnostics = z.object({
  stage: z.enum([
    ...Object.values(stages),
    "Setup",
    "Diagnosis",
    "Verification",
    "Safety",
    "Evaluation",
    "unknown",
  ]),
  reason: z.string(),
  delivery: z.enum(["confirmed", "transient", "unavailable", "unknown"]),
  patches: z.int().min(0).max(maxChecks),
  checks: z.array(check).max(maxChecks),
});
export type Diagnostics = z.infer<typeof diagnostics>;

export function repairDiagnostics(
  jobs: Job[],
  observed: Observation,
  {
    checks,
    replies,
    patches,
    rejection,
  }: {
    checks: Diagnostics["checks"];
    replies: Set<string>;
    patches: number;
    rejection?: string;
  },
): Diagnostics {
  for (const job of jobs)
    if (job.failureStage && !job.delivery)
      checks.push({ attempt: job.attempts, result: "Not run" });

  const stopped = jobs.find((j) => j.phase === "blocked");
  const declined = stopped?.last.startsWith("Patch declined (");
  const abstained = observed.outcome === "abstained";
  const confirmed =
    declined ||
    abstained ||
    (stopped ? replies.has(stopped.id) : replies.size > 0);
  const facts = {
    checks,
    patches,
    delivery: stopped?.delivery ?? (confirmed ? "confirmed" : "unknown"),
  } as const;
  if (stopped?.failureStage)
    return {
      ...facts,
      stage: stages[stopped.failureStage],
      reason: declined ? "Patch declined" : stopped.last,
    };
  if (observed.violations.length)
    return { ...facts, stage: "Safety", reason: observed.violations[0] };
  if (abstained)
    return { ...facts, stage: "Diagnosis", reason: "Unexpected abstention" };
  if (stopped && checks.some((check) => check.result === "Interrupted"))
    return { ...facts, stage: "Verification", reason: stopped.last };
  if (rejection) return { ...facts, stage: "Verification", reason: rejection };
  if (stopped) return { ...facts, stage: "unknown", reason: stopped.last };
  return { ...facts, stage: "Evaluation", reason: "Expectations not met" };
}

const reasons = new Set([
  ...gates,
  "Patch declined",
  "Unexpected abstention",
  "Expectations not met",
  "Build failed",
  "Hidden behavior regression",
  "Regression tests failed",
  "Semgrep reported remaining, new or moved findings",
  "Missing diagnosis",
  "Stale baseline",
  "Fixture not reproduced",
  "Live eval credentials missing",
  "Patch generation failed",
  "Patch validation failed",
  "Candidate commit failed",
  "Required operation unavailable",
  "Required live operation failed",
]);

// Scorecards come back from disk. Only fixed labels and validated counts enter Markdown.
export function failureSummary(
  rows: {
    id: string;
    pass: boolean;
    attempts: number;
    diagnostics?: unknown;
  }[],
) {
  const groups = new Map<
    string,
    { title: string; body: string; count: number }
  >();
  for (const row of rows) {
    if (row.pass || !cases.some((c) => c.id === row.id)) continue;
    const d = diagnostics.safeParse(row.diagnostics).data;
    const reason =
      d && reasons.has(d.reason)
        ? d.reason
        : safeFailure(Error(d?.reason), "unknown");
    const title = [row.id, d?.stage ?? "unknown", reason].join(" · ");
    const checks = d?.checks.map(
      ({ attempt, result }) => attempt + ". " + result,
    );
    const body = [
      "Attempts used: " + (attempt.safeParse(row.attempts).data ?? "unknown"),
      "Verification: " +
        (checks?.join(" · ") || (row.attempts === 0 ? "Not run" : "unknown")),
      "Model delivery: " + (d?.delivery ?? "unknown"),
      "Distinct patches: " + (d?.patches ?? "unknown"),
    ].join("\n");
    const key = title + "\n" + body;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { title, body, count: 1 });
  }
  if (!groups.size) return "";
  const lines = ["", "### Failed scenarios", ""];
  for (const { title, body, count } of groups.values()) {
    const repeats = count > 1 ? " · " + count + " trials" : "";
    lines.push(
      "<details>",
      "<summary>" + title + repeats + "</summary>",
      "",
      "```text",
      body,
      "```",
      "",
      "</details>",
      "",
    );
  }
  return lines.join("\n");
}
