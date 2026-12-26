import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi, onTestFinished } from "vitest";
import { Archive } from "../src/archive.js";
import * as config from "../src/config.js";
import * as gh from "../src/github.js";
import * as intake from "../src/intake.js";
import { createModel, readDecision } from "../src/model.js";
import * as rules from "../src/rules.js";
import * as semgrep from "../src/semgrep.js";
import { Ledger, Store, directory } from "../src/state.js";
import * as verify from "../src/verify.js";
import { ModelDeliveryError } from "../src/tools.js";
import { run, policyDigest } from "../src/worker.js";

function mockApp(c: config.Config) {
  vi.spyOn(config, "readConfig").mockReturnValue(c);
  vi.spyOn(config, "appFor").mockResolvedValue({
    bot: c.bot,
    actions: false,
    missing: { inspect: [], verify: [], publish: [] },
    access: async () => ({ reader: async () => "reader" }),
  });
}
function openLedger(c: config.Config) {
  const store = new Store();
  return Object.assign(store.ledger(c), { close: () => store.close() });
}
it("blocks a queued job before sending source when the configured model changes", async () => {
  const root = process.cwd(),
    mask = process.umask();
  const dir = mkdtempSync(join(tmpdir(), "worker-resume-"));
  const c = config.settings.parse({
    ...JSON.parse(readFileSync("docs/worker.example.json", "utf8")),
    mode: "verify",
    sourceApproved: true,
    checksApproved: true,
    approvedProviders: ["minimax", "openai"],
  });
  const model = createModel({
    file: { MINIMAX_API_KEY: "model-key" },
    env: {},
  });
  try {
    process.chdir(dir);
    vi.spyOn(console, "log").mockImplementation(() => {});
    mockApp(c);
    vi.spyOn(config, "load").mockReturnValue({
      config: c,
      model,
      token: "test",
      api: "test",
    });
    vi.spyOn(intake, "client").mockReturnValue({
      scans: async () => [],
      issues: async () => [],
    });
    const base = vi.fn(async () => "same");
    vi.spyOn(gh, "github").mockReturnValue({ base, publish: vi.fn() });
    const ask = vi.spyOn(model, "ask");
    const ledger = openLedger(c);
    try {
      ledger.ingest("previous", [
        {
          repo: c.repo,
          base: "same",
          scan: "previous",
          snapshot: "pinned",
          component: c.components[0].name,
          policy: policyDigest(c),
          model: "openai/gpt-5.4-mini",
          targets: [
            {
              id: "id",
              path: "src/app.js",
              line: 1,
              end: 1,
              rule: "test",
              signature: "sig",
            },
          ],
          diagnosis: { cause: "cause", pattern: "pattern", callers: "callers" },
        },
      ]);
    } finally {
      ledger.close();
    }
    await run();
    expect(ask).not.toHaveBeenCalled();
    expect(base).not.toHaveBeenCalled();
    const saved = openLedger(c);
    try {
      expect(saved.jobs()).toMatchObject([
        { phase: "blocked", attempts: 0, last: "Stale base, issue or policy" },
      ]);
    } finally {
      saved.close();
    }
  } finally {
    process.chdir(root);
    process.umask(mask);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  }
});
function scanFixture({
  multiple = false,
  mode = "verify",
  protectedSibling = false,
}: {
  multiple?: boolean;
  mode?: "verify" | "inspect";
  protectedSibling?: boolean;
} = {}) {
  const root = process.cwd(),
    mask = process.umask();
  const dir = mkdtempSync(join(tmpdir(), "worker-"));
  const c = config.settings.parse({
    ...JSON.parse(readFileSync("docs/worker.example.json", "utf8")),
    mode,
    sourceApproved: mode === "verify",
    checksApproved: mode === "verify",
    approvedProviders: ["minimax", "openai"],
  });
  onTestFinished(() => {
    process.chdir(root);
    process.umask(mask);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  if (multiple)
    c.components.push({ ...c.components[0], name: "other", root: "other/" });
  process.chdir(dir);
  const git = new Archive(directory(c));
  const target = {
    path: "src/query.js",
    line: 1,
    end: 1,
    rule: "example.sql",
    signature: "one",
  };
  const hits = [target];
  if (multiple)
    hits.push({ ...target, path: "other/query.js", signature: "other" });
  if (protectedSibling)
    hits.push({ ...target, path: "src/bound.js", signature: "bound" });
  const source = (path: string) =>
    path === "src/bound.js" ? "boundQuery()" : "unsafe()";
  const base = git.commit({
    ...Object.fromEntries(hits.map((h) => [h.path, source(h.path)])),
    "src/private.js": 'const password="synthetic_secret"',
  });
  const issues = [...hits.map((h) => h.path), "src/private.js"].map(
    (filePath, n) => ({
      id: "finding" + n,
      status: "ISSUE_STATUS_OPEN",
      ref: c.branch,
      repository: { name: c.repo, id: c.project },
      issueType: "ISSUE_TYPE_SAST",
      triageState: "FINDING_TRIAGE_STATE_UNTRIAGED",
      lastSeenScan: { id: "8" },
      rulePath: target.rule,
      filePath,
      line: 1,
      endLine: 1,
      codeSnippet: source(filePath),
    }),
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
  const model = createModel({
    file: {
      FLUE_MODEL: "openai/gpt-5.4-mini",
      OPENAI_API_KEY: "model-key",
    },
    env: {},
  });
  mockApp(c);
  vi.spyOn(config, "load").mockReturnValue({
    config: c,
    token: "pro-token",
    api: "read-api",
    model: mode === "inspect" ? undefined : model,
  });
  vi.spyOn(Archive.prototype, "fetch").mockImplementation(() => {});
  const publish = vi.fn();
  vi.spyOn(gh, "github").mockReturnValue({ base: async () => base, publish });
  let scanId = "8",
    revision = base;
  const getIssues = vi.fn(async () => issues);
  vi.spyOn(intake, "client").mockReturnValue({
    issues: getIssues,
    scans: async () => [
      {
        id: scanId,
        deploymentId: c.deployment,
        projectId: c.project,
        branchId: c.branchId,
        commit: revision,
        status: "SCAN_STATUS_COMPLETED",
        completeTime: "2026-01-01T00:00:00Z",
        enabledProducts: ["PRODUCT_SAST"],
        isFullScan: false,
      },
    ],
  });
  vi.spyOn(rules, "snapshot").mockReturnValue({
    ...rules.selectPacks([target.path]),
    digest: "pinned",
    rules: [
      {
        id: target.rule,
        metadata: { category: "security", subcategory: ["vuln"] },
      },
    ],
  });
  const scan = vi
    .spyOn(semgrep, "scan")
    .mockImplementation(async (files) =>
      hits.filter((hit) => files[hit.path] === source(hit.path)),
    );
  const ask = vi.spyOn(model, "ask").mockImplementation(async (request) => {
    const path = request.targets[0].path;
    expect(Object.keys(request.files).sort()).toEqual(
      protectedSibling ? ["src/bound.js", "src/query.js"] : [path],
    );
    return request.diagnosis
      ? {
          edits: [{ path, before: "unsafe()", after: "safe()" }],
          rationale: "use parameter binding",
          coverage: "existing regression test",
        }
      : [
          {
            cause: "unsafe query",
            pattern: "bind",
            callers: "lookup",
            members: [{ index: 0, quote: "unsafe()" }],
          },
        ];
  });
  if (protectedSibling)
    ask.mockImplementationOnce(async (req) =>
      readDecision(
        {
          result: {
            abstention: "already_protected",
            index: 1,
            quote: "boundQuery()",
          },
        },
        req,
        [],
      ),
    );
  const checks = vi
    .spyOn(verify, "runChecks")
    .mockResolvedValue({ ok: true, reason: "tested" });
  return {
    ask,
    scan,
    getIssues,
    checks,
    base,
    publish,
    c,
    advance(id: string, commit = base) {
      scanId = id;
      revision = commit;
      for (const issue of issues) issue.lastSeenScan.id = id;
    },
  };
}
it("picks up a completed scan and verifies one repair automatically without a publisher", async () => {
  const { ask, scan, getIssues, checks, base, publish, c, advance } =
    scanFixture();
  await run();
  await run();
  getIssues.mockClear();
  advance("9", "e".repeat(40));
  await run();
  expect(getIssues).not.toHaveBeenCalled();
  advance("10");
  getIssues.mockResolvedValue([]);
  await run();
  const saved = openLedger(c);
  try {
    expect(saved.jobs()).toMatchObject([
      { phase: "verified", attempts: 1, base, model: "openai/gpt-5.4-mini" },
    ]);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(saved.jobs())).not.toContain("model-key");
    expect(scan).toHaveBeenCalledTimes(2);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  } finally {
    saved.close();
  }
});
it("skips only the cited finding and verifies its actionable sibling once across restart", async () => {
  const { c, checks, publish } = scanFixture({ protectedSibling: true });
  expect(await run()).toBe(true);
  expect(await run()).toBe(true);
  const saved = openLedger(c);
  try {
    expect(saved.skipped("8")).toEqual([
      { id: "finding2", reason: "Source unavailable for model" },
      { id: "finding1", reason: "Diagnosis declined (already_protected)" },
    ]);
    expect(saved.jobs()).toMatchObject([
      {
        phase: "verified",
        attempts: 1,
        targets: [{ id: "finding0" }],
        changed: ["src/query.js"],
      },
    ]);
    expect(checks).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    saved.close();
  }
});
it("keeps a confirmed abstention separate from a subsequent diagnosis outage", async () => {
  const { ask, c } = scanFixture({ protectedSibling: true });
  ask.mockRejectedValueOnce(new ModelDeliveryError("transient"));
  await expect(run()).rejects.toThrow("Intake blocked");
  const saved = openLedger(c);
  try {
    expect(saved.skipped("8")).toEqual(
      expect.arrayContaining([
        { id: "finding1", reason: "Diagnosis declined (already_protected)" },
        { id: "finding0", reason: "Model temporarily unavailable" },
      ]),
    );
    expect(saved.jobs()).toEqual([]);
  } finally {
    saved.close();
  }
});
it.each([true, false])(
  "records failed diagnoses once and completes any healthy work (mixed=%s)",
  async (mixed) => {
    const { ask, checks, publish, c, advance } = scanFixture({
      multiple: mixed,
    });
    const ingest = vi.spyOn(Ledger.prototype, "ingest");
    ask.mockRejectedValueOnce(new ModelDeliveryError("transient"));
    await expect(run()).rejects.toThrow("Intake blocked");
    await run();
    expect(ask).toHaveBeenCalledTimes(mixed ? 3 : 1);
    expect(ingest).toHaveBeenCalledOnce();
    expect(ingest.mock.calls[0][2]).toContainEqual({
      id: "finding0",
      reason: "Model temporarily unavailable",
    });
    expect(checks).toHaveBeenCalledTimes(mixed ? 1 : 0);
    advance("9");
    await run();
    expect(checks).toHaveBeenCalledTimes(mixed ? 2 : 1);
    const saved = openLedger(c);
    try {
      expect(saved.seen("8")).toBe(true);
      expect(saved.jobs().every((j) => j.phase === "verified")).toBe(true);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      saved.close();
    }
  },
);
it("requires a newly reproduced scan before resuming a transient proposal with the original diagnosis", async () => {
  const { ask, checks, advance, c } = scanFixture();
  const normal = ask.getMockImplementation()!;
  ask
    .mockImplementationOnce(normal)
    .mockRejectedValueOnce(new ModelDeliveryError("transient"));
  await run();
  await run();
  expect(ask).toHaveBeenCalledTimes(2);
  expect(checks).not.toHaveBeenCalled();
  advance("9");
  await run();
  await run();
  expect(ask).toHaveBeenCalledTimes(3);
  expect(ask.mock.calls[2][0].diagnosis).toEqual(
    ask.mock.calls[1][0].diagnosis,
  );
  const saved = openLedger(c);
  try {
    expect(saved.jobs()).toMatchObject([
      { phase: "verified", attempts: 1, scan: "9" },
    ]);
  } finally {
    saved.close();
  }
});
it("keeps inspect free of model and publication calls", async () => {
  const { ask, scan, publish } = scanFixture({ mode: "inspect" });
  await run();
  expect(scan).toHaveBeenCalledOnce();
  expect(ask).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it("uses only this repository and mode's scan association report", async () => {
  const { c, ask, advance } = scanFixture({ mode: "inspect" });
  c.components = [];
  for (const dir of [
    ".state",
    directory({ ...c, mode: "verify" }),
    directory({ ...c, repo: "another/service" }),
  ]) {
    mkdirSync(join(dir, "reports"), { recursive: true });
    writeFileSync(join(dir, "reports/8.json"), "invalid report");
  }
  expect(await run()).toBe(true);
  advance("9");
  mkdirSync(join(directory(c), "reports"), { recursive: true });
  writeFileSync(join(directory(c), "reports/9.json"), "invalid report");
  await expect(run()).rejects.toThrow("Intake blocked");
  const db = openLedger(c);
  try {
    expect(db.seen("8")).toBe(true);
    expect(db.seen("9")).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it.each(["different/repo", "example/service"])(
  "never runs a stored publishing policy for %s when an inspection file is explicitly selected",
  async (repo) => {
    const { c } = scanFixture({ mode: "inspect" });
    const store = new Store();
    try {
      store.configure({
        ...c,
        repo,
        mode: "publish",
        sourceApproved: true,
        checksApproved: true,
        protectedHandoff: true,
        isolatedCI: true,
      });
    } finally {
      store.close();
    }
    vi.stubEnv("REMEDIATION_CONFIG", "explicit.json");
    try {
      await expect(run()).rejects.toThrow();
      expect(config.appFor).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
it("keeps the manual bootstrap unscheduled even if a file was copied from an enabled worker", async () => {
  const { c } = scanFixture({ mode: "inspect" });
  c.scheduled = true;
  await run();
  const store = new Store();
  try {
    expect(store.repositoryIds(true)).toEqual([]);
  } finally {
    store.close();
  }
});

it("keeps completed diagnosis groups if the next component uses the remaining time", async () => {
  const { ask, c } = scanFixture({ multiple: true });
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const normal = ask.getMockImplementation()!;
  ask.mockImplementationOnce(normal).mockImplementationOnce(async () => {
    now = c.runMinutes * 60000 + 10;
    throw Error("Model timed out");
  });
  await expect(run()).rejects.toThrow();
  const first = openLedger(c);
  try {
    expect(first.seen("8")).toBe(false);
    expect(first.jobs()).toMatchObject([
      { component: "service", phase: "queued" },
    ]);
  } finally {
    first.close();
  }
  await run();
  const resumed = openLedger(c);
  try {
    expect(resumed.skipped("8")?.map((s) => s.id)).toEqual(["finding2"]);
    expect(resumed.jobs().map((j) => j.phase)).toEqual([
      "verified",
      "verified",
    ]);
    expect(
      ask.mock.calls.filter(
        ([r]) => !r.diagnosis && r.targets[0].path === "src/query.js",
      ),
    ).toHaveLength(1);
  } finally {
    resumed.close();
  }
});
