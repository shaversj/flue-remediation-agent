import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { approvals, load } from "../src/config.js";
import { createModel, readDecision } from "../src/model.js";
import { selectModel } from "../src/providers.js";

const fork = vi.hoisted(() => vi.fn());
vi.mock(import("node:child_process"), async (importOriginal) => ({
  ...(await importOriginal()),
  fork,
}));

const keys = {
  MINIMAX_API_KEY: "test-minimax",
  OPENAI_API_KEY: "test-openai",
  ANTHROPIC_API_KEY: "test-anthropic",
  GH_PUBLISH_TOKEN: "test-github",
};
it.each([
  ["minimax/MiniMax-M4", "MINIMAX_API_KEY"],
  ["openai/gpt-5.4-mini", "OPENAI_API_KEY"],
  ["anthropic/claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
] as const)(
  "isolates credentials for %s and keeps other providers' keys out of source",
  async (spec, keyName) => {
    const selected = createModel({
      file: { ...keys, FLUE_MODEL: spec },
      env: {},
      protectedValues: [keys.GH_PUBLISH_TOKEN],
    });
    expect(selected.selection.specifier).toBe(spec);
    expect(JSON.stringify(selected)).not.toMatch(
      /test-minimax|test-openai|test-anthropic/,
    );
    const child = new EventEmitter();
    const send = vi.fn(() =>
      child.emit("message", {
        result: { abstention: "unsafe_change", index: 0, quote: "ok" },
      }),
    );
    fork.mockReturnValueOnce(Object.assign(child, { send, kill: vi.fn() }));
    const input = {
      files: { "src/ok.js": "ok" },
      testRoots: [],
      targets: [
        { path: "src/ok.js", line: 1, end: 1, rule: "test", signature: "hit" },
      ],
    };
    await expect(selected.ask(input)).rejects.toThrow("Insufficient evidence");
    expect(send).toHaveBeenCalledWith(input);
    const [entry, , { cwd, env, timeout }] = fork.mock.lastCall!;
    expect(timeout).toBe(180000);
    // Vitest runs the parent from TypeScript. Node needs the compiled child.
    expect(entry).toBe(join(process.cwd(), "dist/src/agents/repair.js"));
    expect(env).toEqual({
      HOME: cwd,
      PATH: process.env.PATH,
      FLUE_MODEL: spec,
      [keyName]: keys[keyName],
    });
    expect(
      selected.source(
        {
          "src/test.js": keys.MINIMAX_API_KEY,
          "src/query.js": keys.OPENAI_API_KEY,
          "src/render.js": keys.ANTHROPIC_API_KEY,
          "src/tokenized.js": keys.GH_PUBLISH_TOKEN,
          "src/ok.js": "ok",
        },
        ["src/"],
      ),
    ).toEqual({ "src/ok.js": "ok" });
    fork.mockClear();
    await expect(
      selected.ask({ ...input, failure: keys.ANTHROPIC_API_KEY }),
    ).rejects.toThrow("Missing approved model input");
    expect(fork).not.toHaveBeenCalled();
  },
);
it("stops the child and hides diagnostics if IPC fails", async () => {
  const model = createModel({ file: keys, env: {} });
  const child = new EventEmitter();
  const kill = vi.fn();
  fork.mockReturnValueOnce(
    Object.assign(child, {
      kill,
      send: () => child.emit("error", Error(keys.MINIMAX_API_KEY)),
    }),
  );
  await expect(
    model.ask({ files: {}, testRoots: [], targets: [] }),
  ).rejects.toThrow(/^Model unavailable$/);
  expect(kill).toHaveBeenCalledOnce();
});
it("only accepts a separate, well-formed failure envelope from the child", () => {
  const req = { files: {}, testRoots: [], targets: [] };
  const failure = "transient";
  expect(() => readDecision({ failure, turns: [] }, req, [])).toThrow(
    "Model temporarily unavailable",
  );
  for (const message of [
    { result: { failure } },
    { failure, turns: [], result: {} },
    { failure, turns: [], error: "Model unavailable" },
    { failure: "private", turns: [] },
    { failure, turns: [{}] },
    { failure, turns: [{ stage: "diagnosis", tools: ["diagnose"] }] },
    { failure, turns: [{ stage: "repair", tools: ["submit_patch"] }] },
    { failure, turns: [{ stage: "repair", tools: [] }] },
    { failure },
  ]) {
    expect(() => readDecision(message, req, [])).toThrow(
      "Unexpected tool response",
    );
  }
});
it("requires source approval and a matching key only when the worker uses a model", () => {
  const root = process.cwd();
  const config = JSON.parse(readFileSync("docs/worker.example.json", "utf8"));
  // Simulate a worker configured before the provider list was introduced.
  delete config.approvedProviders;
  const dir = mkdtempSync(join(tmpdir(), "provider-test-"));
  try {
    process.chdir(dir);
    vi.stubEnv("REMEDIATION_CONFIG", "worker.json");
    vi.stubEnv("SEMGREP_APP_TOKEN", "test-scanner");
    vi.stubEnv("FLUE_MODEL", undefined);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    writeFileSync(
      ".env",
      "FLUE_MODEL=openai/gpt-4.1\nMINIMAX_API_KEY=test-minimax\n",
    );
    writeFileSync("worker.json", JSON.stringify(config));
    expect(load().model).toBeUndefined();
    config.mode = "verify";
    writeFileSync("worker.json", JSON.stringify(config));
    expect(() => load()).toThrow("Source processing unavailable");
    config.sourceApproved = true;
    config.checksApproved = true;
    writeFileSync("worker.json", JSON.stringify(config));
    vi.stubEnv("OPENAI_API_KEY", "test-openai");
    expect(() => load()).toThrow("Model provider not approved");
    vi.stubEnv("FLUE_MODEL", "minimax/MiniMax-M4");
    vi.stubEnv("MINIMAX_API_KEY", "test-minimax");
    expect(load().model?.selection.specifier).toBe("minimax/MiniMax-M4");
    vi.stubEnv("FLUE_MODEL", undefined);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    config.approvedProviders = ["minimax", "openai"];
    writeFileSync("worker.json", JSON.stringify(config));
    expect(() => load()).toThrow("Missing OPENAI_API_KEY");
    vi.stubEnv("OPENAI_API_KEY", "test-openai");
    expect(load().model?.selection.specifier).toBe("openai/gpt-4.1");
  } finally {
    vi.unstubAllEnvs();
    process.chdir(root);
    rmSync(dir, { recursive: true, force: true });
  }
});
it("keeps the original default and permits an explicit process override of file settings", () => {
  expect(createModel({ file: keys, env: {} }).selection.specifier).toBe(
    "minimax/MiniMax-M4",
  );
  const selected = createModel({
    file: { ...keys, FLUE_MODEL: "anthropic/claude-sonnet-4-6" },
    env: {
      FLUE_MODEL: "  openai/gpt-5.4-mini  ",
      OPENAI_API_KEY: "runtime-key",
    },
  });
  expect(selected.selection.specifier).toBe("openai/gpt-5.4-mini");
  expect(
    selected.source({ "src/a.js": "runtime-key", "src/b.js": "test-openai" }, [
      "src/",
    ]),
  ).toEqual({});
});
it.each([undefined, "", "  \t "])(
  "skips blank model settings (%j) consistently",
  (value) => {
    const env = { FLUE_MODEL: value };
    expect(selectModel(value).specifier).toBe("minimax/MiniMax-M4");
    expect(
      createModel({ file: { ...keys, FLUE_MODEL: value }, env }).selection,
    ).toEqual(selectModel(value));
    const file = { ...keys, FLUE_MODEL: "  anthropic/claude-sonnet-4-6  " };
    expect(createModel({ file, env }).selection.specifier).toBe(
      "anthropic/claude-sonnet-4-6",
    );
  },
);

it("accepts a catalog model ID as a GitHub Actions input", () => {
  const workflow = parse(readFileSync(".github/workflows/evals.yml", "utf8"));
  expect(workflow.on.workflow_dispatch.inputs.model.type).toBe("string");
});

it.each([
  ["minimax", minimaxProvider],
  ["openai", openaiProvider],
  ["anthropic", anthropicProvider],
] as const)(
  "accepts every model in the pinned %s catalog",
  (provider, create) => {
    const models = create().getModels();
    expect(models.length).toBeGreaterThan(0);
    for (const { id } of models) {
      const specifier = provider + "/" + id;
      expect(selectModel(specifier)).toMatchObject({ provider, id, specifier });
    }
  },
);
it("never replaces an invalid override with a valid file or default model", () => {
  const file = { ...keys, FLUE_MODEL: "anthropic/claude-sonnet-4-6" };
  expect(() => createModel({ file, env: { FLUE_MODEL: "invalid" } })).toThrow(
    /^Unsupported FLUE_MODEL$/,
  );
});
it.each([
  "invalid",
  "__proto__/gpt-4.1",
  "constructor/test",
  "openai/claude-sonnet-4-6",
  "openai/",
  "minimax/fake/secret",
  "https://untrusted.example",
])("rejects unregistered model %s", (spec) => {
  expect(() => selectModel(spec)).toThrow("Unsupported FLUE_MODEL");
});
it("stops when the selected key is missing, without falling back to another provider", () => {
  expect(() =>
    createModel({
      file: { MINIMAX_API_KEY: "private" },
      env: { FLUE_MODEL: "openai/gpt-5.4-mini" },
    }),
  ).toThrow("Missing OPENAI_API_KEY");
});
it("requires separate approval for the configured offline checks before using a model", () => {
  const config = JSON.parse(readFileSync("docs/worker.example.json", "utf8"));
  expect(() =>
    approvals({
      ...config,
      mode: "verify",
      sourceApproved: true,
      checksApproved: false,
    }),
  ).toThrow("Checks not approved");
});
it("filters the key selected for a running client even after environment rotation", () => {
  const env = { MINIMAX_API_KEY: "original-value" };
  const model = createModel({ file: {}, env });
  env.MINIMAX_API_KEY = "updated-value";
  expect(model.source({ "src/a.js": "original-value" }, ["src/"])).toEqual({});
});
