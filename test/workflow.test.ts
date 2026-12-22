import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Ledger } from "../src/state.js";
import { Archive } from "../src/archive.js";
import { drive } from "../src/workflow.js";
import type { Job } from "../src/state.js";
import type { Services } from "../src/workflow.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function setup(n = 1) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  dirs.push(dir);
  const ledger = new Ledger(dir);
  const git = new Archive(dir);
  const targets = Array.from({ length: n }, (_, i) => ({
    id: String(i),
    rule: "rule",
    path: i + ".js",
    line: 1,
    end: 1,
    signature: "h" + i,
  }));
  const files = Object.fromEntries(targets.map((t) => [t.path, "broken"]));
  const base = git.commit(files);
  const seed = {
    repo: "owner/project",
    scan: "scan",
    component: "a",
    base,
    snapshot: "pinned",
    targets,
    diagnosis: { cause: "sql", callers: "lookup", pattern: "bind" },
  };
  ledger.ingest("scan", [seed]);
  const api: Services = {
    git,
    async current() {
      return true;
    },
    async propose(job) {
      return {
        edits: job.targets.map((t) => ({
          path: t.path,
          before: "broken",
          after: "done",
        })),
        coverage: "no tests",
        rationale: "bind",
      };
    },
    testRoots: [],
    async verify() {
      return { ok: true, reason: "passed" };
    },
    async publish() {
      return "review";
    },
  };
  return { ledger, git, dir, seed, api };
}
it("persists an immutable patch, and replay costs nothing", async () => {
  const { ledger, git, dir, seed, api } = setup();
  expect(() => new Ledger(dir)).toThrow();
  api.publish = async (j) => {
    j.deadline = 123;
    return "waiting";
  };
  await drive(ledger, api);
  const [job] = ledger.jobs();
  expect(git.tree(job.head!)).toEqual({ "0.js": "done" });
  ledger.close();
  const restart = new Ledger(dir);
  restart.ingest("again", [seed]);
  api.propose = async () => {
    throw Error("unexpected regeneration");
  };
  api.publish = async (j) => (j.deadline === 123 ? "review" : "blocked");
  await drive(restart, api);
  expect(restart.jobs()).toMatchObject([
    { phase: "review", attempts: 1, head: job.head },
  ]);
  restart.close();
});
it("shares the budget across failed checks and draft CI", async () => {
  const { ledger, api } = setup();
  api.publish = async () => "failed";
  api.verify = async (j) => ({
    ok: j.attempts === 2,
    reason: j.attempts === 1 ? "Regression tests failed" : "Build failed",
  });
  await drive(ledger, api);
  expect(ledger.jobs()).toMatchObject([
    { phase: "exhausted", attempts: 3, last: "Build failed" },
  ]);
  ledger.close();
});
it("splits independent failures on a clean base and preserves both budgets", async () => {
  const { ledger, api, git } = setup(8);
  api.verify = async (job: Job) => ({
    ok: !job.targets.some((t) => t.id === "7"),
    unresolved: ["7.js"],
    reason: "remaining",
  });
  await drive(ledger, api);
  const passed = ledger.jobs().find((j) => j.phase === "review")!;
  expect(passed.targets).toHaveLength(7);
  expect(git.tree(passed.head!)["7.js"]).toBe("broken");
  expect(ledger.jobs().map((j) => [j.phase, j.attempts])).toEqual([
    ["review", 3],
    ["exhausted", 3],
  ]);
  ledger.close();
});
it("a lost generation spends one slot", async () => {
  const { ledger, api } = setup();
  const [j] = ledger.jobs();
  j.phase = "generating";
  j.attempts = 1;
  ledger.save(j);
  await drive(ledger, api);
  expect(ledger.jobs()).toMatchObject([{ phase: "review", attempts: 2 }]);
  ledger.close();
});
it("restricts a recovered split to each child's remaining paths", async () => {
  const { ledger, api } = setup(2);
  const [j] = ledger.jobs();
  j.phase = "generating";
  j.attempts = 2;
  ledger.save(j);
  const propose = api.propose;
  api.propose = async (job, base) => {
    const patch = await propose(job, base);
    if (job.id === j.id)
      patch.edits.push({ path: "1.js", before: "broken", after: "disallowed" });
    return patch;
  };
  await drive(ledger, api);
  expect(ledger.jobs()[0].phase).toBe("blocked");
  ledger.close();
});
it("resumes independent work without spending another attempt on pending CI", async () => {
  const { ledger, api, seed, dir } = setup();
  api.publish = async (j) => {
    j.deadline = 123;
    return "waiting";
  };
  await drive(ledger, api);
  ledger.close();
  const resumed = new Ledger(dir);
  resumed.ingest("late", [
    { ...seed, scan: "late", targets: [{ ...seed.targets[0], id: "later" }] },
  ]);
  api.publish = async (j) => (j.scan === "late" ? "review" : "waiting");
  await drive(resumed, api);
  expect(resumed.jobs()).toMatchObject([
    { phase: "waiting", deadline: 123, attempts: 1 },
    { phase: "review", attempts: 1 },
  ]);
  resumed.close();
});
it("carries remaining attempts to a newly scanned base for stale unpublished work", async () => {
  const { ledger, git, seed, api } = setup();
  const [job] = ledger.jobs();
  job.phase = "blocked";
  job.last = "Stale base, issue or policy";
  job.attempts = 2;
  ledger.save(job);
  const base = git.commit({ "0.js": "broken", note: "new commit" }, seed.base);
  ledger.ingest("fresh", [{ ...seed, base, scan: "fresh" }]);
  await drive(ledger, api);
  expect(ledger.jobs().filter((j) => j.phase === "review")).toMatchObject([
    { attempts: 3, base },
  ]);
  ledger.close();
});
it("stops an overlapping split child if the draft cannot be replaced", async () => {
  const { ledger, api } = setup(2);
  api.publish = async (j) => {
    j.pr = 1;
    return "failed";
  };
  api.verify = async (j) => ({
    ok: j.attempts < 3,
    reason: "Regression tests failed",
  });
  await drive(ledger, api);
  expect(ledger.jobs().map((j) => j.phase)).toEqual(["exhausted", "blocked"]);
  ledger.close();
});
it("preserves work during temporary eligibility outages without allocating attempts", async () => {
  const { ledger, api } = setup();
  api.current = async () => {
    throw Error("provider unavailable");
  };
  await drive(ledger, api);
  expect(ledger.jobs()).toMatchObject([{ phase: "queued", attempts: 0 }]);
  api.current = async () => true;
  await drive(ledger, api);
  expect(ledger.jobs()).toMatchObject([{ phase: "review", attempts: 1 }]);
  ledger.close();
});
it("passes only scoped failure evidence to split retries", async () => {
  const { ledger, api } = setup(2);
  const propose = api.propose;
  const feedback: unknown[] = [];
  api.propose = async (job, base) => {
    if (job.attempts === 3) feedback.push(job.feedback);
    return propose(job, base);
  };
  api.verify = async (j) => ({
    ok: j.attempts === 3,
    reason: "remaining match",
    unresolved: ["1.js"],
    newMatch: true,
  });
  await drive(ledger, api);
  expect(feedback).toEqual([
    { changed: ["0.js"], unresolved: [], newMatch: true, rationale: "bind" },
    {
      changed: ["1.js"],
      unresolved: ["1.js"],
      newMatch: true,
      rationale: "bind",
    },
  ]);
  ledger.close();
});

