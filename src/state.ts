import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { approvals, settings } from "./config.js";
import type { Config } from "./config.js";
import { digest } from "./rules.js";
import { sensitive } from "./tools.js";

const text = z.string().min(1);
const id = z.string().regex(/^[\w-]+$/);
const positive = z.number().int().positive();
const attempts = z.number().int().min(0).max(3);
const seedSchema = z.strictObject({
  repo: text,
  scan: id,
  component: text,
  base: text,
  snapshot: text,
  policy: text.optional(),
  model: text.optional(),
  targets: z
    .array(
      z.strictObject({
        id,
        rule: text,
        path: text,
        line: positive,
        end: positive,
        signature: text,
        range: z.tuple([z.number().int(), z.number().int()]).optional(),
      }),
    )
    .nonempty(),
  diagnosis: z.strictObject({ cause: text, callers: text, pattern: text }),
});
const jobSchema = seedSchema
  .extend({
    id,
    attempts,
    failedHead: text.optional(),
    failedCheck: text.optional(),
    failedChecks: attempts.optional(),
    delivery: z.enum(["transient", "unavailable"]).optional(),
    failureStage: z.enum(["propose", "validate", "commit"]).optional(),
    phase: z.enum([
      "queued",
      "generating",
      "verify",
      "publish",
      "waiting",
      "verified",
      "review",
      "exhausted",
      "blocked",
    ]),
    last: text,
    head: text.optional(),
    tree: text.optional(),
    rationale: text.optional(),
    changed: z.array(text).optional(),
    feedback: z
      .strictObject({
        changed: z.array(text),
        unresolved: z.array(text),
        newMatch: z.boolean(),
        rationale: text.optional(),
      })
      .optional(),
    coverage: text.optional(),
    pr: positive.optional(),
    published: text.optional(),
    deadline: positive.optional(),
    unavailableUntil: positive.optional(),
    intent: z
      .enum(["push", "draft", "evidence", "ready", "request", "done"])
      .optional(),
    dependsOn: id.optional(),
    replaced: z.boolean().optional(),
  })
  .refine(
    (j) =>
      (j.failedChecks ?? 0) <= j.attempts &&
      !(j.phase === "queued" && j.attempts === 3),
  );

export type Seed = z.infer<typeof seedSchema>;
export type Job = z.infer<typeof jobSchema>;
export type Skipped = { id: string; reason: string };
type ScanScope = Pick<Seed, "repo" | "scan" | "base" | "policy" | "model">;

// Jobs saved before model selection used MiniMax-M4.
export function jobModel(job: Job) {
  return job.model ?? "minimax/MiniMax-M4";
}

function canCarry(job: Job, scope: ScanScope) {
  if (
    job.intent ||
    job.pr ||
    job.published ||
    job.dependsOn ||
    job.attempts >= 3 ||
    job.scan === scope.scan ||
    job.policy !== scope.policy ||
    jobModel(job) !== scope.model
  )
    return false;
  if (job.phase === "blocked" && job.delivery === "transient")
    return job.failureStage === "propose" && !!scope.policy;
  return (
    job.base !== scope.base &&
    (["queued", "generating", "verify"].includes(job.phase) ||
      (job.phase === "blocked" && job.last === "Stale base, issue or policy"))
  );
}
function reproduced(job: Job, seed: Seed) {
  if (
    job.component !== seed.component ||
    job.snapshot !== seed.snapshot ||
    job.targets.length !== seed.targets.length
  )
    return false;
  const byId = new Map(seed.targets.map((hit) => [hit.id, hit]));
  return job.targets.every((t) => {
    const hit = byId.get(t.id);
    return (
      hit?.path === t.path &&
      hit.rule === t.rule &&
      hit.line === t.line &&
      hit.end === t.end &&
      hit.signature === t.signature &&
      isDeepStrictEqual(hit.range, t.range)
    );
  });
}

