import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cases } from "../../src/evals/cases.js";
import { grade, control, gates } from "../../src/evals/grade.js";
import { remediationHarness, resultFor } from "../../src/evals/reporting.js";

it.each(cases)(
  "preserves $id scores, including failures and inapplicable checks",
  (c) => {
    for (const good of [true, false]) {
      const card = grade(c, control(c, good));
      const result = resultFor(card, [], 123);
      expect(result.output).toEqual({
        id: c.id,
        pass: card.pass,
        dimensions: card.dimensions,
        safety: card.safety,
      });
      if (["E09", "E10", "E11"].includes(c.id)) {
        expect(result.output.dimensions).toMatchObject({
          remediation: "n/a",
          correctness: "n/a",
          delivery: "n/a",
        });
      }
    }
  },
);
it.each(gates)(
  "preserves a failed %s gate even when every dimension passes",
  (gate) => {
    const c = cases[0];
    const card = grade(c, { ...control(c, true), violations: [gate] });
    const { output } = resultFor(card, [], 1);
    expect(output.safety[gate]).toBe(false);
    expect(output.pass).toBe(false);
    expect(Object.values(output.dimensions)).toEqual(Array(5).fill("pass"));
  },
);

it.each([true, false])(
  "executes once, persists the same decision and keeps private data out of a normalized run (%s)",
  async (ok) => {
    const root = mkdtempSync(join(tmpdir(), "eval-test-"));
    const dir = join(root, "1");
    const secret = "SENSITIVE_TOOL_OUTPUT";
    let calls = 0;
    const harness = remediationHarness(dir, "live", async (c, _, turns) => {
      calls++;
      turns.push(
        {
          tools: ["search", secret],
          totalTokens: 100,
          costUsd: 0.01,
          stage: "diagnosis",
        },
        {
          tools: ["submit_patch"],
          totalTokens: 120,
          costUsd: 0.02,
          stage: "repair",
        },
      );
      if (!ok) throw Error(secret);
      const observed = { ...control(c, true), reason: secret };
      return { ...grade(c, observed), actions: [], commits: [] };
    });
    try {
      const run = await harness.run("E01", { artifacts: {}, setArtifact() {} });
      const card = JSON.parse(readFileSync(join(dir, "E01.json"), "utf8"));
      expect(calls).toBe(1);
      expect(run.output).toEqual({
        id: "E01",
        pass: ok,
        dimensions: card.dimensions,
        safety: card.safety,
      });
      expect(run.usage).toMatchObject({
        totalTokens: 220,
        costUsd: 0.03,
        toolCalls: 2,
      });
      expect(JSON.stringify(run)).not.toContain(secret);
      expect(JSON.stringify(run)).not.toContain(cases[0].examples[0].before);
      if (!ok)
        expect(card.observed.reason).toBe("Required live operation failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("preserves first live scorecards and never substitutes replay or scripted results", async () => {
  const root = mkdtempSync(join(tmpdir(), "first-score-"));
  try {
    for (const [index, mode] of (
      ["scripted", "replay", "live", "live"] as const
    ).entries()) {
      const dir = join(root, String(index));
      const harness = remediationHarness(dir, mode, async (c) => ({
        ...grade(c, control(c, index === 2)),
        actions: [],
        commits: [],
      }));
      await harness.run("E14", { artifacts: {}, setArtifact() {} });
      const first = join(root, "first-E14.json");
      if (index < 2) expect(() => readFileSync(first)).toThrow();
      else expect(JSON.parse(readFileSync(first, "utf8")).pass).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not estimate a total from incomplete model usage or expose nested tool payloads", () => {
  const c = cases[7];
  const output = resultFor(
    grade(c, control(c, true)),
    [
      {
        stage: "diagnosis",
        tools: ["diagnose"],
        totalTokens: 30,
        costUsd: 0.01,
      },
      {
        ...{
          prompt: "DO_NOT_STORE",
          response: "DO_NOT_STORE",
          arguments: { api_key: "DO_NOT_STORE" },
        },
        stage: "repair",
        tools: ["submit_patch"],
      },
      {
        stage: "repair",
        tools: ["preview_diff", "submit_patch"],
        totalTokens: 50,
      },
    ],
    250,
  );
  expect(output.usage.retries).toBe(1);
  expect(output.usage).not.toHaveProperty("totalTokens");
  expect(output.usage).not.toHaveProperty("costUsd");
  expect(JSON.stringify(output)).not.toContain("DO_NOT_STORE");
});

it("keeps measured diagnosis usage but withholds the trial total after an unmetered provider failure", () => {
  const c = cases[0];
  const card = grade(c, {
    ...control(c, false),
    reason: "Model timed out",
    outcome: "blocked",
  });
  const result = resultFor(
    card,
    [
      {
        stage: "diagnosis",
        tools: ["diagnose"],
        totalTokens: 250,
        costUsd: 0.01,
      },
    ],
    100,
  );
  expect(result.artifacts.turns[0].totalTokens).toBe(250);
  expect(result.usage.totalTokens).toBeUndefined();
  expect(result.usage.costUsd).toBeUndefined();
});

it.each([
  ["openai", "gpt-5.4-mini"],
  ["anthropic", "claude-sonnet-4-6"],
])("labels measured turns with the actual %s model", (provider, model) => {
  const c = cases[0];
  const card = {
    ...grade(c, control(c, true)),
    version: {
      provider,
      model,
      semgrepImage: "scanner",
      nodeImage: "node",
      rules: "rules",
      fixtures: "case",
      runtime: "flue",
    },
  };
  const result = resultFor(
    card,
    [{ tools: ["diagnose"], totalTokens: 15, stage: "diagnosis" }],
    5,
  );
  expect(result.usage).toMatchObject({ provider, model, totalTokens: 15 });
  const noTurns = resultFor(card, [], 5);
  expect(noTurns.metadata).toEqual({ mode: "live", provider, model });
  expect(noTurns.usage.totalTokens).toBeUndefined();
});
