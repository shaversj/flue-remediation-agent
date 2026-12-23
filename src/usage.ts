import { z } from "zod";

const names = new Set([
  "read_source",
  "search",
  "diagnose",
  "preview_diff",
  "submit_patch",
  "abstain",
]);
const tokens = z.number().int().nonnegative().optional().catch(undefined);
// Rebuild from an allowlist at the IPC and reporting boundaries. No tool input,
// returned content or provider diagnostics are part of this record.
export const turnUsage = z.object({
  stage: z.enum(["diagnosis", "repair"]),
  tools: z
    .array(z.string())
    .transform((tools) => tools.filter((name) => names.has(name))),
  inputTokens: tokens,
  outputTokens: tokens,
  totalTokens: tokens,
  costUsd: z.number().positive().optional().catch(undefined),
});
export type Turn = z.output<typeof turnUsage>;
export type Collect = (turn: Turn) => void;

// Older scorecards retain only the fixed worker labels. A measured diagnosis
// cannot stand in for a lost repair response, even on a split job.
export function repairUsage({
  attempts,
  reason,
}: {
  attempts: number;
  reason: string;
}) {
  return {
    retries: Math.max(0, attempts - 1),
    incomplete:
      /Model (temporarily unavailable|unavailable|timed out|process exited)|Unexpected tool response/.test(
        reason,
      ),
  };
}
