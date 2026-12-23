import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { Archive } from "../src/archive.js";
import * as config from "../src/config.js";
import { semgrepImage } from "../src/container.js";
import * as gh from "../src/github.js";
import * as intake from "../src/intake.js";
import { createModel } from "../src/model.js";
import * as rules from "../src/rules.js";
import * as semgrep from "../src/semgrep.js";
import { Ledger } from "../src/state.js";
import * as verify from "../src/verify.js";
import { run } from "../src/worker.js";

it("blocks a queued job before sending source when the configured model changes", async () => {
  const root = process.cwd(),
    mask = process.umask();
  const dir = mkdtempSync(join(tmpdir(), "worker-resume-"));
  const c = config.settings.parse({
    ...JSON.parse(readFileSync("docs/worker.example.json", "utf8")),
    mode: "verify",
    sourceApproved: true,
    approvedProviders: ["minimax", "openai"],
  });
  const scoped = ".state/" + rules.digest(c.repo).slice(0, 16) + "/verify";
  const model = createModel({
    file: { MINIMAX_API_KEY: "model-key" },
    env: {},
  });
  try {
    process.chdir(dir);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(config, "load").mockReturnValue({
      config: c,
      model,
      token: "test",
      api: "test",
      reader: "reader",
      writer: undefined,
    });
    vi.spyOn(intake, "client").mockReturnValue({
      scans: async () => [],
      issues: async () => [],
    });
    const base = vi.fn(async () => "same");
    vi.spyOn(gh, "github").mockReturnValue({ base, publish: vi.fn() });
    const ask = vi.spyOn(model, "ask");
    const ledger = new Ledger(scoped);
    try {
      ledger.ingest("previous", [
        {
          repo: c.repo,
          base: "same",
          scan: "previous",
          snapshot: "pinned",
          component: c.components[0].name,
          policy: rules.digest(JSON.stringify([c, semgrepImage])),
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
    const saved = new Ledger(scoped);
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
it("picks up a completed scan and verifies one repair automatically without a publisher", async () => {
  const root = process.cwd(),
    mask = process.umask();
  const dir = mkdtempSync(join(tmpdir(), "worker-"));
  const c = config.settings.parse({
    ...JSON.parse(readFileSync("docs/worker.example.json", "utf8")),
    mode: "verify",
    sourceApproved: true,
    approvedProviders: ["minimax", "openai"],
  });
  const scoped = ".state/" + rules.digest(c.repo).slice(0, 16) + "/verify";
  try {
    process.chdir(dir);
    const ledger = new Ledger(scoped);
    const git = new Archive(scoped);
    const target = {
      path: "src/query.js",
      line: 1,
      end: 1,
      rule: "example.sql",
      signature: "one",
    };
    const base = git.commit({
      [target.path]: "unsafe()",
      "src/private.js": 'const password="synthetic_secret"',
    });
    ledger.close();
    const issues = [target.path, "src/private.js"].map((filePath, n) => ({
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
      codeSnippet: "unsafe()",
    }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const model = createModel({
      file: {
        FLUE_MODEL: "openai/gpt-5.4-mini",
        OPENAI_API_KEY: "model-key",
      },
      env: {},
    });
    vi.spyOn(config, "load").mockReturnValue({
      config: c,
      token: "pro-token",
      api: "read-api",
      model,
      reader: "read-token",
      writer: undefined,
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
        files[target.path] === "unsafe()" ? [target] : [],
      );
    const ask = vi.spyOn(model, "ask").mockImplementation(async (request) => {
      expect(Object.keys(request.files)).toEqual([target.path]);
      return request.diagnosis
        ? {
            edits: [{ path: target.path, before: "unsafe()", after: "safe()" }],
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
    const checks = vi
      .spyOn(verify, "runChecks")
      .mockResolvedValue({ ok: true, reason: "tested" });
    await run();
    await run();
    getIssues.mockClear();
    revision = "e".repeat(40);
    scanId = "9";
    await run();
    expect(getIssues).not.toHaveBeenCalled();
    revision = base;
    scanId = "10";
    getIssues.mockResolvedValue([]);
    await run();
    const saved = new Ledger(scoped);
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
  } finally {
    process.chdir(root);
    process.umask(mask);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  }
});
