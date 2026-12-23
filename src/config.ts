import { readFileSync, existsSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";
import { safePath } from "./container.js";
import { createModel } from "./model.js";
import { ModelConfigurationError, providerNames } from "./providers.js";

const slug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const prefix = z
  .string()
  .refine((p) => p.endsWith("/") && safePath(p.slice(0, -1)));
const command = z.array(z.string()).nonempty();
export const settings = z
  .strictObject({
    repo: z.string().regex(/^[\w-]+\/[\w.-]+$/),
    branch: slug,
    project: slug,
    deployment: slug,
    branchId: slug,
    components: z
      .array(
        z.strictObject({
          name: slug,
          root: z.union([prefix, z.literal("")]),
          owner: slug,
          reviewer: slug,
          testRoots: z.array(prefix),
          checks: z.strictObject({
            image: z.string().regex(/^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/),
            build: command,
            test: command,
            timeout: z.number().int().positive(),
            expectedTests: z.array(z.string().min(1)).nonempty(),
          }),
        }),
      )
      .nonempty(),
    policyFiles: z.array(z.string().refine(safePath)),
    mode: z.enum(["inspect", "verify", "publish"]).default("inspect"),
    sourceApproved: z.boolean().default(false),
    approvedProviders: z.array(z.enum(providerNames)).nonempty().optional(),
    isolatedCI: z.boolean().default(false),
    protectedHandoff: z.boolean().default(false),
    bot: z.string().regex(/^[\w-]+\[bot\]$/),
    timeoutMinutes: z.number().int().positive(),
    draftChecks: z
      .array(
        z.strictObject({
          appId: z.number().int().positive(),
          workflowId: z.number().int().positive(),
          event: z.literal("pull_request"),
          job: z.string().min(1),
        }),
      )
      .optional(),
  })
  .refine(
    (c) =>
      new Set(c.components.map((p) => p.name)).size === c.components.length,
  );
export type Config = z.infer<typeof settings>;
export function readEnv() {
  return existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
}
export function load() {
  const env = readEnv();
  const path = process.env.REMEDIATION_CONFIG ?? ".state/worker.json";
  const config = settings.parse(JSON.parse(readFileSync(path, "utf8")));
  const token = process.env.SEMGREP_APP_TOKEN || env.SEMGREP_APP_TOKEN;
  const api = process.env.SEMGREP_API_TOKEN || env.SEMGREP_API_TOKEN || token;
  const reader = process.env.GH_READ_TOKEN;
  const writer = process.env.GH_PUBLISH_TOKEN;
  if (!token || !reader || !api) throw Error("Missing read credentials");
  if (config.mode !== "inspect" && !config.sourceApproved)
    throw Error("Source processing unavailable");
  if (
    config.mode === "publish" &&
    (!writer ||
      writer === reader ||
      !config.isolatedCI ||
      !config.protectedHandoff ||
      !config.draftChecks)
  )
    throw Error("Publishing unavailable");
  const model =
    config.mode === "inspect"
      ? undefined
      : createModel({
          file: env,
          protectedValues: [token, api, reader, writer ?? ""],
        });
  // Existing source approvals predate all providers except MiniMax.
  if (
    model &&
    !(config.approvedProviders ?? ["minimax"]).includes(
      model.selection.provider,
    )
  )
    throw new ModelConfigurationError("Model provider not approved");
  return { config, token, api, model, reader, writer };
}
