import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { Archive } from "./archive.js";
import { load, appFor, readConfig } from "./config.js";
import type { Config } from "./config.js";
import { expired, remaining, within, RepositoryTimeout } from "./deadline.js";
import { semgrepImage } from "./container.js";
import type { Tree } from "./container.js";
import { client, link, open, pending, reportSchema } from "./intake.js";
import type { Scan } from "./intake.js";
import { ModelConfigurationError } from "./providers.js";
import { diagnoseFindings, evidence, repairer } from "./repair.js";
import { digest, policyRules, snapshot, selectPacks } from "./rules.js";
import { scan } from "./semgrep.js";
import type { Hit } from "./semgrep.js";
import { jobModel, Store, directory } from "./state.js";
import type { Job, Seed, Skipped } from "./state.js";
import { checkPatch, runChecks, sourcePath, verify } from "./verify.js";
import { safeFailure, sourceView } from "./tools.js";
import type { StopReason } from "./tools.js";
import { drive, pendingDraft } from "./workflow.js";
import type { Pass } from "./workflow.js";
import { github } from "./github.js";

// Preserve the pre-migration policy hash. Runtime limits and scheduling do not
// change the approved source, check commands or delivery policy.
export function policyDigest({
  githubId,
  scheduled,
  runMinutes,
  checksApproved,
  ...policy
}: Config) {
  return digest(JSON.stringify([policy, semgrepImage]));
}

