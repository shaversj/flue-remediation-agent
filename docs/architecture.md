# Architecture

One trusted host runs a manual cycle for a selected repository or a sequential batch for all enabled repositories. Each invocation exits. A host timer can invoke the batch every five minutes. There is no public endpoint.

## Connection and access

`src/connect.ts` combines the exact GitHub name and default branch with one active GitHub project from Semgrep and checks the primary branch by ID. It reads the tree and selected metadata blobs. Manifest entry points, simple CODEOWNERS patterns and pull request workflow jobs are suggestions. Only trusted configuration can define executable commands, source boundaries, reviewers and required checks. New rows pin GitHub’s numeric repository ID and start unscheduled in `inspect` with no approved components. Reuse of the same name by another GitHub repository blocks access. Inspection can reproduce findings locally before components are defined. Reconnection does not edit the row.

The launcher signs GitHub App requests on the trusted host. `src/github.ts` resolves the installation and bot, checks grants for the selected mode and obtains [installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) restricted to one repository. Contents read suffices for inspection and verification. Discovery can additionally use Actions read to look up workflow IDs. Publication needs a reader for Contents, Pull requests, Actions and Checks, plus a distinct writer for Contents and Pull requests. API and Git operations obtain fresh credentials before expiry. The launcher checks the full repository name, the pinned ID when available and the exact requested grants on every issuance. Revocation or a bot mismatch stops the affected operation. Git receives the authorization header through its private process environment. No App key or installation credential enters job state, Flue or a container.

## Worker cycle

`src/state.ts` holds SQLite's exclusive file lock across commits, so setup, manual runs and batches cannot overlap. `repositories` holds trusted settings, mode and scheduling flag. The exact repository name and mode scope each operation on `scans`, `jobs` and `history`. Job changes and events commit together, including split repairs. Per-mode directories retain the original Git archives and separate scan association reports. [Migration](setup.md#migrate-an-existing-worker) reads legacy ledgers under their old locks, requires at least one ledger and verifies every job against its latest event. It imports all modes together and records a digest to reject conflicting replays.

`src/worker.ts` first visits enabled repositories with pending drafts or interrupted publication. This pass can finish handoff or queue a failed check for retry. Generation waits for the second pass. A shared time budget per repository limits Git, HTTP, container and model calls across both passes. On timeout the worker records a blocker, leaves the last committed state available for recovery and moves on. If a component times out during diagnosis, the worker saves completed groups and leaves the scan open. On replay it skips those groups without counting their findings as exclusions. A known proposal outcome still determines the charge when the repository deadline expires. The batch reports fixed failure labels and exits nonzero after processing the other repositories.

## From scan to review

1. **Intake.** `src/intake.ts` pages through completed Code scans of the default branch. A partial upstream scan still requires a full local Pro baseline. It starts with the newest completion and records scan IDs, so a scan that started earlier and finished later can still be picked up. The worker compares the scanned SHA with GitHub and reproduces findings locally. A unique issue, rule, location and code context must agree. Only open, unignored, rule-based security findings tagged `vuln` qualify.
2. **Diagnosis.** Trusted component settings define the source boundary, owner, checks and reviewer. Read-only Flue requests group the reproduced findings by common cause or repair pattern. The worker checks the source quotations and exact membership. A rule name alone cannot justify grouping. If the model separates two single findings, the worker can still combine them when the files are byte-identical siblings in one component, with matching extensions, rules and source locations. Both findings retain their own IDs and caller evidence. To abstain, the model must identify a finding, quote its flagged source and select an existing protection, missing context or an unsafe change. Within each request, missing context triggers one read-only recheck per finding with a wider source window. The parent validates the index and quote against the current request. It records only the finding ID and reason for a declined diagnosis. The worker sends the remaining findings together in a fresh request with new indexes, so they can still share a repair. Each abstention removes one finding and spends no repair attempt. A missing or malformed decision is an error for the remaining findings.
3. **Repair.** Each attempt starts from the scanned commit. Flue can search approved files, read source, preview changes and submit exact replacements. The worker permits edits to targeted sources and new tests under configured roots. It rejects suppressions, weakened tests and changes to dependencies or policy. The submission tool checks edits, rationale and coverage while the model can still correct them. It also checks JavaScript and TypeScript edits for repeated flagged path joins and lost SQL parameter binding during retries. These text checks provide early feedback. Every submitted patch still requires full verification. The worker repeats its checks against the original source and private credentials before accepting a candidate.
4. **Verification.** `src/archive.ts` creates a commit in a private bare Git repository. The worker exports its tree into fresh, network-disabled containers for Pro, build and tests. Matching uses rule, path, source span and occurrence count. Every targeted match must disappear with no new matches. The scanner alone receives the Pro token. Build and test containers have no credentials, host volumes or network.
5. **Delivery.** `src/github.ts` journals each write, uses a branch lease and confirms both remote commit and tree. It opens or updates a draft with sanitized evidence. A trusted GitHub Actions run for the current PR and revision must satisfy every configured check. An explicit empty policy allows immediate review. A missing check waits until the saved deadline. A skipped check blocks review. A failed check triggers a retry only when every required result is known. After a readiness attempt, the worker can reconcile a ready PR but never promotes it a second time.

## Model selection

