import { beforeEach, expect, it, vi } from "vitest";
import { perform } from "../src/agents/repair.js";
import { readDecision } from "../src/minimax.js";
import type { Request } from "../src/tools.js";

type Tool = {
  name: string;
  run(args: {
    data: unknown;
  }): Promise<{ terminate?: boolean; output?: unknown }>;
};
const tools = new Map<string, Tool>();
const turn = vi.fn();
vi.mock("@flue/runtime", () => ({
  useModel() {},
  useTool(tool: Tool) {
    tools.set(tool.name, tool);
  },
  init(render: () => string) {
    render();
    return { dispatch: turn, read: async () => {} };
  },
}));
vi.mock("@flue/runtime/node", () => ({
  start: async () => ({ async [Symbol.asyncDispose]() {} }),
}));
beforeEach(() => {
  tools.clear();
  turn.mockReset();
});
const req: Request = {
  files: { "src/item.js": "function item(x) { return render(x) }\n" },
  targets: [
    { path: "src/item.js", line: 1, end: 1, rule: "test", signature: "hit" },
  ],
  testRoots: [],
};
const member = { index: 0, quote: "render(x)" };
const diagnosis = {
  cause: "Unescaped display",
  pattern: "Encode text",
  callers: "item",
};
const groups = [{ ...diagnosis, members: [member] }];
const call = (name: string, data: unknown) => tools.get(name)!.run({ data });

it("rechecks missing context once and accepts a grounded diagnosis before any edits", async () => {
  turn.mockImplementationOnce(async () => {
    const stop = await call("abstain", {
      ...member,
      reason: "missing_context",
    });
    expect(stop.terminate).toBeFalsy();
    expect(JSON.stringify(stop.output)).toContain("function item");
    expect(tools.has("submit_patch")).toBe(false);
    await call("diagnose", { groups });
  });
  await expect(perform(req)).resolves.toEqual(groups);
});
it("allows an unresolved finding to stop after a single context check", async () => {
  turn.mockImplementationOnce(async () => {
    const stop = () =>
      call("abstain", { ...member, reason: "missing_context" });
    expect((await stop()).terminate).toBeFalsy();
    expect((await stop()).terminate).toBe(true);
  });
  await expect(perform(req)).resolves.toEqual({
    abstention: "missing_context",
  });
});
it("requires a real source quote and honors an existing protection without proposing edits", async () => {
  const safe = { ...req, files: { "src/item.js": "return render(encode(x))" } };
  turn.mockImplementationOnce(async () => {
    expect(
      (await call("abstain", { ...member, reason: "already_protected" }))
        .terminate,
    ).toBeFalsy();
    expect(
      (
        await call("abstain", {
          ...member,
          quote: "encode(x)",
          reason: "already_protected",
        })
      ).terminate,
    ).toBe(true);
  });
  await expect(perform(safe)).resolves.toEqual({
    abstention: "already_protected",
  });
});
it("rejects empty coverage inside the tool so a correction can use the same attempt", async () => {
  const patch = {
    edits: [
      { path: "src/item.js", before: "render(x)", after: "render(encode(x))" },
    ],
    rationale: "Encode text",
    coverage: "No test root",
  };
  turn.mockImplementationOnce(async () => {
    const rejected = await call("submit_patch", { ...patch, coverage: "" });
    expect(rejected.terminate).toBeFalsy();
    expect(rejected.output).toContain("coverage");
    await call("submit_patch", patch);
  });
  await expect(perform({ ...req, diagnosis })).resolves.toEqual(patch);
});
it("keeps a specific rejection if no valid patch follows", async () => {
  turn.mockImplementationOnce(async () => {
    await call("submit_patch", {
      edits: [{ path: "src/item.js", before: "missing", after: "replacement" }],
      rationale: "Fix",
      coverage: "No tests",
    });
  });
  await expect(perform({ ...req, diagnosis })).rejects.toThrow(
    "Change needs one exact anchor",
  );
});
it("distinguishes an explicit abstention from missing or malformed responses", () => {
  expect(() =>
    readDecision({ result: { abstention: "missing_context" } }, req, []),
  ).toThrow("Insufficient evidence for repair");
  for (const response of [
    {},
    { result: null },
    { result: { abstention: "invented" } },
  ])
    expect(() => readDecision(response, req, [])).toThrow(
      "Unexpected tool response",
    );
  expect(() =>
    readDecision({ error: "provider included private details" }, req, []),
  ).toThrow("Model unavailable");
  expect(() =>
    readDecision({ error: "Missing tool decision" }, req, []),
  ).toThrow("Missing tool decision");
});

it("keeps private values out of patch diagnostics at the parent boundary", () => {
  const secret = "synthetic_private_value";
  const patch = {
    edits: [
      { path: "src/item.js", before: "render(x)", after: "render(encode(x))" },
    ],
    rationale: "Encode text",
    coverage: "No test roots",
  };
  for (const [field, expected] of [
    ["coverage", "Unsafe patch coverage"],
    ["rationale", "Unsafe patch rationale"],
    ["edits", "Unsafe patch"],
  ]) {
    const result = {
      ...patch,
      [field]:
        field === "edits" ? [{ ...patch.edits[0], after: secret }] : secret,
    };
    expect(() =>
      readDecision({ result }, { ...req, diagnosis }, [secret]),
    ).toThrow(new Error(expected));
  }
});
it("reports missing tool decisions without fabricating an abstention", async () => {
  await expect(perform(req)).rejects.toThrow("Missing tool decision");
  expect(turn).toHaveBeenCalledTimes(2);
});
