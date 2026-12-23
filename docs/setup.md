# Setup

Use a trusted worker directory outside the repository being repaired. A repository administrator configures the pilot once. Developers only review the resulting PRs.

## Local prerequisites

Use Node 24.14 or later, npm, Git and Docker. Run the commands from this project root.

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

**Real repositories** require explicit approvals. For `verify` and `publish`, set `sourceApproved` to `true` and list only providers authorized to receive the repository’s source. Set `checksApproved` only after reviewing the isolation settings and commands. For example, a repository approved for MiniMax and OpenAI would use these fields.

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

## Migrate an existing worker

**Stop the old worker and its timer first.** Back up the entire private `.state/` directory and any external configuration on the trusted host. Keep the backup until you have reconciled outstanding work. Run the import once per old configuration, using the original repository spelling.

```sh
npm run migrate                           # .state/worker.json or REMEDIATION_CONFIG
npm run migrate -- .state/another.json    # another repository, if applicable
```

The importer takes the host lock, checks existing legacy locks and reads each `.state/<repo-hash>/<mode>/history.sqlite` read-only. It requires at least one ledger and checks that each job matches its latest history event. If a mode still has a lock file but no ledger, or if jobs are malformed or inconsistent, check the state directory and backup before retrying. It imports settings, scans with skipped findings, jobs and ordered history into **one** `.state/remediation.sqlite` transaction per repository. Each import starts in unscheduled `inspect`. The old databases and Git archives stay in place. An identical replay leaves newer work and configuration untouched. Changed legacy data or a conflicting repository stops the import. Never run both workers against the same state.

