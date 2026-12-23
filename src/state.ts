import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Hit } from "./semgrep.js";
import type { Diagnosis, ModelDeliveryError } from "./tools.js";

export type Seed = {
  repo: string;
  scan: string;
  component: string;
  base: string;
  snapshot: string;
  policy?: string;
  model?: string;
  targets: (Hit & { id: string })[];
  diagnosis: Diagnosis;
};
export type Job = Seed & {
  id: string;
  attempts: number;
  failedHead?: string;
  failedCheck?: string;
  failedChecks?: number;
  delivery?: ModelDeliveryError["kind"];
  failureStage?: "propose" | "validate" | "commit";
  phase:
    | "queued"
    | "generating"
    | "verify"
    | "publish"
    | "waiting"
    | "verified"
    | "review"
    | "exhausted"
    | "blocked";
  last: string;
  head?: string;
  tree?: string;
  rationale?: string;
  changed?: string[];
  feedback?: {
    changed: string[];
    unresolved: string[];
    newMatch: boolean;
    rationale?: string;
  };
  coverage?: string;
  pr?: number;
  published?: string;
  deadline?: number;
  unavailableUntil?: number;
  intent?: string;
  dependsOn?: string;
  replaced?: boolean;
};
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

export class Ledger {
  private lock: DatabaseSync;
  private db: DatabaseSync;
  constructor(dir: string) {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    this.lock = new DatabaseSync(join(dir, "lock.sqlite"));
    try {
      this.lock.exec("BEGIN IMMEDIATE");
    } catch {
      this.lock.close();
      throw Error("Another worker is running");
    }
    this.db = new DatabaseSync(join(dir, "history.sqlite"));
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS scans(id TEXT PRIMARY KEY, skipped TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS history(seq INTEGER PRIMARY KEY, data TEXT NOT NULL);`);
  }
  close() {
    this.db.close();
    this.lock.close();
  }
  jobs() {
    return this.db
      .prepare("SELECT data FROM jobs ORDER BY rowid")
      .all()
      .map((r) => JSON.parse(String(r.data)) as Job);
  }
  seen(id: string) {
    return !!this.db.prepare("SELECT 1 FROM scans WHERE id=?").get(id);
  }
  initialized() {
    return !!this.db.prepare("SELECT 1 FROM scans LIMIT 1").get();
  }
  private atomic(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private put(job: Job) {
    const data = JSON.stringify(job);
    this.db
      .prepare(
        "INSERT INTO jobs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(job.id, data);
    this.db.prepare("INSERT INTO history(data) VALUES(?)").run(data);
  }
  save(job: Job) {
    this.atomic(() => this.put(job));
  }
  split(parent: Job, child: Job) {
    this.atomic(() => {
      this.put(parent);
      this.put(child);
    });
  }
  recordBlocker(
    reason: "Intake unavailable" | "Required operation unavailable",
  ) {
    this.db
      .prepare("INSERT INTO history(data) VALUES(?)")
      .run(JSON.stringify({ reason, at: Date.now() }));
  }
  owned(scope: ScanScope) {
    const owners = new Map<string, Job>();
    for (const j of this.jobs())
      if (j.repo === scope.repo) for (const t of j.targets) owners.set(t.id, j);
    const held = new Set<string>();
    const resume = new Map<string, Job>();
    for (const [id, job] of owners) {
      if (!canCarry(job, scope)) held.add(id);
      else if (job.base === scope.base) resume.set(id, job);
    }
    return { held, resume };
  }
  ingest(
    scan: string,
    seeds: Seed[],
    skipped: Skipped[] = [],
    historical: string[] = [],
  ) {
    if (this.seen(scan)) return;
    this.atomic(() => {
      for (const id of historical)
        this.db
          .prepare("INSERT OR IGNORE INTO scans VALUES(?,?)")
          .run(id, "[]");
      const owners = new Map<string, Job>();
      for (const j of this.jobs())
        for (const t of j.targets) owners.set(j.repo + "#" + t.id, j);
      const added = new Set<string>();
      for (const seed of seeds) {
        // A same-base retry belongs to the original job. Revalidate the
        // whole group inside the scan transaction before releasing it.
        const owner = owners.get(seed.repo + "#" + seed.targets[0]?.id);
        if (
          owner?.base === seed.base &&
          canCarry(owner, seed) &&
          seed.scan === scan &&
          reproduced(owner, seed) &&
          owner.targets.every((t) => {
            const key = owner.repo + "#" + t.id;
            return !added.has(key) && owners.get(key) === owner;
          })
        ) {
          this.put({
            ...owner,
            scan,
            phase: "queued",
            failureStage: undefined,
            delivery: undefined,
            last: "Baseline reproduced",
          });
          for (const t of owner.targets) added.add(owner.repo + "#" + t.id);
          continue;
        }
        const batches = new Map<
          string,
          Pick<Job, "attempts" | "failedChecks" | "targets">
        >();
        for (const t of seed.targets) {
          const key = seed.repo + "#" + t.id;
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
      this.db
        .prepare("INSERT INTO scans VALUES(?,?)")
        .run(scan, JSON.stringify(skipped));
    });
  }
}
