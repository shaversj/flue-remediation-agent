import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { perform } from "../src/agents/repair.js";
import { selectModel } from "../src/providers.js";

// Exercise Flue's real request and tool handling. Only the HTTP responses are simulated.
function toolResponse(
  { provider, id: model }: ReturnType<typeof selectModel>,
  name: string,
  data: unknown,
  ...additional: { name: string; data: unknown }[]
) {
  if (provider === "openai" && additional.length)
    throw Error("The OpenAI stub only supports one tool call");
  const args = JSON.stringify(data);
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
  const item = {
    id: "fc_test",
    type: "function_call",
    call_id: "call_test",
    name,
    arguments: args,
    status: "completed",
  };
  const events =
    provider === "openai"
      ? [
          {
            type: "response.created",
            response: {
              id: "resp_test",
              model,
              status: "in_progress",
              output: [],
            },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, arguments: "", status: "in_progress" },
          },
          {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: item.id,
            delta: args,
          },
          {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: item.id,
            arguments: args,
          },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: "resp_test",
              model,
              status: "completed",
              output: [item],
              usage,
            },
          },
        ]
      : [
          {
            type: "message_start",
            message: {
              id: "msg_test",
              role: "assistant",
              type: "message",
              model,
              content: [],
              usage,
            },
          },
          ...[{ name, data }, ...additional].flatMap((call, index) => [
            {
              type: "content_block_start",
              index,
              content_block: {
                type: "tool_use",
                id: "toolu_test_" + index,
                name: call.name,
                input: {},
              },
            },
            {
              type: "content_block_delta",
              index,
              delta: {
                type: "input_json_delta",
                partial_json: JSON.stringify(call.data),
              },
            },
            { type: "content_block_stop", index },
          ]),
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage,
          },
          { type: "message_stop" },
        ];
  return new Response(
    events
      .map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n")
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  "minimax/MiniMax-M4",
  "openai/gpt-5.4-mini",
  "anthropic/claude-sonnet-4-6",
])("round-trips diagnosis and patch tools with %s", async (spec) => {
  const model = selectModel(spec);
  using home = mkdtempDisposableSync(join(tmpdir(), "flue-tools-"));
  vi.stubEnv("HOME", home.path);
  vi.stubEnv("FLUE_MODEL", spec);
  vi.stubEnv(model.keyName, "offline-key");
  const path = "src/item.js";
  const before = "render(x)";
  const request = {
    files: { [path]: "function item(x) { return render(x) }" },
    targets: [{ path, line: 1, end: 1, rule: "test", signature: "hit" }],
    testRoots: [],
  };
  const diagnosis = {
    cause: "Unescaped display",
    pattern: "Encode text",
    callers: "item",
  };
  const groups = [{ ...diagnosis, members: [{ index: 0, quote: before }] }];
  const patch = {
    edits: [{ path, before, after: "render(encode(x))" }],
    rationale: "Encode output",
    coverage: "No test roots",
  };
  using send = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(toolResponse(model, "diagnose", { groups }))
    .mockResolvedValueOnce(toolResponse(model, "submit_patch", patch));
  await expect(perform(request)).resolves.toEqual(groups);
  await expect(perform({ ...request, diagnosis })).resolves.toEqual(patch);
  expect(send).toHaveBeenCalledTimes(2);
  for (const [index, name] of ["diagnose", "submit_patch"].entries()) {
    const body = await new Request(...send.mock.calls[index]).json();
    expect(body.model).toBe(model.id);
    expect(body.tools).toContainEqual(expect.objectContaining({ name }));
  }
});

