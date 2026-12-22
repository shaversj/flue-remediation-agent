# Architecture

One scheduled process handles one approved GitHub repository. A run polls Semgrep, resumes outstanding work, records progress and exits. There is no public endpoint.

1. **Intake.** `src/intake.ts` pages through completed Code scans of the default branch. A partial upstream scan still requires a full local Pro baseline. It starts with the newest completion and records scan IDs, so a scan that started earlier and finished later can still be picked up. The worker compares the scanned SHA with GitHub and reproduces findings locally. A unique issue, rule, location and code context must agree. Only open, unignored, rule-based security findings tagged `vuln` qualify.
2. **Diagnosis.** Trusted component settings define the source boundary, owner, checks and reviewer. A read-only Flue turn partitions the reproduced findings by common cause or repair pattern. The worker checks the source quotations and exact membership. A rule name alone cannot justify grouping. If the model separates two single findings, the worker can still combine them when the files are byte-identical siblings in one component, with matching extensions, rules and source locations. Both findings retain their own IDs and caller evidence. To abstain, the model must identify a finding, quote its flagged source and select an existing protection, missing context or an unsafe change. Missing context triggers one read-only recheck with a wider source window. The model may still stop. A missing or malformed decision is an error.
3. **Repair.** Each attempt starts from the scanned commit. Flue can search approved files, read source, preview changes and submit exact replacements. The worker permits edits to targeted sources and new tests under configured roots. It rejects suppressions, weakened tests and changes to dependencies or policy. The submission tool checks edits, rationale and coverage while the model can still correct them. It also checks JavaScript and TypeScript edits for repeated flagged path joins and lost SQL parameter binding during retries. These text checks provide early feedback. Every submitted patch still requires full verification. The worker repeats its checks against the original source and private credentials before accepting a candidate.
4. **Verification.** `src/archive.ts` creates a commit in a private bare Git repository. The worker exports its tree into fresh, network-disabled containers for Pro, build and tests. Matching uses rule, path, source span and occurrence count. Every targeted match must disappear with no new matches. The scanner alone receives the Pro token. Build and test containers have no credentials, host volumes or network.
5. **Delivery.** `src/github.ts` journals each write, uses a branch lease and confirms both remote commit and tree. It opens or updates a draft with sanitized evidence. A trusted GitHub Actions run for the current PR and revision must satisfy every configured check. An explicit empty policy allows immediate review. A missing check waits until the saved deadline. A skipped check blocks review.

## Recovery

`src/state.ts` takes an exclusive worker lock and journals transitions in a separate SQLite database. `src/workflow.ts` reserves an attempt before generation. Restarting verification reuses the commit. Losing a generation spends that attempt. Scans and CI polls spend none.

After a failed check, the journal keeps a reference to the rejected commit. The next attempt starts from the original base and receives excerpts from the previous edits as context. The worker filters these excerpts through the same source and credential checks, limits them to the current targets and includes at most 5,000 characters from each of eight files. A split job only receives its own files. If context is missing during a retry, the model can review that evidence once before declining.

When generation fails, the worker records the stage (`propose`, `validate` or `commit`) and a fixed reason in the journal and worker output. Unknown exceptions produce a generic message for that stage. Raw provider errors and abstention quotes stay out of the logs.

Each issue gets three attempts total, including failed draft CI. After two failures, separable file groups get one final attempt each. When an existing draft covers both, the second group waits for the first draft replacement to be confirmed. A stale base, conflicting branch, uncertain evidence or exhausted budget stops the repair. Existing drafts stay open. Human review ends automation.

## Evaluation

The [15 scenarios](testing.md) use `evals/runner.ts` to exercise the worker’s repair, retry and review workflow on synthetic repositories. Offline tests supply scripted responses. Live evals use MiniMax and Semgrep Pro. Both use a local GitHub simulation. Only the harness can inject failed checks or a deliberately faulty first patch.

## Scope

The initial worker supports small UTF-8 text repositories with regular tracked files. Binary files, symlinks, submodules, ambiguous ownership and unverifiable policy stop or exclude affected work. It cannot prove application behavior outside the configured checks. Approve only source boundaries suitable for the model provider. Filtering likely credentials is an extra precaution.

The pilot relies on repository protections to keep the base stable and restrict writers during handoff. GitHub cannot atomically compare both refs while marking a draft ready. A race after that transition can already have notified code owners. The worker rechecks before any explicit request and never attempts to undo a human decision.