it.each([
  ["propose", "Unsafe patch coverage", "Unsafe patch coverage"],
  ["propose", "opaque provider details", "Patch generation failed"],
  ["validate", "wrong", "Change needs one exact anchor"],
  ["commit", "Git operation failed", "Git operation failed"],
])(
  "records the failing patch stage %s without raw error text (%s)",
  async (stage, input, expected) => {
    const { ledger, api, git } = setup();
    if (stage === "propose")
      api.propose = async () => {
        throw Error(input);
      };
    if (stage === "validate")
      api.propose = async () => ({
        edits: [{ path: "0.js", before: input, after: "done" }],
        rationale: "bind",
        coverage: "no tests",
      });
    if (stage === "commit")
      git.commit = () => {
        throw Error(input);
      };
    try {
      await drive(ledger, api);
      expect(ledger.jobs()).toMatchObject([
        { phase: "blocked", failureStage: stage, attempts: 1, last: expected },
      ]);
      expect(JSON.stringify(ledger.jobs())).not.toContain(
        "opaque provider details",
      );
    } finally {
      ledger.close();
    }
  },
);

it("gives each split retry its own previous candidate while applying changes to the clean base", async () => {
  const { ledger, api } = setup(2);
  const next = api.propose;
  const observed: unknown[] = [];
  api.propose = async (j, base, previous) => {
    if (j.attempts === 3) observed.push([base[j.targets[0].path], previous]);
    return next(j, base);
  };
  api.verify = async (j) => ({
    ok: j.attempts === 3,
    reason: "Regression tests failed",
    unresolved: ["1.js"],
  });
  try {
    await drive(ledger, api);
    expect(observed).toEqual([
      ["broken", { "0.js": "done" }],
      ["broken", { "1.js": "done" }],
    ]);
    expect(ledger.jobs().map((j) => j.attempts)).toEqual([3, 3]);
  } finally {
    ledger.close();
  }
});