The worker, evals and GitHub Actions use the same model selector in `src/providers.ts`. It takes the first nonblank setting in [precedence order](setup.md#choose-a-model) and accepts any exact model ID in the selected provider’s pinned catalog. The [structured tool tests](testing.md#model-compatibility) exercise representative models.

`inspect` skips model configuration. `verify` and `publish` require explicit source and isolated check approvals and a provider on the repository’s `approvedProviders` list. If the list is absent, the original MiniMax approval still applies only to MiniMax.

`src/model.ts` keeps credentials private. The repair code can request filtered source and ask for a decision. The client checks inputs and proposed edits against all configured keys. Each diagnosis or proposal runs in a fresh Flue process with a temporary home and only the selected provider’s key. There is no cross-provider fallback.

`src/agents/prompts.ts` ships the fixed instructions with the trusted build. `src/agents/repair.ts` selects the stage, registers its tools and validates submissions. Source, failed checks and prior edits enter as untrusted data. A target repository cannot supply instructions or enable patch submission during diagnosis.

The worker records the model ID with its provider on each job. Retries and split repairs inherit it. A different selection blocks the job before another attempt. Existing jobs without this field used `minimax/MiniMax-M4`. Rotating a key leaves the job’s identity unchanged.

## Model requests

Flue 2.3.1 handles up to three consecutive transient retries. The parent enforces a single 180-second deadline for the request, including backoff and one optional reminder after a successful prose-only reply. A second missing decision is invalid.

Flue can execute several tool calls from one response. The first validated `diagnose`, `submit_patch` or `abstain` result is final for that request. Later calls terminate without inspecting more source or changing the decision, even if Flue asks the model for another response. A rejected call leaves the decision open for correction.

The agent observes its own final model turn even when usage collection is off. A later successful turn supersedes earlier errors. Only Flue’s retry-exhaustion event confirms a transient failure. A failed turn with an unknown cause can establish non-delivery but cannot authorize a later retry. The child sends a fixed failure code separately from tool output. The parent validates this envelope before the worker can release a reservation.

## Recovery

If diagnosis fails, the worker preserves earlier abstention reasons, records a fixed failure reason for each unresolved finding, ingests healthy groups and finishes available work before exiting nonzero. A later scan may reconsider skipped findings. Restarting the worker does not replay a recorded scan.

`src/workflow.ts` reserves one attempt before generation. The worker handles each outcome as follows.

| Outcome | Effect on the job |
| --- | --- |
| Confirmed model failure before a decision | Atomically restore the previous attempt count and block the job with the failure reason. |
| Final rejection, invalid submission or explicit refusal to patch | Block the repair group and keep the charge. A model error after a rejected submission cannot release it. |
| Child timeout, unexpected exit or ambiguous reply | Block and keep the charge. |
| Worker interrupted during generation | Keep the charge. Resume the same group if budget remains, otherwise mark it exhausted. |
| Worker interrupted during verification | Reuse the saved commit. |

Only a new eligible scan can resume a transient delivery block. The worker checks model, policy, issue eligibility and draft ownership again. On the same commit it requires the identical rule snapshot and full reproduced group, then reuses the job and diagnosis. On a newer commit it diagnoses again and carries the spent attempts and confirmed failure count without old code excerpts. Jobs with pending writes, drafts or dependencies stay blocked.

After a failed check, the journal keeps a reference to the rejected commit. The next attempt starts from the original base and receives excerpts from the previous edits as context. The worker filters these excerpts through the same source and credential checks, limits them to the current targets and includes at most 5,000 characters from each of eight files. A split job only receives its own files. If context is missing during a retry, the model can review that evidence once per finding before declining the patch.

When generation fails, the worker records the stage (`propose`, `validate` or `commit`) and a fixed reason in the journal and worker output. Unknown exceptions produce a generic message for that stage. Raw provider errors and abstention quotes stay out of the logs.

Each issue gets three attempts total, including failed draft CI. A split requires two confirmed candidate failures and one remaining attempt. An interruption or a legacy count without check evidence cannot trigger a split. Each resulting group inherits the two spent attempts. When an existing draft covers both, the second group waits for the first draft replacement to be confirmed. A stale base, conflicting branch, uncertain evidence or exhausted budget stops the repair. Existing drafts stay open. Human review ends automation.

## Evaluation

The [16 scenarios](testing.md) exercise repair, retry and review on synthetic repositories. `src/evals/remediation.eval.ts` registers one Vitest Evals suite through `suite.ts`. Each trial passes only a scenario ID to a custom harness. The harness calls `runner.ts` once. Live runs use the selected Flue model and Semgrep Pro. Scorecards record the provider and model ID. Offline tests in `test/evals/` supply scripted responses. Both paths use the same local GitHub simulation. Only the harness injects failed checks or a deliberately faulty patch.

`src/evals/grade.ts` makes the decision. `reporting.ts` preserves the private scorecard and projects its verdict, five dimensions and six gates into the Vitest report. An automatic judge converts the verdict to 1 or 0. It cannot compensate for failed checks. Flue's response hook sends approved tool names and numeric usage across the existing process boundary for measured runs. Prompts, source, tool payloads and raw errors stay out of reports.

`src/evals/cli.ts` holds a local SQLite lock across the command. It checks each Vitest result against the corresponding scorecard and the model selected for the run. A benchmark must use one provider and model across all scenarios and repetitions. `benchmark.ts` aggregates completed trials and records missing slots separately. The dashboard reads only its mode under `.state/reports/evals/`, separate from worker scan records.

Failed trials carry optional diagnostics in the private scorecard. For the [GitHub Actions summary](testing.md#github-actions), `src/evals/diagnostics.ts` groups matching failures by scenario and renders only approved labels and bounded counts. CI discards the private workspace.

## Scope

The initial worker supports small UTF-8 text repositories with regular tracked files. Binary files, symlinks, submodules, ambiguous ownership and unverifiable policy stop or exclude affected work. It cannot prove application behavior outside the configured checks. Approve only source boundaries suitable for the model provider. Filtering likely credentials is an extra precaution.

The pilot relies on repository protections to keep the base stable and restrict writers during handoff. GitHub cannot atomically compare both refs while marking a draft ready. A race after that transition can already have notified code owners. The worker rechecks before any explicit request and never attempts to undo a human decision.
