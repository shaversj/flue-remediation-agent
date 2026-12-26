"use agent";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  AgentRunError,
  init,
  observe,
  useModel,
  useResponseFinish,
  useTool,
} from "@flue/runtime";
import { start } from "@flue/runtime/node";
import * as v from "valibot";
import * as prompts from "./prompts.js";
import { selectModel } from "../providers.js";
import { turnUsage } from "../usage.js";
import type { Collect, Turn } from "../usage.js";
import type { Request, Group, Proposal, Edit, StopReason } from "../tools.js";
import {
  ModelDeliveryError,
  confirmsHit,
  edit,
  safeFailure,
  stopReasons,
  validateGroups,
  validateProposal,
} from "../tools.js";

const changes = v.array(
  v.object({ path: v.string(), before: v.string(), after: v.string() }),
);
export async function perform(req: Request, collect?: Collect) {
  const model = selectModel(process.env.FLUE_MODEL);
  // Flue runs every call in a batch, even after a tool returns terminate.
  // Keep the first validated decision across the batch and any follow-up turns.
  let result:
    | Group[]
    | Proposal
    | { abstention: StopReason; index: number; quote: string }
    | undefined;
  const rechecked = new Set<number>();
  let rejection: string | undefined;
  const { files, targets, diagnosis, testRoots } = req;
  const allowed = targets.map((t) => t.path);
  const matches = targets.map(({ path, range }) =>
    range
      ? Buffer.from(files[path]).toString("utf8", range[0], range[1])
      : undefined,
  );
  const check = (edits: Edit[]) => {
    const tree = edit(files, edits, allowed, testRoots, req.occupiedTests);
    // Give the model feedback inside the submission tool. Semgrep and tests
    // remain mandatory for every submitted candidate.
    for (const [i, { path }] of targets.entries()) {
      if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
      const call = matches[i]?.replace(/\s+/g, "");
      if (
        call &&
        /^path\.join\([\w$.]+,[\w$.]+\)$/.test(call) &&
        tree[path].replace(/\s+/g, "").split(call).length >=
          files[path].replace(/\s+/g, "").split(call).length
      )
        throw Error(
          "Use the validated path instead of rebuilding it from raw input",
        );
      const previous = req.previous?.[path];
      if (previous && /\.prepare\s*\(/.test(previous)) {
        const bound =
          /\b(?:select|insert|update|delete|replace)\b[^"'`\n]{0,4096}(?:\?|[:@$]\w+)/gi;
        if (
          (previous.match(bound)?.length ?? 0) >
          (tree[path].match(bound)?.length ?? 0)
        )
          throw Error("Keep SQL parameter binding when revising the query");
      }
    }
  };
  function Repair() {
    useModel(model.specifier);
    useResponseFinish(({ response: { toolCalls, usage } }) => {
      if (!collect) return;
      const data = turnUsage.safeParse({
        stage: diagnosis ? "repair" : "diagnosis",
        tools: toolCalls.map((call) => call.tool),
        inputTokens: usage.input,
        outputTokens: usage.output,
        totalTokens: usage.totalTokens,
        costUsd: usage.cost?.total,
      });
      if (data.success) collect(data.data);
    });
    useTool({
      name: "read_source",
      description: "Read approved source starting at a 1-based line",
      input: v.object({ path: v.string(), line: v.number() }),
      async run({ data }) {
        if (result !== undefined) return { terminate: true };
        return {
          output: Object.hasOwn(files, data.path)
            ? files[data.path]
                .split("\n")
                .slice(data.line - 1, data.line + 149)
                .join("\n")
                .slice(0, 12000)
            : "Unavailable",
        };
      },
    });
    useTool({
      name: "search",
      description: "Find calls by literal identifier",
      input: v.object({ term: v.string() }),
      async run({ data }) {
        if (result !== undefined) return { terminate: true };
        return {
          output: Object.entries(files)
            .filter(([, s]) => s.includes(data.term))
            .slice(0, 25)
            .map(([path, s]) => ({
              path,
              line: s.slice(0, s.indexOf(data.term)).split("\n").length,
            })),
        };
      },
    });
    useTool({
      name: "abstain",
      description:
        "Stop for an existing protection, a specific unresolved dependency or an unsafe change. Give the zero-based finding index and an exact quote from the flagged code.",
      input: v.object({
        reason: v.picklist(stopReasons),
        index: v.number(),
        quote: v.string(),
      }),
      async run({ data }) {
        if (result !== undefined) return { terminate: true };
        const hit = targets[data.index];
        if (!confirmsHit(hit, data.quote, files)) {
          rejection = "Unconfirmed abstention";
          return {
            output: prompts.cite,
          };
        }
        // Missing test details alone need not invalidate an existing safe repair.
        if (
          (!diagnosis || req.failure) &&
          data.reason === "missing_context" &&
          !rechecked.has(data.index)
        ) {
          rechecked.add(data.index);
          return {
            output: {
              instruction: diagnosis ? prompts.review : prompts.recheck,
              previousCandidate: req.previous?.[hit.path],
              failedCheck: req.failure,
              path: hit.path,
              source: files[hit.path]
                .split("\n")
                .slice(Math.max(0, hit.line - 41), hit.end + 40)
                .join("\n")
                .slice(0, 12000),
            },
          };
        }
        result = {
          abstention: data.reason,
          index: data.index,
          quote: data.quote,
        };
        return { terminate: true };
      },
    });
    if (!diagnosis) {
      useTool({
        name: "diagnose",
        description:
          "Partition all zero-based finding indexes into logical fixes. Quote exact source on each flagged line. Explain shared cause, callers and concrete fix pattern.",
        input: v.object({
          groups: v.array(
            v.object({
              members: v.array(
                v.object({ index: v.number(), quote: v.string() }),
              ),
              cause: v.string(),
              callers: v.string(),
              pattern: v.string(),
            }),
          ),
        }),
        async run({ data }) {
          if (result !== undefined) return { terminate: true };
          try {
            result = validateGroups(data.groups, targets, files, []);
            return { terminate: true };
          } catch (error) {
            rejection = safeFailure(error, "Unconfirmed diagnosis");
            return {
              output: rejection + prompts.correctDiagnosis,
            };
          }
        },
      });
    } else {
      useTool({
        name: "preview_diff",
        description:
          "Validate edits and see changed fragments. Each before is unique exact text, empty only for a new test.",
        input: v.object({ edits: changes }),
        async run({ data }) {
          if (result !== undefined) return { terminate: true };
          try {
            check(data.edits);
            return { output: JSON.stringify(data.edits).slice(0, 8000) };
          } catch (error) {
            return { output: safeFailure(error, "Invalid source change") };
          }
        },
      });
      useTool({
        name: "submit_patch",
        description:
          "Submit the complete list of exact edits in application order. Include a nonempty rationale and coverage, each at most 800 characters. Explain any lack of test roots in coverage.",
        input: v.object({
          edits: changes,
          rationale: v.string(),
          coverage: v.string(),
        }),
        async run({ data }) {
          if (result !== undefined) return { terminate: true };
          try {
            check(data.edits);
            result = validateProposal(data, []);
            return { terminate: true };
          } catch (error) {
            rejection = safeFailure(error, "Invalid source change");
            return {
              output: rejection + prompts.correctPatch,
            };
          }
        },
      });
    }
    return diagnosis ? prompts.repair : prompts.diagnosis;
  }
  const runtime = await start({ agents: [Repair] });
  try {
    const id = randomUUID();
    const agent = init(Repair, { id });
    const action = diagnosis ? "submit_patch" : "diagnose";
    async function dispatch(input: string) {
      let retryLimit: number | undefined;
      let failed = false,
        prose = false,
        exhausted = false;
      const unsubscribe = observe((event) => {
        if (event.instanceId !== id) return;
        if (
          event.type === "tool" &&
          event.isError &&
          (event.toolName === action || event.toolName === "abstain")
        )
          rejection ??= "Unexpected tool response";
        if (event.type === "turn" && event.purpose === "agent") {
          const { finishReason, output } = event.response;
          failed =
            event.isError ||
            finishReason === "error" ||
            finishReason === "aborted";
          exhausted = false;
          if (!failed) retryLimit = undefined;
          prose =
            !failed &&
            finishReason === "stop" &&
            !!output?.content.some(
              (part) => part.type === "text" && part.text.trim(),
            ) &&
            !output.content.some((part) => part.type === "toolCall");
        }
        // Flue 2.3.1 masks HTTP status. Pair its final scheduled retry
        // with its exhaustion count, without reading log or error text.
        if (failed && event.type === "log" && event.level === "warn") {
          const { attempt, maxRetries, attempts } = event.attributes ?? {};
          if (
            typeof maxRetries === "number" &&
            maxRetries > 0 &&
            attempt === maxRetries
          )
            retryLimit = maxRetries;
          if (retryLimit !== undefined && attempts === retryLimit)
            exhausted = true;
        }
      });
      try {
        await agent.read(await agent.dispatch(input));
      } catch (error) {
        if (
          !(error instanceof AgentRunError) ||
          error.outcome !== "failed" ||
          !failed ||
          result !== undefined
        )
          throw error;
      } finally {
        unsubscribe();
      }
      if (result === undefined) {
        if (rejection) throw Error(rejection);
        if (failed)
          throw new ModelDeliveryError(exhausted ? "transient" : "unavailable");
      }
      return prose;
    }
    const findings = targets.map(({ rule, line, path, end }, index) => ({
      rule,
      index,
      path,
      line,
      matchedExpression: matches[index]?.slice(0, 2000),
      flagged: files[path]
        .split("\n")
        .slice(line - 1, end)
        .join("\n")
        .slice(0, 2000),
      context: files[path]
        .split("\n")
        .slice(Math.max(0, line - 12), end + 11)
        .join("\n")
        .slice(0, 6000),
    }));
    const remind = await dispatch(
      JSON.stringify({
        findings,
        diagnosis,
        testRoots,
        failedCheck: req.failure,
        previousCandidate: req.previous,
      }),
    );
    if (result === undefined && remind)
      await dispatch(prompts.reminder(action));
    if (result === undefined) throw Error("Missing tool decision");
    return result;
  } finally {
    await runtime[Symbol.asyncDispose]();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.once("message", async (req: Request & { measure?: boolean }) => {
    const turns: Turn[] = [];
    try {
      const result = await perform(
        req,
        req.measure ? (turn) => turns.push(turn) : undefined,
      );
      process.send!({ result, turns });
    } catch (error) {
      process.send!(
        error instanceof ModelDeliveryError
          ? { failure: error.kind, turns }
          : { error: safeFailure(error, "Model unavailable"), turns },
      );
    }
    process.disconnect();
  });