async function processRepository(store: Store, c: Config, pass: Pass) {
  const protectedValues: string[] = [];
  const { token, api, model } = load(c, protectedValues);
  const app = await appFor(c.repo, c.githubId);
  if (c.bot !== app.bot) throw Error("GitHub bot changed");
  const access = await app.access(c.mode, protectedValues);
  const sem = client(c, api);
  const dir = directory(c, store.dir);
  const db = store.ledger(c);
  const git = new Archive(dir);
  const gh = github(c, git, access);
  const policy = policyDigest(c);
  const component = (name: string) => {
    const found = c.components.find((x) => x.name === name);
    if (!found) throw Error("Unknown component");
    return found;
  };
  const agent = (name: string) => {
    if (!model) throw Error("Source processing unavailable");
    return repairer(model, component(name));
  };
  const pinned = (files: Tree) =>
    snapshot(
      Object.keys(files),
      join(store.dir, "pro-rules"),
      c.policyFiles.flatMap(policyRules),
    );
  const full = (files: Tree, rules: ReturnType<typeof pinned>) =>
    scan(
      files,
      rules,
      token,
      Object.keys(files).filter((p) => !selectPacks([p]).unknown.length),
    );
  let blocked = false;
  const baselines = new Map<string, Hit[]>();
  async function processScan(s: Scan, historical: string[]) {
    if ((await gh.base()) !== s.commit) {
      db.ingest(
        s.id,
        [],
        [{ id: "scan:" + s.id, reason: "Stale base" }],
        historical,
      );
      return;
    }
    const issues = await sem.issues();
    const skipped: Skipped[] = [];
    const scope = {
      repo: c.repo,
      base: s.commit,
      scan: s.id,
      model: model?.selection.specifier,
      policy,
    };
    const { held, resume } = db.owned(scope);
    const components = c.components.length
      ? c.components
      : [{ root: "", name: "inspection", testRoots: [] }];
    const candidates = issues.flatMap((issue) => {
      if (held.has(issue.id)) {
        if (held.get(issue.id) !== s.id)
          skipped.push({ id: issue.id, reason: "Already recorded" });
        return [];
      }
      if (!open(issue, c)) {
        skipped.push({
          id: issue.id,
          reason: "Outside eligible status or branch",
        });
        return [];
      }
      const parts = components.filter((part) =>
        issue.filePath.startsWith(part.root),
      );
      if (
        parts.length !== 1 ||
        !sourcePath(issue.filePath, parts[0].testRoots)
      ) {
        skipped.push({
          id: issue.id,
          reason: "Unknown coverage or component",
        });
        return [];
      }
      return [{ issue, name: parts[0].name }];
    });
    if (c.mode !== "inspect" && !candidates.length) {
      if (!issues.length && s.reportedFindingsCounts?.code)
        throw Error("Incomplete issue list");
      db.ingest(s.id, [], skipped, historical);
      return;
    }
    git.fetch(c.repo, s.commit, await access.reader());
    const files = git.tree(s.commit);
    const rules = pinned(files);
    const before = await full(files, rules);
    baselines.set(s.commit, before);
    const path = dir + "/reports/" + s.id + ".json";
    const report = existsSync(path)
      ? reportSchema.parse(JSON.parse(readFileSync(path, "utf8")))
      : undefined;
    const roots = components.map((x) => x.root);
    const visible = model
      ? model.source(files, roots)
      : sourceView(files, roots, protectedValues);
    const buckets = new Map<string, Seed["targets"]>();
    for (const { issue: i, name } of candidates) {
      if (!Object.hasOwn(visible, i.filePath)) {
        skipped.push({ id: i.id, reason: "Source unavailable for model" });
        continue;
      }
      try {
        const hit = link(i, s, c, files, rules.rules, before, report);

        const targets = buckets.get(name) ?? [];
        targets.push(hit);
        buckets.set(name, targets);
      } catch {
        skipped.push({
          id: i.id,
          reason: "Issue excluded or not uniquely reproduced",
        });
      }
    }
    const seeds: Seed[] = [];
    for (const [name, list] of buckets) {
      const counts = new Map<string, number>();
      const occurrence = (h: Hit) => JSON.stringify([h.path, h.line, h.rule]);
      for (const h of list) {
        const key = occurrence(h);
        counts.set(key, 1 + (counts.get(key) ?? 0));
      }
      const source = { ...scope, component: name, snapshot: rules.digest };
      const unique = list.filter((h) => {
        if (counts.get(occurrence(h)) === 1) return true;
        skipped.push({ id: h.id, reason: "Ambiguous occurrence" });
        return false;
      });
      if (c.mode === "inspect") continue;
      const grouped = Map.groupBy(unique, (h) => resume.get(h.id));
      for (const [job, targets] of grouped) {
        if (job) seeds.push({ ...source, targets, diagnosis: job.diagnosis });
      }
      const targets = grouped.get(undefined);
      if (!targets) continue;
      const declined = new Map<string, StopReason>();
      try {
        const groups = await diagnoseFindings(
          agent(name),
          { ...source, targets },
          files,
          declined,
        );
        seeds.push(...groups);
      } catch (error) {
        if (expired() || error instanceof RepositoryTimeout) {
          // Preserve completed groups but leave this scan eligible for the unfinished components.
          if (seeds.length) db.ingest(s.id, seeds, skipped, [], "partial");
          throw new RepositoryTimeout();
        }
        // Finish independent components and commit this scan once, even
        // when every model request fails. Only a later scan may retry.
        blocked = true;
        const reason = safeFailure(error, "Diagnosis unavailable");
        for (const t of targets)
          if (!declined.has(t.id)) skipped.push({ id: t.id, reason });
      }
      for (const [id, reason] of declined)
        skipped.push({ id, reason: "Diagnosis declined (" + reason + ")" });
    }
    console.log(
      JSON.stringify({
        repo: c.repo,
        mode: c.mode,
        scan: s.id,
        issues: issues.length,
        skipped: skipped.length,
        groups: seeds.length,
        languages: rules.languages,
        packs: rules.packs,
        digest: rules.digest,
      }),
    );
    db.ingest(s.id, seeds, skipped, historical);
  }
  const current = async (j: Job) => {
    if (
      j.repo !== c.repo ||
      policy !== j.policy ||
      jobModel(j) !== model?.selection.specifier ||
      j.base !== (await gh.base()) ||
      pinned(git.tree(j.base)).digest !== j.snapshot
    )
      return false;
    const issues = await sem.issues();
    return j.targets.every((t) =>
      issues.some(
        (i) =>
          i.id === t.id &&
          open(i, c) &&
          i.filePath === t.path &&
          i.rulePath === t.rule &&
          i.line === t.line,
      ),
    );
  };
  if (pass === "work")
    try {
      const scans = await sem.scans();
      const initial = !db.initialized();
      for (const s of pending(scans, !initial, (id) => db.seen(id))) {
        remaining();
        await processScan(
          s,
          initial ? scans.filter((r) => r.id !== s.id).map((r) => r.id) : [],
        );
      }
    } catch (error) {
      if (error instanceof RepositoryTimeout) throw error;
      remaining();
      blocked = true;
      db.recordBlocker("Intake unavailable");
    }
  let ok = true;
  if (c.mode !== "inspect")
    ok = await drive(
      db,
      {
        git,
        recoveryMs: c.timeoutMinutes * 60000,
        current,
        testRoots: (j) => component(j.component).testRoots,
        propose: (j, base, previous) =>
          agent(j.component).propose(j, base, previous),
        async verify(j, tree) {
          const base = git.tree(j.base);
          const rules = pinned(base);
          if (rules.digest !== j.snapshot) throw Error("Policy changed");
          const before = baselines.get(j.base) ?? (await full(base, rules));
          baselines.set(j.base, before);
          if (
            !j.targets.every((t) =>
              before.some(
                (h) => h.signature === t.signature && h.line === t.line,
              ),
            )
          )
            throw Error("Baseline changed");
          return verify(
            tree,
            rules,
            before,
            j.targets,
            (files) => full(files, rules),
            (files) => runChecks(files, component(j.component).checks),
          );
        },
        async publish(j, save) {
          const base = git.tree(j.base);
          const changes = checkPatch(
            base,
            git.tree(j.head!),
            j.targets.map((t) => t.path),
            component(j.component).testRoots,
          );
          const body = evidence(j, pinned(base), changes);
          if (c.mode === "verify") return "verified";
          return gh.publish(
            j,
            body,
            component(j.component).reviewer,
            save,
            () => current(j),
          );
        },
      },
      pass,
    );
  if (pass === "work")
    for (const j of db.jobs())
      console.log(
        JSON.stringify({
          repo: c.repo,
          mode: c.mode,
          repair: j.id,
          count: j.targets.length,
          attempts: j.attempts,
          phase: j.phase,
          failureStage: j.failureStage,
          last: j.last,
          pr: j.pr,
        }),
      );
  if (blocked) throw Error("Intake blocked");
  return ok;
}

