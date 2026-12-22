# Flue Remediation Agent

Flue Remediation Agent turns eligible Semgrep Code findings into **draft GitHub pull requests**. Each draft explains the fix and records which checks passed on the proposed commit.

The TypeScript worker uses Flue and MiniMax to propose source changes. It reruns Semgrep Pro, builds the patched commit and runs the repository’s tests before opening a draft. The agent never approves or merges a PR.

## Quickstart

With Node.js 24.14 or later, npm and Git installed, run these commands from the repository root.

```sh
npm ci
npm run build
npm test
```

The tests replay all 15 scenarios offline with scripted responses. They require no Docker, API keys or target repository. You can also run the grouping example on its own.

```sh
npm test -- evals/runner.test.ts -t E06
```

E06 passes when the worker groups five vulnerable SQLite lookups into **one simulated draft** and requests review once.

## How a finding reaches review

1. **Reproduce the finding.** The worker checks the scanned commit against the default branch and confirms the rule and source location locally.
2. **Plan the fix.** The agent inspects the affected code and its callers. It groups findings that share a cause or repair pattern, including duplicate findings in identical sibling files. It can abstain when the code is already protected.
3. **Verify and retry.** The targeted findings must disappear without new matches. The build and tests run in isolated containers. Retries start from the original source with scoped feedback from the previous patch. Each issue gets up to three attempts, including failed draft CI checks.
4. **Request review.** The draft shows the rationale, changed files, rule IDs, commit and test evidence. The worker waits for required GitHub Actions checks before requesting human review.

## Connect a repository

Installation leaves scheduling and publishing disabled. Follow the [setup guide](docs/setup.md) to configure one repository using the [example configuration](docs/worker.example.json). Start in `inspect` mode.

| Mode | What the worker does | Sends source to MiniMax | Writes to GitHub |
| --- | --- | --- | --- |
| `inspect` (default) | Reproduces findings locally | No | No |
| `verify` | Generates and tests local fixes | Yes | No |
| `publish` | Opens verified drafts and requests review | Yes | Yes |

`npm start` processes one cycle and exits. For continuous operation, schedule that command from a trusted directory outside the target repository.

To pause automation, disable the schedule and revoke the publisher token. Preserve the private `.state/` directory so the worker can resume outstanding repairs.

## Evaluate the agent

After [setting up Docker, credentials and rules](docs/setup.md#local-prerequisites), run `npm run eval` to test the 15 scenarios with live MiniMax and Semgrep Pro. This consumes model credits and simulates GitHub delivery. Local scorecards in `.state/scorecards/` cover understanding, remediation, correctness, autonomy and delivery.

See the [scenario list and scoring guide](docs/testing.md) or explore the [architecture and trust boundaries](docs/architecture.md).
