import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { settings } from "../src/config.js";
import { semgrepImage } from "../src/container.js";
import { digest } from "../src/rules.js";
import { Store } from "../src/state.js";
import { batch, policyDigest } from "../src/worker.js";
import * as limit from "../src/deadline.js";

const config = settings.parse({
  ...JSON.parse(readFileSync("docs/worker.example.json", "utf8")),
  mode: "publish",
  sourceApproved: true,
  checksApproved: true,
  isolatedCI: true,
  protectedHandoff: true,
  scheduled: true,
  runMinutes: 1,
});
const a = { ...config, repo: "example/a" },
  b = { ...config, repo: "example/b" };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "schedule-"));
  const store = new Store(dir);
  onTestFinished(() => {
    store.close();
    rmSync(dir, { force: true, recursive: true });
    vi.restoreAllMocks();
  });
  store.configure(a);
  store.configure(b);
  store.configure({ ...config, scheduled: false });
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  return { store, logs, dir };
}
it("checks every pending draft first, shares one time budget across passes, then continues after timeout", async () => {
  const { store, dir, logs } = setup();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const order: string[] = [];
  const budgets: number[] = [];
  for (const c of [a, b]) {
    store.ledger(c).save({
      id: "same",
      repo: c.repo,
      phase: c === a ? "publish" : "waiting",
      pr: 1,
      attempts: 1,
      scan: "previous",
      component: "service",
      base: "main",
      snapshot: "rules",
      last: "pending",
      diagnosis: { cause: "query", callers: "lookup", pattern: "bind" },
      targets: [
        {
          id: "issue",
          path: "src/query.js",
          line: 1,
          end: 1,
          rule: "query",
          signature: "match",
        },
      ],
    });
  }
  const result = await batch(store, async (c, phase) => {
    expect(() => new Store(dir)).toThrow("Another worker");
    order.push(c.repo + " " + phase);
    if (phase === "drafts") now += 10000;
    else {
      budgets.push(limit.remaining(100000));
      if (c.repo === a.repo) {
        store.ledger(c).ingest("first", []);
        now += 50001;
        limit.remaining(10000);
        throw Error("unreachable");
      }
    }
    return true;
  });
  expect(order).toEqual([
    "example/a drafts",
    "example/b drafts",
    "example/a work",
    "example/b work",
  ]);
  expect(budgets).toEqual([50000, 50000]);
  expect(result).toBe(false);
  expect(store.ledger(a).seen("first")).toBe(true);
  expect(store.ledger(a).history().at(-1)).toMatchObject({
    reason: "Repository timed out",
  });
  expect(logs.mock.calls.flat().join(" ")).toContain("timed out");
});
it("reports only safe failures and excludes disabled rows", async () => {
  const { store, logs } = setup();
  const seen: string[] = [];
  const ok = await batch(store, async (c, phase) => {
    seen.push(c.repo + " " + phase);
    if (c.repo === a.repo) throw Error("raw private details");
    return true;
  });
  expect(ok).toBe(false);
  expect(seen).toEqual(["example/a work", "example/b work"]);
  expect(logs.mock.calls.flat().join(" ")).not.toContain("private");
});
it("preserves legacy job policy identity across scheduling and approval changes", () => {
  const { githubId, runMinutes, scheduled, checksApproved, ...legacy } = config;
  const hash = digest(JSON.stringify([legacy, semgrepImage]));
  expect(policyDigest(config)).toBe(hash);
  expect(policyDigest({ ...config, githubId: undefined })).toBe(hash);
  expect(policyDigest({ ...config, scheduled: false, runMinutes: 20 })).toBe(
    hash,
  );
  expect(policyDigest({ ...config, draftChecks: [] })).not.toBe(hash);
});

it("isolates invalid enabled settings without leaking them or blocking other repositories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bad-settings-"));
  const original = new Store(dir);
  original.configure(a);
  original.configure(b);
  original.close();
  const db = new DatabaseSync(join(dir, "remediation.sqlite"));
  db.prepare("UPDATE repositories SET settings=? WHERE id=?").run(
    '{"unknown":"private field"}',
    a.repo,
  );
  db.close();
  const store = new Store(dir);
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const run = vi.fn(async () => true);
    expect(await batch(store, run)).toBe(false);
    expect(run).toHaveBeenCalledExactlyOnceWith(b, "work");
    expect(logs.mock.calls.flat().join(" ")).not.toContain("private field");
  } finally {
    store.close();
    logs.mockRestore();
    rmSync(dir, { force: true, recursive: true });
  }
});
