# Setup

Use a trusted worker directory outside the repository being repaired. A repository administrator configures the pilot once. Developers only review the resulting PRs.

## Local prerequisites

Use Node 24.14 or later, npm, Git, GitHub CLI and Docker. Run the commands from this project root.

```sh
npm ci
npm run build
npm test
docker pull node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
docker pull semgrep/semgrep@sha256:b68f9b68483955b85042dac7b4533757779625a02dcf91e470da4c2df1b430be
```

Keep `SEMGREP_APP_TOKEN` and the [selected model’s API key](#choose-a-model) in the ignored root `.env` with owner-only permissions. Supply `SEMGREP_API_TOKEN` separately if the Pro token lacks Web API read access.

```sh
npm run prepare:rules -- javascript typescript python java golang
npm run test:containers
```

The authenticated registry download pins the six common packs and requested language packs in `.state/pro-rules/`. Prepare `ruby` or `php` as needed. The worker selects all matching languages from the base tree. Existing files are reused. Validate upgrades in a separate directory using `RULES_DIR`, coordinate the same rule contents with CI, and retire outstanding repairs before switching policies. Include all required additional licensed and custom policy files in the configuration. A missing pack, conflicting rule definition or digest change stops verification.

## Choose a model

The worker, live evals and replay use the first nonblank `FLUE_MODEL` from the process environment, then the trusted worker’s `.env` file. They trim surrounding whitespace and default to `minimax/MiniMax-M4` when both are blank or unset. Only the selected provider needs a key. Inspection and scripted evals need no model key.

| Provider | Example `FLUE_MODEL` | API key variable |
| --- | --- | --- |
| MiniMax (default) | `minimax/MiniMax-M4` | `MINIMAX_API_KEY` |
| OpenAI | `openai/gpt-5.4-mini` | `OPENAI_API_KEY` |
| Anthropic | `anthropic/claude-sonnet-4-6` | `ANTHROPIC_API_KEY` |

An explicit API key in the environment overrides the file. A blank key for the selected provider stops the run. With the Anthropic key configured, this command tries it on one synthetic case.

```sh
FLUE_MODEL=anthropic/claude-sonnet-4-6 npm run evals -- -t E01
```

Use any exact `provider/model-id` from the pinned `@earendil-works/pi-ai` catalog for MiniMax, OpenAI or Anthropic. The examples above have [offline tool-call coverage](testing.md#model-compatibility). Choose a model that supports structured tool calls. An unknown ID or missing key stops the run before sending source. There is no automatic fallback.

**Real repositories** require one additional check. For `verify` and `publish`, set `sourceApproved` to `true` and list only providers authorized to receive that repository’s source in `.state/worker.json`. For example, a repository approved for MiniMax and OpenAI would use these fields.

```json
{
  "sourceApproved": true,
  "approvedProviders": ["minimax", "openai"]
}
```

If `approvedProviders` is absent, only MiniMax is permitted. Finish outstanding repairs before changing models or the approval list. A mismatch blocks pending jobs. Rotating the API key alone keeps those jobs eligible. Synthetic evals run independently of these repository approvals.

## GitHub Actions evaluations

Set up the `live-evals` environment in GitHub with deployment branches restricted to `main`. Store `SEMGREP_APP_TOKEN` and the API keys for the providers you intend to use as environment secrets. The scoring step receives only the selected model key and the Semgrep token.

In **Run workflow**, enter a catalog ID such as `openai/gpt-4.1` to override the Actions variable `FLUE_MODEL` for one run. Leave the field blank or enter `configured` to use the variable. The weekly schedule also uses that variable. A blank or unset variable selects the same MiniMax default as the worker.

The [workflow](../.github/workflows/evals.yml) uses a read-only checkout, no publisher credentials and GitHub-hosted runners. The live job checks the repository and branch before requesting that environment. Manual dispatch runs one suite. The weekly schedule starts five suites on Mondays at 06:17 UTC. Both spend model credits.

Each fresh runner prepares the six common packs and the JavaScript pack. The digest in each scorecard identifies the actual rules used. A new registry snapshot can make two runs incompatible. Keep long-term comparisons on a trusted local machine because CI retains only aggregate job summaries.

## Onboard one repository

Copy [worker.example.json](worker.example.json) to `.state/worker.json` and replace the examples. Use `REMEDIATION_CONFIG` to select another private file. Never accept this file from a candidate checkout.

- Match GitHub's exact repository and default branch to the Semgrep deployment, project and primary branch IDs. Check the [scan response](https://docs.semgrep.dev/api-reference/v2/scansservice/list-scans) and [issue response](https://docs.semgrep.dev/api-reference/v2/issuesservice/list-issues) against the account before enabling writes. An issue needs an open untriaged status, the exact rule path and current reported location.
- Where the issue lacks the exact scan association or source lines, have trusted CI provide `.state/reports/<scan-id>.json`. It contains `scan`, `commit` and an `issues` array of `id`, `matchBasedId`, `rule`, `path`, `line` and `signature`. Use the span signature from `parseReport` in `src/semgrep.ts` on the original scan. Ambiguous or unmatched records are skipped. The worker always runs a complete local Pro baseline.
- Set disjoint component roots, owners, individual reviewers, test directories and real build and test commands as argument arrays. Timeout is in milliseconds. Each check starts in a separate clean container. Pin an image containing the toolchain and offline dependencies. Supply stable exact test-output lines that prove required tests ran.
- Provide a short-lived, read-only GitHub App installation token as `GH_READ_TOKEN` from a trusted launcher. It needs repository content, PR, Actions and check read access. Keep publisher credentials out of the target repository and all candidate CI jobs.

## Rollout

1. Run `npm start` with `inspect`. Reconcile the latest completed scan against trusted CI, including skipped IDs recorded in the private SQLite `scans` table. No source is sent to a model.
2. After [approving the source boundary and providers](#choose-a-model), use `verify`. The worker generates and checks local commits without GitHub writes. Inspect, verification and publishing use separate histories.
3. Test `publish` only in an authorized test repository. Isolate push and PR workflows from secrets and write permissions, protect the base through handoff and restrict writes to the worker branch. Confirm `isolatedCI` and `protectedHandoff` only after testing those controls. Provide a separate short-lived `GH_PUBLISH_TOKEN` with Contents and Pull requests write access. Set `bot` to the installation's login.
4. List every required GitHub Actions job by App ID, workflow ID, PR event and exact job name. An explicit empty array means the repository runs no draft checks. Other CI providers and ambiguous or incomplete responses cannot authorize promotion. Verify a passing draft, failed CI, replay and a blocked repair before a pilot.
5. Schedule `npm start` from this directory, for example every five minutes using a trusted launcher that refreshes the tokens. Only one process may own the SQLite lock. Preserve the private `.state` directory across runs. Monitor nonzero exits, blocked jobs and pending deadlines.

## When a model request fails

No retry configuration is needed. Flue handles temporary errors within the 180-second request deadline. Check the private `scans` table for skipped diagnoses after a nonzero exit. A new eligible scan may reconsider them. Restarting the schedule does not retry that scan.

For a blocked proposal, check `failureStage`, `last` and `attempts`. A confirmed `Model temporarily unavailable` block can [resume on a fresh scan](architecture.md#recovery) with the same model, policy and clear draft ownership. For `Model unavailable`, check the selected provider’s access and credentials. A rejected key or unknown failure stays blocked. A timeout or lost child reply keeps the reserved attempt.

Disable scheduling and revoke App access to stop. Keep the Git objects, scan records and history private for reconciliation. Never clear history to reset retry budgets.
