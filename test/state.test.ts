import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { settings } from "../src/config.js";
import { digest } from "../src/rules.js";
import { Store } from "../src/state.js";
import type { Job } from "../src/state.js";

const config = settings.parse(
  JSON.parse(readFileSync("docs/worker.example.json", "utf8")),
);
const job: Job = {
  repo: config.repo,
  id: "same",
  scan: "scan",
  component: "service",
  base: "base",
  snapshot: "rules",
  diagnosis: { cause: "cause", callers: "caller", pattern: "pattern" },
  targets: [
    {
      id: "issue",
      rule: "rule",
      path: "src/file.js",
      line: 1,
      end: 1,
      signature: "sig",
    },
  ],
  attempts: 2,
  failedChecks: 1,
  failedHead: "prior",
  phase: "waiting",
  pr: 31,
  head: "candidate",
  deadline: 1234,
  intent: "request",
  last: "waiting",
};
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
it("scopes identical IDs and atomic job history in one private locked database", () => {
  const dir = fixture();
  const store = new Store(dir);
  try {
    expect(() => new Store(dir)).toThrow("Another worker");
    const other = { ...config, repo: "example/other" };
    store.configure(config);
    store.configure(other);
    for (const c of [config, other]) {
      for (const mode of ["publish", "verify"] as const) {
        const ledger = store.ledger({ ...c, mode });
        expect(ledger.initialized()).toBe(false);
        ledger.ingest("scan", []);
        ledger.save({ ...job, repo: c.repo, last: c.repo + mode });
        expect(ledger.jobs().map((j) => j.last)).toEqual([c.repo + mode]);
        expect(ledger.history()).toEqual(ledger.jobs());
      }
    }
    const ledger = store.ledger({ ...config, mode: "publish" });
    expect(() =>
      ledger.split({ ...job, phase: "blocked" }, { ...job, repo: other.repo }),
    ).toThrow();
    expect(ledger.jobs()[0].phase).toBe("waiting");
    expect(ledger.history()).toHaveLength(1);
    expect(store.ledger(config).seen("scan")).toBe(false);
    expect(store.ledger(config).history()).toEqual([]);
    expect(store.repositoryIds(true)).toEqual([]);
    expect(statSync(join(dir, "remediation.sqlite")).mode & 0o077).toBe(0);
    expect(existsSync(join(dir, "lock.sqlite"))).toBe(false);
  } finally {
    store.close();
  }
});
function legacy(dir: string, mode: string, data = job) {
  const folder = join(dir, digest(config.repo).slice(0, 16), mode);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "history.sqlite");
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE jobs(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE scans(id TEXT PRIMARY KEY,skipped TEXT NOT NULL);CREATE TABLE history(seq INTEGER PRIMARY KEY,data TEXT NOT NULL)",
  );
  db.prepare("INSERT INTO scans VALUES(?,?)").run(
    "scan",
    JSON.stringify([{ id: "other", reason: "excluded" }]),
  );
  db.prepare("INSERT INTO jobs VALUES(?,?)").run(data.id, JSON.stringify(data));
  for (const event of [
    { ...data, attempts: 1 },
    { reason: "Intake unavailable", at: 12 },
    data,
  ]) {
    db.prepare("INSERT INTO history(data) VALUES(?)").run(
      JSON.stringify(event),
    );
  }
  db.close();
  return path;
}
it("imports each legacy scope once, preserving PRs, retries, ordering and later progress", () => {
  const dir = fixture();
  const path = legacy(dir, "publish");
  const before = readFileSync(path);
  const other: Job = {
    ...job,
    pr: undefined,
    phase: "blocked",
    delivery: "transient",
    failureStage: "propose",
  };
  legacy(dir, "verify", other);
  const store = new Store(dir);
  try {
    expect(() => store.configure(config)).toThrow(/migrat/i);
    store.migrate({
      ...config,
      githubId: undefined,
      mode: "publish",
      sourceApproved: true,
    });
    const saved = store.repository(config.repo)!;
    expect(saved).toMatchObject({
      mode: "inspect",
      scheduled: false,
      sourceApproved: true,
    });
    const ledger = store.ledger({ ...config, mode: "publish" });
    expect(ledger.jobs()).toEqual([job]);
    expect(ledger.skipped("scan")).toEqual([
      { id: "other", reason: "excluded" },
    ]);
    expect(store.ledger({ ...config, mode: "verify" }).jobs()).toEqual([other]);
    expect(store.ledger(config).jobs()).toEqual([]);
    ledger.save({ ...job, phase: "review" });
    store.configure({ ...saved, githubId: config.githubId, scheduled: true });
  } finally {
    store.close();
  }
  const restarted = new Store(dir);
  try {
    restarted.migrate(config);
    expect(restarted.repositoryIds(true)).toHaveLength(1);
    const ledger = restarted.ledger({ ...config, mode: "publish" });
    expect(ledger.jobs()).toEqual([{ ...job, phase: "review" }]);
    expect(ledger.history()).toEqual([
      { ...job, attempts: 1 },
      { reason: "Intake unavailable", at: 12 },
      job,
      { ...job, phase: "review" },
    ]);
    expect(readFileSync(path)).toEqual(before);
  } finally {
    restarted.close();
  }
});
it("rolls back the entire import on mismatched legacy data", () => {
  const dir = fixture();
  legacy(dir, "verify");
  legacy(dir, "publish", { ...job, repo: "different/repo" });
  const store = new Store(dir);
  try {
    expect(() => store.migrate(config)).toThrow();
    expect(store.repositoryIds()).toEqual([]);
    expect(store.ledger({ ...config, mode: "verify" }).jobs()).toEqual([]);
  } finally {
    store.close();
  }
});
it("refuses migration while a legacy worker owns its lock, and refuses a changed re-import", () => {
  const dir = fixture();
  const path = legacy(dir, "publish");
  const lock = new DatabaseSync(join(path, "..", "lock.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  const store = new Store(dir);
  try {
    expect(() => store.migrate(config)).toThrow();
    expect(store.repositoryIds()).toEqual([]);
    lock.close();
    store.migrate(config);
    const old = new DatabaseSync(path);
    old
      .prepare("UPDATE jobs SET data=?")
      .run(JSON.stringify({ ...job, attempts: 3 }));
    old.close();
    expect(() => store.migrate(config)).toThrow(/conflict/i);
    expect(store.ledger({ ...config, mode: "publish" }).jobs()).toEqual([job]);
  } finally {
    if (lock.isOpen) lock.close();
    store.close();
  }
});

it("refuses an empty migration so a wrong state directory cannot reset budgets", () => {
  const store = new Store(fixture());
  try {
    expect(() => store.migrate(config)).toThrow();
    expect(store.repositoryIds()).toEqual([]);
  } finally {
    store.close();
  }
});
it.each([
  { phase: "queued", attempts: 3 },
  { phase: "unrecognized" },
  { failedChecks: 3 },
  { pr: "not-a-number" },
  { token: "unexpected credential" },
])("rejects malformed legacy jobs before saving any state (%j)", (fields) => {
  const dir = fixture();
  legacy(dir, "publish", { ...job, ...fields } as Job);
  const store = new Store(dir);
  try {
    expect(() => store.migrate(config)).toThrow();
    expect(store.repositoryIds()).toEqual([]);
  } finally {
    store.close();
  }
});
it("rejects an older job snapshot than the last saved PR event", () => {
  const dir = fixture();
  const path = legacy(dir, "publish");
  const db = new DatabaseSync(path);
  db.prepare("UPDATE jobs SET data=?").run(
    JSON.stringify({ ...job, attempts: 1, pr: undefined }),
  );
  db.close();
  const store = new Store(dir);
  try {
    expect(() => store.migrate(config)).toThrow();
    expect(store.repositoryIds()).toEqual([]);
  } finally {
    store.close();
  }
});
it("keeps credentials out of persisted check commands", () => {
  const store = new Store(fixture());
  try {
    const c = structuredClone(config);
    c.components[0].checks.build.push("ghs_syntheticCredentialValue");
    expect(() => store.configure(c)).toThrow();
    expect(store.repositoryIds()).toEqual([]);
  } finally {
    store.close();
  }
});

it("accepts ordinary repository names containing a key prefix mid-word", () => {
  expect(
    settings.parse({ ...config, repo: "example/task-management-service" }).repo,
  ).toBe("example/task-management-service");
});
it("rejects credentials in skipped history before importing it", () => {
  const dir = fixture();
  const db = new DatabaseSync(legacy(dir, "inspect"));
  db.prepare("UPDATE scans SET skipped=?").run(
    JSON.stringify([{ id: "other", reason: "ghs_syntheticCredentialValue" }]),
  );
  db.close();
  const store = new Store(dir);
  try {
    expect(() => store.migrate(config)).toThrow();
    expect(store.repositoryIds()).toEqual([]);
  } finally {
    store.close();
  }
});

it.each([true, false])(
  "rejects an incomplete backup with an orphaned lock (other modes present %s)",
  (other) => {
    const dir = fixture();
    if (other) legacy(dir, "inspect");
    const folder = join(dir, digest(config.repo).slice(0, 16), "publish");
    mkdirSync(folder, { recursive: true });
    new DatabaseSync(join(folder, "lock.sqlite")).close();
    const store = new Store(dir);
    try {
      expect(() => store.configure(config)).toThrow();
      expect(() => store.migrate(config)).toThrow();
      expect(store.repositoryIds()).toEqual([]);
    } finally {
      store.close();
    }
  },
);
