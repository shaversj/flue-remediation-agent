# Flue remediation agent

A scheduled TypeScript worker turns eligible Semgrep Code findings into verified GitHub drafts. MiniMax proposes source edits through Flue. The worker runs Semgrep Pro, builds and tests the exact patch, then waits for draft checks before requesting human review.

```sh
npm ci
npm run build
npm test
```

The default mode only inspects scans. No repository, schedule or publisher is enabled by installation.

- [Architecture and trust boundaries](docs/architecture.md)
- [Setup and pilot checklist](docs/setup.md)
- [Tests, live evals and scorecards](docs/testing.md)

To pause, disable the scheduler and revoke the publisher installation token. Preserve private state to reconcile outstanding drafts. The worker never approves or merges a PR.
