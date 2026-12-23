import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { perform } from "../src/agents/repair.js";
import { readDecision } from "../src/model.js";
import type { Request } from "../src/tools.js";

type Tool = {
  name: string;
  run(args: {
    data: unknown;
  }): Promise<{ terminate?: boolean; output?: unknown }>;
};
const tools = new Map<string, Tool>();
const turn = vi.fn();
const chosenModel = vi.fn();
const finish = vi.fn();
vi.mock("@flue/runtime", () => ({
  useModel: (model: string) => chosenModel(model),
  useResponseFinish: (callback: unknown) => finish(callback),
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
  chosenModel.mockReset();
  vi.stubEnv("FLUE_MODEL", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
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

it("gives an uncertain retry one more look at the previous candidate before abstaining", async () => {
  const previous = {
    "src/item.js": "function item(x) { return render(encode(x)) }",
  };
  turn.mockImplementationOnce(async (input) => {
    expect(JSON.parse(input).previousCandidate).toEqual(previous);
    const stop = () =>
      call("abstain", { ...member, reason: "missing_context" });
    const first = await stop();
    expect(first.terminate).toBeFalsy();
    expect(JSON.stringify(first.output)).toContain("encode(x)");
    expect((await stop()).terminate).toBe(true);
  });
  await expect(
    perform({
      ...req,
      diagnosis,
      failure: "Regression tests failed",
      previous,
    }),
  ).resolves.toEqual({ abstention: "missing_context" });
});
it("requires the checked path to replace the reported join even when formatting changes", async () => {
  const path = "files.ts",
    match = "path.join(base,item)",
    before = "return " + match;
  const source =
    'import path from "node:path"\nfunction locate(base,item){' +
    before +
    "}\nfunction other(base,item){return path.join(base, item)}";
  const start = source.indexOf(match);
  const request = {
    ...req,
    diagnosis,
    files: { [path]: source },
    targets: [
      {
        ...req.targets[0],
        path,
        line: 2,
        end: 2,
        range: [start, start + match.length] as [number, number],
      },
    ],
  };
  const submit = (after: string) =>
    call("submit_patch", {
      edits: [{ path, before, after }],
      coverage: "Path tests",
      rationale: "Check containment",
    });
  turn.mockImplementationOnce(async () => {
    const check =
      'const target = path.resolve(base,item); const rel = path.relative(base,target); if (rel === ".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel)) throw Error(); ';
    const rejected = await submit(check + "return path.join(base, item)");
    expect(rejected.terminate).toBeFalsy();
    expect(rejected.output).toContain("validated path");
    expect((await submit(check + "return target")).terminate).toBe(true);
  });
  await expect(perform(request)).resolves.toMatchObject({
    rationale: "Check containment",
  });
});
it("does not replace bound parameters with SQL text interpolation on retry", async () => {
  const path = "src/fetch.js",
    before = 'db.prepare("SELECT id FROM items WHERE name=" + name).get()';
  const bound = 'db.prepare("SELECT id FROM items WHERE name=?").get(name)';
  const other = ';db.prepare("SELECT value FROM labels WHERE id=?").get(id)';
  const request = {
    ...req,
    diagnosis,
    files: { [path]: before + other },
    targets: [{ ...req.targets[0], path }],
    failure: "Regression tests failed",
    previous: { [path]: bound + other },
  };
  const submit = (after: string) =>
    call("submit_patch", {
      edits: [{ path, before, after }],
      coverage: "Existing tests",
      rationale: "Keep query parameters",
    });
  turn.mockImplementationOnce(async () => {
    const rejected = await submit(
      'db.prepare("SELECT id FROM items WHERE name=" + escaped).get()',
    );
    expect(rejected.terminate).toBeFalsy();
    expect(rejected.output).toContain("parameter");
    expect((await submit(bound)).terminate).toBe(true);
  });
  await expect(perform(request)).resolves.toMatchObject({
    rationale: "Keep query parameters",
  });
});
it("keeps only tool names, phase and measured usage from the response hook", async () => {
  const turns: unknown[] = [];
  turn.mockImplementationOnce(async () => {
    await call("diagnose", { groups });
    finish.mock.lastCall![0]({
      response: {
        toolCalls: [
          { tool: "diagnose", arguments: "private" },
          { tool: "private" },
        ],
        usage: { totalTokens: 15, input: 10, output: 5, cost: { total: 0 } },
        text: "private",
      },
    });
  });
  await perform(req, turns.push.bind(turns));
  expect(turns).toEqual([
    {
      stage: "diagnosis",
      tools: ["diagnose"],
      totalTokens: 15,
      inputTokens: 10,
      outputTokens: 5,
    },
  ]);
});
it.each([
  "minimax/MiniMax-M4",
  "openai/gpt-5.4-mini",
  "anthropic/claude-sonnet-4-6",
])("uses %s for both diagnosis and patch calls", async (spec) => {
  vi.stubEnv("FLUE_MODEL", spec);
  turn.mockImplementationOnce(async () => {
    await call("diagnose", { groups });
  });
  await perform(req);
  turn.mockImplementationOnce(async () => {
    await call("abstain", { ...member, reason: "unsafe_change" });
  });
  await perform({ ...req, diagnosis });
  expect(chosenModel.mock.calls).toEqual([[spec], [spec]]);
});
