import { randomUUID } from "node:crypto";
import type { Archive } from "./archive.js";
import type { Tree } from "./container.js";
import { remaining, RepositoryTimeout } from "./deadline.js";
import type { Ledger, Job } from "./state.js";
import type { Proposal } from "./tools.js";
import { Abstention, ModelDeliveryError, edit, safeFailure } from "./tools.js";
import { checkPatch } from "./verify.js";
import type { Verification } from "./verify.js";

export type Services = {
  git: Archive;
  testRoots: string[] | ((j: Job) => string[]);
  recoveryMs?: number;
  current: (j: Job) => Promise<boolean>;
  propose: (j: Job, base: Tree, previous?: Tree) => Promise<Proposal>;
  verify: (j: Job, files: Tree) => Promise<Verification>;
  publish: (
    j: Job,
    save: () => void,
  ) => Promise<"verified" | "review" | "waiting" | "failed" | "blocked">;
};
function failed(ledger: Ledger, j: Job, problem: Verification) {
  const feedback = (targets: Job["targets"]) => {
    const paths = new Set(targets.map((t) => t.path));
    return {
      changed: (j.changed ?? []).filter((p) => paths.has(p)),
      unresolved: (problem.unresolved ?? []).filter((p) => paths.has(p)),
      newMatch: problem.newMatch ?? false,
      rationale: j.rationale,
    };
  };
  // Split jobs inherit the rejected candidate as context, never as their base.
  j.failedHead = j.head;
  j.failedCheck = problem.reason;
  j.failedChecks = (j.failedChecks ?? 0) + 1;
  j.feedback = feedback(j.targets);
  j.last = problem.reason;
  j.phase = j.attempts >= 3 ? "exhausted" : "queued";
  if (j.attempts === 2 && j.failedChecks === 2) {
    const paths = [...new Set(j.targets.map((h) => h.path))];
    const separate = problem.unresolved?.length
      ? problem.unresolved
      : paths.slice(Math.ceil(paths.length / 2));
    const left = j.targets.filter((t) => !separate.includes(t.path));
    const right = j.targets.filter((t) => separate.includes(t.path));
    if (left.length && right.length) {
      j.targets = left;
      j.feedback = feedback(left);
      const child: Job = {
        ...j,
        id: randomUUID(),
        targets: right,
        feedback: feedback(right),
        changed: undefined,
        head: undefined,
        tree: undefined,
        pr: undefined,
        published: undefined,
        deadline: undefined,
        intent: undefined,
        dependsOn: j.pr || j.published ? j.id : undefined,
      };
      if (child.dependsOn) j.replaced = false;
      ledger.split(j, child);
      return;
    }
  }
  ledger.save(j);
}
export function pendingDraft(j: Job) {
  return (
    j.phase === "waiting" ||
    (j.phase === "publish" && !!(j.pr || j.intent || j.published))
  );
}
export type Pass = "drafts" | "work";
export async function drive(ledger: Ledger, api: Services, pass?: Pass) {
  let ok = true;
  const done = new Set<string>();
  for (;;) {
    remaining();
    const jobs = ledger.jobs();
    const job = jobs.find(
      (j) =>
        !done.has(j.id) &&
        (!pass || pendingDraft(j) === (pass === "drafts")) &&
        ["queued", "generating", "verify", "publish", "waiting"].includes(
          j.phase,
        ),
    );
    if (!job) return ok;
    done.add(job.id);
    if (job.dependsOn) {
      const parent = jobs.find((j) => j.id === job.dependsOn);
      if (!parent?.replaced) {
        if (
          !parent ||
          ["blocked", "exhausted", "review"].includes(parent.phase)
        ) {
          job.phase = "blocked";
          ok = false;
          job.last = "Draft replacement unconfirmed";
          ledger.save(job);
        }
        continue;
      }
    }
    const save = () => ledger.save(job);
    let checkingEligibility = false;
    let generation: Job["failureStage"];

    try {
      while (true) {
        remaining();
        if (job.unavailableUntil && Date.now() >= job.unavailableUntil) {
          job.phase = "blocked";
          job.last = "Provider recovery deadline passed";
          save();
          break;
        }
        checkingEligibility = true;
        const current = await api.current(job);
        checkingEligibility = false;
        if (!current) {
          job.phase = "blocked";
          job.last = "Stale base, issue or policy";
          save();
          break;
        }
        if (job.phase !== "publish" && job.phase !== "waiting")
          job.unavailableUntil = undefined;
        const base = api.git.tree(job.base);
        const testRoots =
          typeof api.testRoots === "function"
            ? api.testRoots(job)
            : api.testRoots;
        const allowed = job.targets.map((t) => t.path);
        if (job.phase === "queued" || job.phase === "generating") {
          if (job.attempts >= 3) {
            job.last =
              job.phase === "generating"
                ? "Interrupted generation"
                : "Repair budget exhausted";
            job.phase = "exhausted";
            save();
            break;
          }
          if (job.phase === "generating") {
            // The reservation survived a crash, but there is no failed check.
            job.phase = "queued";
            job.last = "Interrupted generation";
            save();
          }
          let previous: Tree | undefined;
          if (job.failedHead) {
            const candidate = api.git.tree(job.failedHead);
            previous = Object.fromEntries(
              [...new Set(allowed)]
                .filter(
                  (path) =>
                    Object.hasOwn(candidate, path) &&
                    candidate[path] !== base[path],
                )
                .map((path) => [path, candidate[path]]),
            );
          }
          remaining();
          job.attempts++;
          job.phase = "generating";
          job.failureStage = undefined;
          job.delivery = undefined;
          save();
          generation = "propose";
          const p = await api.propose(job, base, previous);
          generation = "validate";
          const files = edit(base, p.edits, allowed, testRoots);
          generation = "commit";
          job.head = api.git.commit(files, job.base);
          job.tree = api.git.treeId(job.head);
          generation = undefined;
          job.rationale = p.rationale;
          job.coverage = p.coverage;
          job.phase = "verify";
          job.deadline = undefined;
          save();
        }
        if (!job.head || api.git.treeId(job.head) !== job.tree)
          throw Error("Missing candidate");
        if (job.phase === "verify") {
          const tree = api.git.tree(job.head);
          job.changed = checkPatch(base, tree, allowed, testRoots);
          const result = await api.verify(job, tree);
          if (!result.ok) {
            failed(ledger, job, result);
            if (job.attempts >= 3) break;
            continue;
          }
          job.last = "Semgrep, build and tests passed";
          job.phase = "publish";
          save();
        }
        remaining();
        const status = await api.publish(job, save);
        job.unavailableUntil = undefined;
        if (status === "failed") {
          failed(ledger, job, {
            ok: false,
            reason: "Required draft CI failed",
          });
          if (job.attempts >= 3 || pass === "drafts") break;
          continue;
        }
        job.phase = status;
        if (status === "blocked") job.last = "Draft handoff blocked";
        save();
        break;
      }
    } catch (error) {
      // A definitive child outcome still governs the reservation at the deadline.
      // Other interrupted operations resume from the last committed state.
      if (error instanceof RepositoryTimeout) throw error;
      if (generation !== "propose") remaining();
      ok = false;
      // Keep interrupted publication replayable. Never journal arbitrary provider errors.
      if (
        checkingEligibility ||
        job.phase === "publish" ||
        job.phase === "waiting"
      ) {
        job.unavailableUntil ??=
          job.deadline ?? Date.now() + (api.recoveryMs ?? 900000);
      } else job.phase = "blocked";
      // Only the trusted child envelope proves that no decision was made.
      // An exit, timeout or lost reply keeps the saved reservation.
      if (generation === "propose" && error instanceof ModelDeliveryError) {
        job.attempts--;
        job.delivery = error.kind;
      }
      job.failureStage = generation;
      const fallback = generation
        ? {
            propose: "Patch generation failed",
            validate: "Patch validation failed",
            commit: "Candidate commit failed",
          }[generation]
        : "Required operation unavailable";
      job.last =
        error instanceof Abstention
          ? "Patch declined (" + error.reason + ")"
          : safeFailure(error, fallback);
      save();
    }
    if (job.phase === "blocked" || job.phase === "exhausted") ok = false;
  }
}
