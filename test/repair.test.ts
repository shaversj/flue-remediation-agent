import { afterEach, expect, it, vi } from "vitest";
import { createModel } from "../src/model.js";
import { repairer } from "../src/repair.js";
import type { Job } from "../src/state.js";

afterEach(() => {
  vi.restoreAllMocks();
});
const model = createModel({
  file: { MINIMAX_API_KEY: "test-key" },
  env: {},
  protectedValues: ["hidden-value"],
});
const agent = repairer(model, { root: "src/", testRoots: ["src/tests/"] });
const source = "export function show(x){return render(x)}";
const a = {
  path: "src/one.js",
  line: 1,
  end: 1,
  rule: "render",
  signature: "first",
  id: "1",
};
const b = { ...a, path: "src/two.js", signature: "second", id: "2" };
const diagnosis = {
  cause: "Raw output",
  callers: "first caller",
  pattern: "Encode the name",
};
const seed = {
  repo: "org/app",
  component: "web",
  base: "a",
  snapshot: "b",
  scan: "3",
  targets: [a, b],
};
it("keeps identical findings in sibling files together even if the model splits them", async () => {
  vi.spyOn(model, "ask").mockResolvedValue(
    [0, 1].map((index) => ({
      ...diagnosis,
      callers: "caller " + index,
      members: [{ index, quote: "render(x)" }],
    })),
  );
  const files = { [a.path]: source, [b.path]: source };
  const jobs = await agent.diagnose(seed, files);
  expect(jobs).toHaveLength(1);
  expect(jobs[0].targets).toEqual([a, b]);
  expect(jobs[0].diagnosis.callers).toContain("caller 1");
  for (const changed of [
    { ...b, path: "src/lib/two.js" },
    { ...b, path: "src/two.ts" },
    { ...b, rule: "different" },
    { ...b, line: 2, end: 2 },
  ]) {
    expect(
      await agent.diagnose(
        { ...seed, targets: [a, changed] },
        { ...files, [changed.path]: source },
      ),
    ).toHaveLength(2);
  }
  expect(
    await agent.diagnose(seed, {
      ...files,
      [b.path]: source + "\n// other context",
    }),
  ).toHaveLength(2);
});
it("limits previous candidates to approved current targets and never includes protected content", async () => {
  const ask = vi
    .spyOn(model, "ask")
    .mockResolvedValue({ edits: [], rationale: "fix", coverage: "tests" });
  const job: Job = {
    ...seed,
    targets: [a],
    id: "job",
    diagnosis,
    attempts: 2,
    phase: "generating",
    last: "Model temporarily unavailable",
    failedCheck: "Regression tests failed",
  };
  const files = { [a.path]: source, [b.path]: source };
  const prior = {
    [a.path]: "previous fix",
    [b.path]: "sibling fix",
    "src/tests/sample.js": "hidden test",
  };
  await agent.propose(job, files, prior);
  expect(JSON.parse(ask.mock.calls[0][0].failure!).reason).toBe(
    "Regression tests failed",
  );
  expect(ask.mock.calls[0][0].previous).toEqual({ [a.path]: "previous fix" });
  await agent.propose(job, files, { ...prior, [a.path]: "hidden-value" });
  expect(JSON.stringify(ask.mock.calls[1][0])).not.toMatch(
    /sibling fix|hidden test|hidden-value/,
  );
});