describe("multiple calls in one MiniMax response", () => {
  const files = { "display.js": "render(x)", "lookup.js": "boundQuery(x)" };
  const members = Object.values(files).map((quote, index) => ({
    index,
    quote,
  }));
  const request = {
    files,
    targets: Object.keys(files).map((path) => ({
      path,
      line: 1,
      end: 1,
      rule: "test",
      signature: path,
    })),
    testRoots: [],
  };
  const groups = [
    {
      members,
      cause: "Raw output",
      pattern: "Encode text",
      callers: "display",
    },
  ];
  const diagnose = { name: "diagnose", data: { groups } };
  const abstain = {
    name: "abstain",
    data: { ...members[1], reason: "already_protected" },
  };
  const declined = { ...members[1], abstention: "already_protected" };
  const otherStop = {
    name: "abstain",
    data: { ...members[0], reason: "unsafe_change" },
  };
  const otherDiagnosis = {
    name: "diagnose",
    data: { groups: [{ ...groups[0], cause: "Different cause" }] },
  };
  const invalid = { name: "diagnose", data: { groups: [] } };
  const read = { name: "read_source", data: { path: "display.js", line: 1 } };

  it.each([
    ["abstain then diagnose", [abstain, diagnose], declined],
    ["diagnose then abstain", [diagnose, abstain], groups],
    ["two abstentions", [abstain, otherStop], declined],
    ["two diagnoses", [diagnose, otherDiagnosis], groups],
    ["extra calls after acceptance", [abstain, invalid, read], declined],
    ["rejection before acceptance", [invalid, abstain], declined],
  ] as const)(
    "keeps the first validated decision for %s",
    async (_, calls, expected) => {
      const model = selectModel("minimax/MiniMax-M4");
      using home = mkdtempDisposableSync(join(tmpdir(), "flue-tools-"));
      vi.stubEnv("HOME", home.path);
      vi.stubEnv("FLUE_MODEL", model.specifier);
      vi.stubEnv(model.keyName, "offline-key");
      const [first, ...rest] = calls;
      // Flue continues a batch if an earlier tool returned correction feedback.
      using send = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          toolResponse(model, first.name, first.data, ...rest),
        )
        .mockResolvedValueOnce(toolResponse(model, "diagnose", { groups }));
      const turns: string[][] = [];
      const result = await perform(request, (turn) => turns.push(turn.tools));
      expect(send).toHaveBeenCalledTimes(first === invalid ? 2 : 1);
      const names = calls.map((call) => call.name);
      if (first === invalid) names.push("diagnose");
      expect(turns.flat()).toEqual(names);
      expect(result).toEqual(expected);
    },
  );
});

it.each([401, 429, "recovery"] as const)(
  "uses Flue's native retry policy for %s",
  async (status) => {
    using home = mkdtempDisposableSync(join(tmpdir(), "flue-model-"));
    const model = selectModel("openai/gpt-5.4-mini");
    vi.stubEnv("HOME", home.path);
    vi.stubEnv("FLUE_MODEL", model.specifier);
    vi.stubEnv(model.keyName, "offline-key");
    // Flue logs synthetic provider exceptions to stderr inside the isolated child.
    using stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = {
      diagnosis: {
        cause: "unvalidated input",
        callers: "none",
        pattern: "validate",
      },
      files: { "a.js": "test()" },
      targets: [
        { line: 1, end: 1, path: "a.js", rule: "test", signature: "hit" },
      ],
      testRoots: [],
    };
    const patch = {
      edits: [{ path: "a.js", before: "test()", after: "checked()" }],
      rationale: "Validate input",
      coverage: "No test root",
    };
    let calls = 0;
    using send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      if (status === "recovery" && calls > 1)
        return toolResponse(model, "submit_patch", patch);
      return new Response(
        JSON.stringify({ error: { message: "private-test-key" } }),
        {
          status: status === "recovery" ? 429 : status,
          headers: { "content-type": "application/json" },
        },
      );
    });
    if (status === "recovery") {
      await expect(perform(request)).resolves.toEqual(patch);
      expect(send).toHaveBeenCalledTimes(2);
    } else {
      await expect(perform(request)).rejects.toMatchObject(
        status === 429
          ? { kind: "transient", message: "Model temporarily unavailable" }
          : { kind: "unavailable", message: "Model unavailable" },
      );
      expect(send).toHaveBeenCalledTimes(status === 429 ? 4 : 1);
    }
  },
);