Compare counts by repository and mode. Check the attempts, failed checks, prior commits, PR numbers, deadlines, write intents and history order against the backup. Use the [scoped report paths](#connect-a-repository) for any trusted scan associations. The importer cannot infer the repository or mode of old shared reports. Before restoring an active mode, use `connect` to preview the numeric `githubId`. Confirm it against the original repository and add it to the reviewed settings. Older files without this field use name-based App access. Reconfirm the bot and approvals. Keep the original provider, policy, components and draft checks for pending jobs. A policy or model change can block them.

## Connect a repository

Install a GitHub App on the approved repositories. Keep its private key in an owner-only file outside the checkout. Set `GH_APP_ID` and `GH_APP_PRIVATE_KEY_PATH` on the trusted worker, in the environment or its private `.env`. Set `SEMGREP_DEPLOYMENT_ID` and supply a Web API token via `SEMGREP_API_TOKEN` or the existing `SEMGREP_APP_TOKEN`. The worker mints and refreshes its own repository-scoped installation tokens. Retire the old `GH_READ_TOKEN` and `GH_PUBLISH_TOKEN` launcher settings.

| Operation | GitHub App repository permissions |
| --- | --- |
| Connect, inspect, verify | Contents read. Actions read is optional for workflow IDs during discovery. |
| Publish | Contents and Pull requests write, Actions and Checks read |

```sh
npm run connect -- owner/repo
npm start -- owner/repo
```

Use GitHub’s exact repository spelling. Connection prints missing permissions by mode and matches one [active Semgrep project](https://docs.semgrep.dev/api-reference/v2/projectsservice/list-projects) and its [primary branch](https://docs.semgrep.dev/api-reference/v2/projectsservice/get-branch) to GitHub’s default branch. It previews supported languages, roots, owners, individual reviewers, commands and draft jobs without running repository code. Review `unresolvedWorkflows` and check manual, matrix and reusable jobs separately. An empty suggestion list does not establish that draft checks are unnecessary. Only the identity and safe defaults are saved for new repositories. Reconnect to compare the saved settings with current suggestions. The command leaves existing settings intact. New connections pin `githubId`. Keep this ID when editing settings. A replacement repository with the same name cannot use that connection.

To edit a connected repository, export its current settings to a new private file. Use the [example](worker.example.json) for the component and draft check fields. Keep credentials out of the JSON, commands and test evidence. Never accept configuration from a target checkout.

```sh
umask 077
npm run --silent configure -- --show owner/repo > .state/service.json
# Review and edit .state/service.json on the trusted host
npm run configure -- .state/service.json
```

Applying a file replaces that repository’s settings. Future runs use SQLite. `npm start` selects the only registered repository or takes an explicit name. With no registered rows, bare `npm start` can register the trusted `.state/worker.json` or `REMEDIATION_CONFIG` once, with scheduling off. With existing rows and no name argument, an explicit `REMEDIATION_CONFIG` must match its repository’s saved settings except for `scheduled`. Apply reviewed differences with `configure` first. If legacy ledgers exist, migrate first.

- Compare [scan](https://docs.semgrep.dev/api-reference/v2/scansservice/list-scans) and [issue](https://docs.semgrep.dev/api-reference/v2/issuesservice/list-issues) responses against the account. An issue needs open untriaged status, the exact rule path and current reported location.
- Where an issue lacks exact association or source lines, trusted CI can provide `<directory>/reports/<scan-id>.json`. Use the `directory` printed by connect or configure for that repository and mode. Include `scan`, `commit` and an `issues` array of `id`, `matchBasedId`, `rule`, `path`, `line` and `signature`. Use the span signature from `parseReport` in `src/semgrep.ts` on the original scan. The worker skips ambiguous records and runs a complete local Pro baseline.
- Set disjoint component roots, owners, individual reviewers, test directories and build and test commands as argument arrays. Each check starts in a clean, network-disabled container. Pin an image containing the toolchain and offline dependencies. Provide exact output lines that prove tests ran. Check timeouts are milliseconds.
- `timeoutMinutes` limits draft CI and recovery waits. `runMinutes` limits active work per repository across both passes of one invocation, defaulting to 30 minutes. Allow time for scans, model requests and verification. A repository timeout leaves committed work for the next invocation, including any completed diagnosis groups for an unfinished scan.

## Rollout

1. Start with one repository in `inspect`. Run `npm start` and reconcile the latest completed scan, including skipped IDs in `scans`. No source goes to a model. Keep `scheduled` false.
2. Approve the source boundary and [providers](#choose-a-model), verify the offline checks and set `sourceApproved` and `checksApproved` to true. Apply `verify` and confirm local fixes. Each mode has independent history.
3. Test `publish` only in an authorized pilot. Isolate push and PR workflows from secrets and write permissions, protect the base through handoff and restrict writes to the worker branch. Confirm `isolatedCI` and `protectedHandoff` after testing those controls. Check the App bot login and each individual reviewer.
4. Set `draftChecks` to every required Actions job by check App ID, workflow ID, PR event and exact job name. An explicit empty array authorizes immediate review where no draft checks are required. Missing, skipped or ambiguous evidence cannot authorize promotion. Confirm failed CI, a blocked repair, and exactly one review request across a restart. Stop at human review.
5. When authorized, apply `scheduled: true` for one pilot and have a trusted host timer invoke `npm run schedule` from this directory every five minutes. This command runs one batch and exits. It checks outstanding drafts across enabled rows before any new generation. Manual runs, setup and batches share one exclusive lock. Avoid overlapping invocations. Monitor nonzero exits, blocked jobs and deadlines. Add a second repository only after validating recovery.
6. Pause a repository by applying `scheduled: false` to its current settings. To stop all automation, disable the timer and revoke App access. Preserve the private database, reports and Git objects.

## When a model request fails

No retry configuration is needed. Flue handles temporary errors within the 180-second request deadline. Check the private `scans` table for skipped diagnoses after a nonzero exit. A new eligible scan may reconsider them. Restarting the schedule does not retry a completed scan.

For a blocked proposal, check `failureStage`, `last` and `attempts`. A confirmed `Model temporarily unavailable` block can [resume on a fresh scan](architecture.md#recovery) with the same model, policy and clear draft ownership. For `Model unavailable`, check the selected provider’s access and credentials. A rejected key or unknown failure stays blocked. A timeout or lost child reply keeps the reserved attempt.

Disable scheduling and revoke App access to stop. Keep the Git objects, scan records and history private for reconciliation. Never clear history to reset retry budgets.
