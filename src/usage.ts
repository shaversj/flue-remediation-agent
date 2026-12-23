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
