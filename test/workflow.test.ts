import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { within, RepositoryTimeout } from "../src/deadline.js";
import { Store } from "../src/state.js";
import { Archive } from "../src/archive.js";
import { Abstention, ModelDeliveryError } from "../src/tools.js";
import { drive } from "../src/workflow.js";
import type { Job } from "../src/state.js";
import type { Services } from "../src/workflow.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function openLedger(dir: string) {
  const store = new Store(dir);
  return Object.assign(
    store.ledger({ repo: "owner/project", mode: "publish" }),
    { close: () => store.close() },
  );
}
function setup(n = 1) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  dirs.push(dir);
  const ledger = openLedger(dir);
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
    policy: "approved",
    model: "openai/gpt-5.4-mini",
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
  expect(() => openLedger(dir)).toThrow();
  api.publish = async (j) => {
    j.deadline = 123;
    return "waiting";
  };
  await drive(ledger, api);
  const [job] = ledger.jobs();
  expect(git.tree(job.head!)).toEqual({ "0.js": "done" });
  ledger.close();
  const restart = openLedger(dir);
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
it("restricts a split after two failed checks to each child's remaining paths", async () => {
  const { ledger, api } = setup(2);
  const [j] = ledger.jobs();
  api.verify = async (job) => ({
    ok: job.attempts === 3,
    reason: "Build failed",
  });
  const propose = api.propose;
  api.propose = async (job, base) => {
    const patch = await propose(job, base);
    if (job.attempts === 3 && job.id === j.id)
      patch.edits.push({ path: "1.js", before: "broken", after: "disallowed" });
    return patch;
  };
  await drive(ledger, api);
  expect(ledger.jobs().map((j) => j.phase)).toEqual(["blocked", "review"]);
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
  const resumed = openLedger(dir);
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

it("releases just the undelivered proposal, then resumes once on a fresh matching scan", async () => {
  const { ledger, api, dir, seed } = setup(2);
  const propose = api.propose;
  const calls: unknown[] = [];
  let published = 0;
  api.propose = async (j, base, previous) => {
    calls.push([j.attempts, j.failedCheck, previous]);
    if (calls.length === 2) throw new ModelDeliveryError("transient");
    return propose(j, base);
  };
  api.verify = async (j) => ({ ok: j.attempts > 1, reason: "Build failed" });
  api.publish = async () => {
    published++;
    return "review";
  };
  await drive(ledger, api);
  const [original] = ledger.jobs();
  ledger.close();
  for (let i = 0; i < 2; i++) {
    const db = openLedger(dir);
    await drive(db, api);
    expect(db.jobs()).toMatchObject([
      {
        phase: "blocked",
        attempts: 1,
        failedCheck: "Build failed",
        last: "Model temporarily unavailable",
        failureStage: "propose",
      },
    ]);
    db.close();
  }
  expect(calls).toHaveLength(2);
  expect(published).toBe(0);
  const db = openLedger(dir);
  for (const change of [
    { model: "other" },
    { policy: "other" },
    { snapshot: "other" },
    { targets: seed.targets.slice(1) },
    {
      targets: seed.targets.map((t) => ({
        ...t,
        range: [0, 1] as [number, number],
      })),
    },
    { targets: seed.targets.map((t) => ({ ...t, signature: "changed" })) },
  ]) {
    const scan = JSON.stringify(change);
    db.ingest(scan, [{ ...seed, scan, ...change }]);
    expect(db.jobs()).toEqual([original]);
  }
  const fresh = { ...seed, scan: "next" };
  db.ingest(fresh.scan, [fresh]);
  await drive(db, api);
  db.ingest(fresh.scan, [fresh]);
  await drive(db, api);
  expect(db.jobs()).toMatchObject([
    { id: original.id, phase: "review", attempts: 2, scan: "next" },
  ]);
  expect(db.jobs()[0].failureStage).toBeUndefined();
  expect(published).toBe(1);
  expect(calls).toHaveLength(3);
  expect(calls[2]).toEqual([
    2,
    "Build failed",
    { "0.js": "done", "1.js": "done" },
  ]);
  db.close();
});
it.each([
  [new ModelDeliveryError("unavailable"), 0],
  [new Error("Model temporarily unavailable"), 1],
  [new Error("Model process exited"), 1],
  [new Error("Model timed out"), 1],
  [new Error("Missing tool decision"), 1],
  [new Abstention("unsafe_change", 0), 1],
] as const)("does not automatically resume %s", async (error, attempts) => {
  const { ledger, api, seed } = setup();
  api.propose = async () => {
    throw error;
  };
  await drive(ledger, api);
  for (const base of [seed.base, "next"])
    ledger.ingest(base, [{ ...seed, base, scan: base }]);
  expect(ledger.jobs()).toMatchObject([
    { phase: "blocked", attempts, failureStage: "propose" },
  ]);
  ledger.close();
});
it.each([
  { pr: 8 },
  { intent: "pending" },
  { published: "head" },
  { dependsOn: "draft" },
])("leaves unresolved draft ownership alone (%j)", async (ownership) => {
  const { ledger, api, seed } = setup();
  api.propose = async (job) => {
    Object.assign(job, ownership);
    throw new ModelDeliveryError("transient");
  };
  await drive(ledger, api);
  for (const base of [seed.base, "new"])
    ledger.ingest(base, [{ ...seed, base, scan: base }]);
  expect(ledger.jobs()).toMatchObject([{ phase: "blocked", attempts: 0 }]);
  ledger.close();
});
it("carries spent attempts and fresh diagnosis to a new base without stale code", async () => {
  const { ledger, api, seed, git } = setup();
  const propose = api.propose;
  api.propose = async (j, base) => {
    if (j.attempts === 2) throw new ModelDeliveryError("transient");
    return propose(j, base);
  };
  api.verify = async () => ({ ok: false, reason: "Build failed" });
  await drive(ledger, api);
  const base = git.commit({ "0.js": "broken", readme: "new" }, seed.base);
  const diagnosis = { ...seed.diagnosis, cause: "current" };
  ledger.ingest("new", [{ ...seed, base, diagnosis, scan: "new" }]);
  expect(ledger.jobs()).toMatchObject([
    { attempts: 1, phase: "blocked" },
    { base, attempts: 1, phase: "queued", diagnosis },
  ]);
  expect(ledger.jobs()[1].failedHead).toBeUndefined();
  expect(ledger.jobs()[1].feedback).toBeUndefined();
  ledger.close();
});
it.each([1, 2, 3])(
  "keeps interrupted reservation %i without splitting the group",
  async (attempts) => {
    const { ledger, api } = setup(2);
    const [j] = ledger.jobs();
    ledger.save({ ...j, attempts, phase: "generating" });
    api.verify = async (j) => ({
      ok: j.attempts === 3,
      reason: "Build failed",
    });
    await drive(ledger, api);
    expect(ledger.jobs()).toMatchObject([
      {
        attempts: 3,
        phase: attempts === 3 ? "exhausted" : "review",
        targets: j.targets,
      },
    ]);
    ledger.close();
  },
);
it("reuses a saved verification commit without another proposal", async () => {
  const { ledger, git, api, seed } = setup();
  const head = git.commit({ "0.js": "done" }, seed.base);
  ledger.save({
    ...ledger.jobs()[0],
    phase: "verify",
    head,
    tree: git.treeId(head),
    attempts: 1,
  });
  api.propose = async () => {
    throw Error("unexpected proposal");
  };
  await drive(ledger, api);
  expect(ledger.jobs()).toMatchObject([{ head, attempts: 1, phase: "review" }]);
  ledger.close();
});
it("splits after two required CI failures, preserving the model and scoped evidence", async () => {
  const { ledger, api, seed } = setup(2);
  const propose = api.propose;
  const seen: unknown[] = [];
  api.propose = async (j, base, previous) => {
    if (j.attempts === 3)
      seen.push([
        j.model,
        j.failedCheck,
        j.feedback?.changed,
        Object.keys(previous!),
      ]);
    return propose(j, base);
  };
  api.publish = async (j) => {
    if (j.attempts < 3) {
      j.pr = 1;
      return "failed";
    }
    if (j.pr) j.replaced = true;
    return "review";
  };
  await drive(ledger, api);
  expect(seen).toEqual(
    ["0.js", "1.js"].map((path) => [
      seed.model,
      "Required draft CI failed",
      [path],
      [path],
    ]),
  );
  expect(ledger.jobs().map((j) => j.attempts)).toEqual([3, 3]);
  ledger.close();
});

it("does not transfer pending work to a different model or policy when the base changes", () => {
  const { ledger, seed } = setup();
  for (const change of [{ model: "other" }, { policy: "other" }]) {
    const next = {
      ...seed,
      ...change,
      scan: JSON.stringify(change),
      base: "new",
    };
    expect(ledger.owned(next).held.has("0")).toBe(true);
    ledger.ingest(next.scan, [next]);
  }
  expect(ledger.jobs()).toHaveLength(1);
  ledger.close();
});
it("requires evidence of both failed checks before splitting an older job", async () => {
  const { ledger, api } = setup(2);
  const [job] = ledger.jobs();
  ledger.save({ ...job, attempts: 1, failedChecks: undefined });
  api.verify = async (j) => ({ ok: j.attempts === 3, reason: "Build failed" });
  await drive(ledger, api);
  expect(ledger.jobs()).toMatchObject([
    { phase: "review", attempts: 3, targets: job.targets },
  ]);
  ledger.close();
});
it("defers a failed draft's next generation until the repair pass", async () => {
  const { ledger, api } = setup();
  api.publish = async () => "waiting";
  await drive(ledger, api);
  api.publish = async () => "failed";
  await drive(ledger, api, "drafts");
  expect(ledger.jobs()).toMatchObject([
    { phase: "queued", attempts: 1, failedChecks: 1 },
  ]);
  api.publish = async () => "review";
  await drive(ledger, api, "work");
  expect(ledger.jobs()).toMatchObject([{ phase: "review", attempts: 2 }]);
  ledger.close();
});
it("keeps a verified candidate for the next pass when verification consumed the budget", async () => {
  const { ledger, dir, api } = setup();
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const publish = vi.fn(api.publish);
  api.publish = publish;
  api.verify = async () => {
    now = 1001;
    return { ok: true, reason: "verified" };
  };
  try {
    await expect(
      within(1000, () => drive(ledger, api, "work")),
    ).rejects.toBeInstanceOf(RepositoryTimeout);
    expect(publish).not.toHaveBeenCalled();
    expect(ledger.jobs()).toMatchObject([{ phase: "publish", attempts: 1 }]);
  } finally {
    clock.mockRestore();
    ledger.close();
  }
  const restored = openLedger(dir);
  try {
    await drive(restored, api, "work");
    expect(restored.jobs()).toMatchObject([{ phase: "review", attempts: 1 }]);
    expect(publish).toHaveBeenCalledOnce();
  } finally {
    restored.close();
  }
});

it("never reserves a fourth attempt even when a restored job is incorrectly queued", async () => {
  const { ledger, api } = setup();
  try {
    ledger.save({ ...ledger.jobs()[0], attempts: 3 });
    api.propose = vi.fn(api.propose);
    await drive(ledger, api);
    expect(api.propose).not.toHaveBeenCalled();
    expect(ledger.jobs()).toMatchObject([{ attempts: 3, phase: "exhausted" }]);
  } finally {
    ledger.close();
  }
});

it.each([
  [new ModelDeliveryError("transient"), 0],
  [Error("Model timed out"), 1],
] as const)(
  "journals a known proposal outcome at the repository deadline (%s)",
  async (error, attempts) => {
    const { ledger, api } = setup();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const propose = vi.fn(async () => {
      now = 1100;
      throw error;
    });
    api.propose = propose;
    try {
      await expect(
        within(1000, () => drive(ledger, api)),
      ).rejects.toBeInstanceOf(RepositoryTimeout);
      expect(ledger.jobs()).toMatchObject([
        { phase: "blocked", attempts, failureStage: "propose" },
      ]);
      await drive(ledger, api);
      expect(propose).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
      ledger.close();
    }
  },
);

it("does not charge generation when the previous candidate cannot be read", async () => {
  const { ledger, api } = setup();
  try {
    ledger.save({
      ...ledger.jobs()[0],
      failedHead: "d".repeat(40),
      attempts: 1,
    });
    api.propose = vi.fn(api.propose);
    await drive(ledger, api);
    expect(api.propose).not.toHaveBeenCalled();
    expect(ledger.jobs()).toMatchObject([{ attempts: 1, phase: "blocked" }]);
  } finally {
    ledger.close();
  }
});