type Scope = Pick<Config, "repo" | "mode">;
const modes = ["inspect", "verify", "publish"] as const;
export function directory(c: Scope, root = ".state") {
  return join(root, digest(c.repo).slice(0, 16), c.mode);
}
function atomic(db: DatabaseSync, fn: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export class Store {
  private db: DatabaseSync;
  constructor(readonly dir = ".state") {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const file = join(dir, "remediation.sqlite");
    this.db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      // Keep the same OS file lock across commits, including between repositories.
      this.db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS repositories(
          id TEXT PRIMARY KEY COLLATE NOCASE, settings TEXT NOT NULL,
          mode TEXT NOT NULL, scheduled INTEGER NOT NULL DEFAULT 0, imported TEXT);
        CREATE TABLE IF NOT EXISTS scans(
          repository_id TEXT NOT NULL, mode TEXT NOT NULL, id TEXT NOT NULL,
          skipped TEXT NOT NULL, PRIMARY KEY(repository_id,mode,id));
        CREATE TABLE IF NOT EXISTS jobs(
          repository_id TEXT NOT NULL, mode TEXT NOT NULL, id TEXT NOT NULL,
          data TEXT NOT NULL, PRIMARY KEY(repository_id,mode,id));
        CREATE TABLE IF NOT EXISTS history(
          seq INTEGER PRIMARY KEY, repository_id TEXT NOT NULL, mode TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS events ON history(repository_id,mode,seq);
        COMMIT;`);
    } catch (error) {
      this.db.close();
      if (error instanceof Error && error.message.includes("locked"))
        throw Error("Another worker is running");
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  ledger(c: Scope) {
    return new Ledger(this.db, c);
  }
  repositoryIds(enabledOnly = false) {
    return this.db
      .prepare(
        "SELECT id FROM repositories WHERE scheduled=1 OR ?=0 ORDER BY id",
      )
      .all(Number(enabledOnly))
      .map((row) => String(row.id));
  }
  repository(repo: string): Config | undefined {
    const row = this.db
      .prepare(
        "SELECT id, settings, mode, scheduled FROM repositories WHERE id=?",
      )
      .get(repo);
    if (!row || row.id !== repo) return;
    return settings.parse({
      ...JSON.parse(String(row.settings)),
      repo,
      mode: row.mode,
      scheduled: row.scheduled === 1,
    });
  }
  configure(config: Config) {
    const parsed = settings.parse(config);
    approvals(parsed);
    const { repo, mode, scheduled, ...rest } = parsed;
    const saved = this.db
      .prepare(
        "SELECT id, json_extract(settings,'$.githubId') AS githubId FROM repositories WHERE id=?",
      )
      .get(repo);
    if (saved && saved.id !== repo) throw Error("Repository spelling changed");
    if (saved?.githubId && saved.githubId !== rest.githubId)
      throw Error("Repository identity changed");
    if (
      !saved &&
      modes.some((mode) => {
        const folder = directory({ repo, mode }, this.dir);
        return (
          existsSync(join(folder, "history.sqlite")) ||
          existsSync(join(folder, "lock.sqlite"))
        );
      })
    )
      throw Error("Migrate legacy data first");
    this.db
      .prepare(
        `INSERT INTO repositories(id,settings,mode,scheduled) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET settings=excluded.settings,mode=excluded.mode,scheduled=excluded.scheduled`,
      )
      .run(repo, JSON.stringify(rest), mode, Number(scheduled));
  }
  migrate(config: Config) {
    const locks: DatabaseSync[] = [];
    try {
      for (const mode of modes) {
        const folder = directory({ repo: config.repo, mode }, this.dir);
        const path = join(folder, "lock.sqlite");
        if (!existsSync(path)) continue;
        if (!existsSync(join(folder, "history.sqlite")))
          throw Error("Missing legacy ledger");
        const lock = new DatabaseSync(path);
        locks.push(lock);
        lock.exec("BEGIN IMMEDIATE");
      }
      this.importLegacy(config);
    } finally {
      for (const lock of locks) lock.close();
    }
  }
  private importLegacy(config: Config) {
    const { repo, mode, scheduled, ...rest } = settings.parse(config);
    const saved = this.db
      .prepare("SELECT id, imported FROM repositories WHERE id=?")
      .get(repo);
    const job = jobSchema.refine(
      (j) => j.repo === repo && !sensitive.test(JSON.stringify(j)),
    );
    const event = z.union([
      job,
      z.strictObject({
        reason: z.enum([
          "Intake unavailable",
          "Required operation unavailable",
        ]),
        at: z.number(),
      }),
    ]);
    const skipped = z.array(
      z.strictObject({ id: z.string(), reason: z.string() }),
    );
    const snapshots = modes.flatMap((mode) => {
      const path = join(directory({ repo, mode }, this.dir), "history.sqlite");
      if (!existsSync(path)) return [];
      const old = new DatabaseSync(path, { readOnly: true });
      try {
        old.exec("BEGIN");
        return [
          {
            mode,
            scans: old
              .prepare("SELECT id,skipped FROM scans ORDER BY rowid")
              .all(),
            jobs: old.prepare("SELECT id,data FROM jobs ORDER BY rowid").all(),
            history: old.prepare("SELECT data FROM history ORDER BY seq").all(),
          },
        ];
      } finally {
        old.close();
      }
    });
    // A replay must never restore older settings, retry budgets or PR intents.
    if (!snapshots.length) throw Error("No legacy ledgers found");
    const fingerprint = digest(JSON.stringify(snapshots));
    if (saved) {
      if (saved.id === repo && saved.imported === fingerprint) return;
      throw Error("Conflicting repository or legacy data");
    }
    atomic(this.db, () => {
      this.db
        .prepare(
          "INSERT INTO repositories(id,settings,mode,imported) VALUES(?,?,'inspect',?)",
        )
        .run(repo, JSON.stringify(rest), fingerprint);
      for (const scope of snapshots) {
        for (const row of scope.scans) {
          const findings = skipped.parse(JSON.parse(String(row.skipped)));
          if (sensitive.test(JSON.stringify([id.parse(row.id), findings])))
            throw Error("Unsafe scan history");
          this.db
            .prepare("INSERT INTO scans VALUES(?,?,?,?)")
            .run(repo, scope.mode, row.id, row.skipped);
        }
        // The old worker wrote the same JSON to jobs and history atomically.
        // Reject an incomplete backup rather than restoring stale attempts or PR links.
        const latest = new Map<string, string>();
        for (const row of scope.history) {
          const change = event.parse(JSON.parse(String(row.data)));
          if ("id" in change) latest.set(change.id, String(row.data));
          this.db
            .prepare(
              "INSERT INTO history(repository_id,mode,data) VALUES(?,?,?)",
            )
            .run(repo, scope.mode, row.data);
        }
        if (latest.size !== scope.jobs.length)
          throw Error("Incomplete job history");
        for (const row of scope.jobs) {
          if (latest.get(String(row.id)) !== row.data)
            throw Error("Conflicting job history");
          this.db
            .prepare("INSERT INTO jobs VALUES(?,?,?,?)")
            .run(repo, scope.mode, row.id, row.data);
        }
      }
    });
  }
}

export class Ledger {
  private scope: [string, Config["mode"]];
  constructor(
    private db: DatabaseSync,
    c: Scope,
  ) {
    this.scope = [c.repo, c.mode];
  }
  jobs() {
    return this.db
      .prepare(
        "SELECT data FROM jobs WHERE repository_id=? AND mode=? ORDER BY rowid",
      )
      .all(...this.scope)
      .map((r) => JSON.parse(String(r.data)) as Job);
  }
  history() {
    return this.db
      .prepare(
        "SELECT data FROM history WHERE repository_id=? AND mode=? ORDER BY seq",
      )
      .all(...this.scope)
      .map(
        (r) =>
          JSON.parse(String(r.data)) as Job | { reason: string; at: number },
      );
  }
  skipped(id: string): Skipped[] | undefined {
    const row = this.db
      .prepare(
        "SELECT skipped FROM scans WHERE repository_id=? AND mode=? AND id=?",
      )
      .get(...this.scope, id);
    return row && JSON.parse(String(row.skipped));
  }
  seen(id: string) {
    return !!this.db
      .prepare("SELECT 1 FROM scans WHERE repository_id=? AND mode=? AND id=?")
      .get(...this.scope, id);
  }
  initialized() {
    return !!this.db
      .prepare("SELECT 1 FROM scans WHERE repository_id=? AND mode=? LIMIT 1")
      .get(...this.scope);
  }
  private put(job: Job) {
    if (job.repo !== this.scope[0]) throw Error("Repository mismatch");
    const data = JSON.stringify(job);
    this.db
      .prepare(
        "INSERT INTO jobs VALUES(?,?,?,?) ON CONFLICT(repository_id,mode,id) DO UPDATE SET data=excluded.data",
      )
      .run(...this.scope, job.id, data);
    this.db
      .prepare("INSERT INTO history(repository_id,mode,data) VALUES(?,?,?)")
      .run(...this.scope, data);
  }
  save(job: Job) {
    atomic(this.db, () => this.put(job));
  }
  split(parent: Job, child: Job) {
    atomic(this.db, () => {
      this.put(parent);
      this.put(child);
    });
  }
  recordBlocker(
    reason:
      | "Intake unavailable"
      | "Required operation unavailable"
      | "Repository timed out",
  ) {
    this.db
      .prepare("INSERT INTO history(repository_id,mode,data) VALUES(?,?,?)")
      .run(...this.scope, JSON.stringify({ reason, at: Date.now() }));
  }
  private owners() {
    const owners = new Map<string, Job>();
    for (const job of this.jobs())
      for (const t of job.targets) owners.set(t.id, job);
    return owners;
  }
  owned(scope: ScanScope) {
    if (scope.repo !== this.scope[0]) throw Error("Repository mismatch");
    const owners = this.owners();
    const held = new Map<string, string>();
    const resume = new Map<string, Job>();
    for (const [id, job] of owners) {
      if (!canCarry(job, scope)) held.set(id, job.scan);
      else if (job.base === scope.base) resume.set(id, job);
    }
    return { held, resume };
  }
  ingest(
    scan: string,
    seeds: Seed[],
    skipped: Skipped[] = [],
    historical: string[] = [],
    status: "complete" | "partial" = "complete",
  ) {
    if (this.seen(scan)) return;
    atomic(this.db, () => {
      const owners = this.owners();
      const added = new Set<string>();
      for (const seed of seeds) {
        if (seed.repo !== this.scope[0]) throw Error("Repository mismatch");
        // A same-base retry belongs to the original job. Revalidate the
        // whole group inside the scan transaction before releasing it.
        const owner = owners.get(seed.targets[0]?.id);
        if (
          owner?.base === seed.base &&
          canCarry(owner, seed) &&
          seed.scan === scan &&
          reproduced(owner, seed) &&
          owner.targets.every(
            (t) => !added.has(t.id) && owners.get(t.id) === owner,
          )
        ) {
          this.put({
            ...owner,
            scan,
            phase: "queued",
            failureStage: undefined,
            delivery: undefined,
            last: "Baseline reproduced",
          });
          for (const t of owner.targets) added.add(t.id);
          continue;
        }
        const batches = new Map<
          string,
          Pick<Job, "attempts" | "failedChecks" | "targets">
        >();
        for (const t of seed.targets) {
          const key = t.id;
          const previous = owners.get(key);
          if (
            added.has(key) ||
            (previous &&
              (previous.base === seed.base ||
                previous.component !== seed.component ||
                !canCarry(previous, seed)))
          ) {
            skipped.push({ id: t.id, reason: "Already recorded" });
            continue;
          }
          if (previous && previous.phase !== "blocked") {
            previous.phase = "blocked";
            previous.last = "Stale base, issue or policy";
            this.put(previous);
          }
          added.add(key);
          const attempts = previous?.attempts ?? 0;
          const failedChecks = previous?.failedChecks ?? 0;
          const budget = attempts + ":" + failedChecks;
          const batch = batches.get(budget) ?? {
            attempts,
            failedChecks,
            targets: [],
          };
          batch.targets.push(t);
          batches.set(budget, batch);
        }
        for (const { attempts, failedChecks, targets } of batches.values())
          this.put({
            ...seed,
            targets,
            id: randomUUID(),
            attempts,
            failedChecks,
            phase: "queued",
            last: attempts
              ? "Reproduced on a newer base"
              : "Baseline reproduced",
          });
      }
      if (status === "partial") return;
      for (const id of historical)
        this.db
          .prepare("INSERT OR IGNORE INTO scans VALUES(?,?,?,?)")
          .run(...this.scope, id, "[]");
      this.db
        .prepare("INSERT INTO scans VALUES(?,?,?,?)")
        .run(...this.scope, scan, JSON.stringify(skipped));
    });
  }
}
