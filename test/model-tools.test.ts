import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { perform } from "../src/agents/repair.js";
import { selectModel } from "../src/providers.js";

// Exercise Flue's real request and tool handling. Only the HTTP responses are simulated.
function toolResponse(
  { provider, id: model }: ReturnType<typeof selectModel>,
  name: string,
  data: unknown,
) {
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
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "toolu_test",
              name,
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: args },
          },
          { type: "content_block_stop", index: 0 },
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
