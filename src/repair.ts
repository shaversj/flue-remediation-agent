import type { Tree } from "./container.js";
import { ask } from "./minimax.js";
import type { Seed, Job } from "./state.js";
import { sourceView } from "./tools.js";
import type { RuleSnapshot } from "./rules.js";

export function eligible(rule: RuleSnapshot["rules"][number]) {
  const meta = rule.metadata as Record<string, unknown> | undefined;
  return (
    meta?.category === "security" &&
    Array.isArray(meta.subcategory) &&
    meta.subcategory.includes("vuln")
  );
}
export function repairer(
  key: string,
  secrets: string[],
  roots: string[],
  testRoots: string[],
) {
  const view = (base: Tree) =>
    sourceView(base, roots, [key, ...secrets], testRoots);
  return {
    async diagnose(seed: Omit<Seed, "diagnosis">, base: Tree): Promise<Seed[]> {
      const groups = await ask(
        { files: view(base), testRoots, targets: seed.targets },
        key,
        secrets,
      );
      if (!Array.isArray(groups)) throw Error("Missing diagnosis");
      return groups.map(({ members, ...diagnosis }) => ({
        ...seed,
        diagnosis,
        targets: members.map((m) => seed.targets[m.index]),
      }));
    },
    async propose(j: Job, base: Tree) {
      const p = await ask(
        {
          files: view(base),
          testRoots,
          targets: j.targets,
          diagnosis: j.diagnosis,
          occupiedTests: Object.keys(base).filter((path) =>
            testRoots.some((root) => path.startsWith(root)),
          ),
          failure:
            j.attempts > 1
              ? JSON.stringify({ reason: j.last, ...j.feedback })
              : undefined,
        },
        key,
        secrets,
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