export async function batch(
  store: Store,
  execute: (c: Config, pass: Pass) => Promise<boolean> = (c, pass) =>
    processRepository(store, c, pass),
  manual?: Config,
) {
  let ok = true;
  const rows: { c: Config; ms: number }[] = [];
  for (const id of manual ? [manual.repo] : store.repositoryIds(true)) {
    try {
      const c = manual ?? store.repository(id);
      if (!c) throw Error("Missing repository");
      rows.push({ c, ms: c.runMinutes * 60000 });
    } catch {
      ok = false;
      console.error("Invalid scheduled repository settings");
    }
  }
  for (const pass of ["drafts", "work"] as const) {
    for (const row of rows) {
      const { c } = row;
      if (row.ms <= 0) continue;
      const ledger = store.ledger(c);
      const start = performance.now();
      try {
        if (
          pass === "drafts" &&
          (c.mode !== "publish" || !ledger.jobs().some(pendingDraft))
        )
          continue;
        const success = await within(row.ms, () => execute(c, pass));
        if (!success) {
          ok = false;
          console.error(
            JSON.stringify({
              repo: c.repo,
              mode: c.mode,
              pass,
              reason: "Repair blocked or exhausted",
            }),
          );
        }
      } catch (error) {
        const reason =
          error instanceof RepositoryTimeout
            ? "Repository timed out"
            : "Required operation unavailable";
        ledger.recordBlocker(reason);
        row.ms = 0;
        if (manual) throw error;
        ok = false;
        console.error(
          JSON.stringify({ repo: c.repo, mode: c.mode, pass, reason }),
        );
      } finally {
        row.ms -= performance.now() - start;
      }
    }
  }
  return ok;
}

export async function run(repo?: string) {
  process.umask(0o077);
  const store = new Store();
  try {
    if (repo === "--schedule") return await batch(store);
    const ids = store.repositoryIds();
    const file =
      !repo && (process.env.REMEDIATION_CONFIG !== undefined || !ids.length)
        ? readConfig()
        : undefined;
    const name = repo ?? file?.repo ?? (ids.length === 1 ? ids[0] : undefined);
    let selected = name && store.repository(name);
    if (file && !ids.length) {
      selected = { ...file, scheduled: false };
      store.configure(selected);
    }
    // A stale explicit file must never silently select a different publication policy.
    if (
      file &&
      selected &&
      !isDeepStrictEqual({ ...file, scheduled: selected.scheduled }, selected)
    )
      throw Error("Settings differ. Apply reviewed configuration first");
    if (!selected) throw Error("Select one connected repository");
    return await batch(store, undefined, selected);
  } finally {
    store.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv.length > 3) throw Error("Unexpected arguments");
    if (!(await run(process.argv[2]))) process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof ModelConfigurationError
        ? error.message
        : "Worker stopped. Check the repository selection, lock, settings, access, journal and local prerequisites.",
    );
    process.exitCode = 1;
  }
}
