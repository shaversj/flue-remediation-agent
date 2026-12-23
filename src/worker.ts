import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Archive } from "./archive.js";
import { load } from "./config.js";
import { semgrepImage } from "./container.js";
import type { Tree } from "./container.js";
import { client, link, open, pending, reportSchema } from "./intake.js";
import type { Scan } from "./intake.js";
import { ModelConfigurationError } from "./providers.js";
import { evidence, repairer } from "./repair.js";
import { digest, policyRules, snapshot, selectPacks } from "./rules.js";
import { scan } from "./semgrep.js";
import type { Hit } from "./semgrep.js";
import { jobModel, Ledger } from "./state.js";
import type { Job, Seed, Skipped } from "./state.js";
import { checkPatch, runChecks, sourcePath, verify } from "./verify.js";
import { Abstention, safeFailure, sourceView } from "./tools.js";
import { drive } from "./workflow.js";
import { github } from "./github.js";

export async function run() {
  process.umask(0o077);
  const { config: c, token, api, reader, writer, model } = load();
  const sem = client(c, api);
  const dir = ".state/" + digest(c.repo).slice(0, 16) + "/" + c.mode;
  const db = new Ledger(dir);
  try {
    const git = new Archive(dir);
    const gh = github(c, git, reader, writer);
    const policy = digest(JSON.stringify([c, semgrepImage]));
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
        ".state/pro-rules",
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
      const candidates = issues.flatMap((issue) => {
        if (held.has(issue.id)) {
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
        const parts = c.components.filter((part) =>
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
      git.fetch(c.repo, s.commit, reader);
      const files = git.tree(s.commit);
      const rules = pinned(files);
      const before = await full(files, rules);
      baselines.set(s.commit, before);
      const path = ".state/reports/" + s.id + ".json";
      const report = existsSync(path)
        ? reportSchema.parse(JSON.parse(readFileSync(path, "utf8")))
        : undefined;
      const roots = c.components.map((x) => x.root);
      const visible = model
        ? model.source(files, roots)
        : sourceView(files, roots, [token, api, reader, writer ?? ""]);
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
        try {
          const groups = await agent(name).diagnose(
            { ...source, targets },
            files,
          );
          seeds.push(...groups);
        } catch (error) {
          // Finish independent components and commit this scan once, even
          // when every model request fails. Only a later scan may retry.
          const reason =
            error instanceof Abstention
              ? "Diagnosis declined (" + error.reason + ")"
              : safeFailure(error, "Diagnosis unavailable");
          if (!(error instanceof Abstention)) blocked = true;
          for (const t of targets) skipped.push({ id: t.id, reason });
        }
      }
      console.log(
        JSON.stringify({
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
    try {
      const scans = await sem.scans();
      const initial = !db.initialized();
      for (const s of pending(scans, !initial, (id) => db.seen(id))) {
        await processScan(
          s,
          initial ? scans.filter((r) => r.id !== s.id).map((r) => r.id) : [],
        );
      }
    } catch {
      blocked = true;
      db.recordBlocker("Intake unavailable");
    }
    if (c.mode !== "inspect")
      await drive(db, {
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
      });
    for (const j of db.jobs())
      console.log(
        JSON.stringify({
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
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await run();
  } catch (error) {
    console.error(
      error instanceof ModelConfigurationError
        ? error.message
        : "Worker stopped. Check .state/worker.json, access, scan records and local prerequisites. No raw provider errors are logged.",
    );
    process.exitCode = 1;
  }
}
