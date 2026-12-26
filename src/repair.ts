import { dirname, extname } from "node:path";
import type { Tree } from "./container.js";
import type { ModelClient } from "./model.js";
import type { Seed, Job } from "./state.js";
import type { Collect } from "./usage.js";
import { digest } from "./rules.js";
import type { RuleSnapshot } from "./rules.js";
import { Abstention } from "./tools.js";
import type { StopReason } from "./tools.js";

export function eligible(rule: RuleSnapshot["rules"][number]) {
  const meta = rule.metadata as Record<string, unknown> | undefined;
  return (
    meta?.category === "security" &&
    Array.isArray(meta.subcategory) &&
    meta.subcategory.includes("vuln")
  );
}
// Indices belong to a single request. Resolve each one before the next request
// renumbers the remaining findings, which may still share a repair.
export async function diagnoseFindings(
  agent: Pick<ReturnType<typeof repairer>, "diagnose">,
  seed: Omit<Seed, "diagnosis">,
  files: Tree,
  declined: Map<string, StopReason>,
): Promise<Seed[]> {
  let targets = seed.targets;
  while (targets.length) {
    try {
      return await agent.diagnose({ ...seed, targets }, files);
    } catch (error) {
      if (!(error instanceof Abstention)) throw error;
      const target = targets[error.index];
      if (!target) throw Error("Unconfirmed abstention");
      declined.set(target.id, error.reason);
      targets = targets.filter((_, i) => i !== error.index);
    }
  }
  return [];
}

export function repairer(
  model: ModelClient,
  { root, testRoots }: { root: string; testRoots: string[] },
  collect?: Collect,
) {
  const view = (base: Tree) => model.source(base, [root], testRoots);
  return {
    async diagnose(seed: Omit<Seed, "diagnosis">, base: Tree): Promise<Seed[]> {
      const groups = await model.ask(
        { files: view(base), testRoots, targets: seed.targets },
        collect,
      );
      if (!Array.isArray(groups)) throw Error("Missing diagnosis");
      // Preserve the model's groups. Merge split singletons only for exact duplicates
      // in sibling files of the same component, language and source location.
      const jobs: Seed[] = [];
      const duplicates = new Map<string, Seed>();
      for (const { members, ...diagnosis } of groups) {
        const targets = members.map((m) => seed.targets[m.index]);
        const job = {
          ...seed,
          model: model.selection.specifier,
          diagnosis,
          targets,
        };
        if (targets.length === 1) {
          const { path, rule, line, end, range } = targets[0];
          const key = JSON.stringify([
            dirname(path),
            extname(path),
            rule,
            line,
            end,
            range,
            digest(base[path]),
          ]);
          const prior = duplicates.get(key);
          if (prior && prior.targets.every((t) => t.path !== path)) {
            const callers = [
              ...new Set([prior.diagnosis.callers, diagnosis.callers]),
            ].join(" / ");
            if (callers.length <= 800) {
              prior.targets.push(targets[0]);
              prior.diagnosis.callers = callers;
              continue;
            }
          }
          duplicates.set(key, job);
        }
        jobs.push(job);
      }
      return jobs;
    },
    async propose(j: Job, base: Tree, previous?: Tree) {
      const files = view(base);
      const prior = previous && j.attempts > 1 ? view(previous) : {};
      const excerpts: Record<string, string> = {};
      // Keep rejected code subject to the same approval and credential filters as the base.
      for (const { path } of j.targets) {
        if (
          !Object.hasOwn(prior, path) ||
          !Object.hasOwn(files, path) ||
          Object.hasOwn(excerpts, path)
        )
          continue;
        const text = prior[path];
        let offset = 0;
        while (offset < text.length && text[offset] === files[path][offset])
          offset++;
        const start = Math.max(0, offset - 500);
        excerpts[path] = text.slice(start, start + 5000);
        if (Object.keys(excerpts).length === 8) break;
      }
      const p = await model.ask(
        {
          files,
          previous: Object.keys(excerpts).length ? excerpts : undefined,
          testRoots,
          targets: j.targets,
          diagnosis: j.diagnosis,
          occupiedTests: Object.keys(base).filter((path) =>
            testRoots.some((root) => path.startsWith(root)),
          ),
          failure:
            j.attempts > 1
              ? JSON.stringify({
                  reason: j.failedCheck ?? j.last,
                  ...j.feedback,
                })
              : undefined,
        },
        collect,
      );
      if (Array.isArray(p)) throw Error("Missing repair");
      return p;
    },
  };
}
function plain(text: string) {
  return text
    .replace(/[^\p{L}\p{N} .,/()_'-]/gu, " ")
    .replace(/\s+/g, " ")
    .slice(0, 800);
}
export function evidence(job: Job, rules: RuleSnapshot, changes: string[]) {
  if (
    !job.head ||
    !job.tree ||
    !job.coverage ||
    !job.rationale ||
    job.snapshot !== rules.digest ||
    !changes.length
  )
    throw Error("Evidence unavailable");
  return [
    "## Verified source repair",
    plain(job.diagnosis.cause),
    plain(job.diagnosis.callers),
    plain(job.rationale),
    "### Semgrep Pro",
    ...job.targets.map(
      (t) =>
        "- " +
        plain(t.rule) +
        " in " +
        plain(t.path) +
        " line " +
        t.line +
        " — reproduced on base, absent on candidate",
    ),
    "No additional matches. Build and tests passed.",
    plain(job.coverage),
    "Changed files — " + changes.map(plain).join(", "),
    "Base " + job.base + " · candidate " + job.head + " · tree " + job.tree,
    "Attempt " + job.attempts + " of 3",
    "Languages — " + rules.languages.join(", "),
    "Rules — " + rules.packs.join(", "),
    "Rules digest " + rules.digest,
    "Repair " + job.id,
  ].join("\n\n");
}
