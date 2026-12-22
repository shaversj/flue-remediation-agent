# Flue Remediation Agent

## Keep documentation current

- Read [docs/architecture.md](docs/architecture.md) before changing the architecture, workflow, or permissions. Update it and any affected instructions here in the same change.
- Update the [README](README.md) when prerequisites, commands, modes, or reviewer-facing behavior change. Keep configuration details in [setup](docs/setup.md) and evaluation criteria in [testing](docs/testing.md).

## Verify changes

- Start behavior changes with a failing test. Run `npm run build` and `npm test` after changes.
- Keep offline tests credential-free. Live evals (`npm run eval`) use model credits and simulate GitHub delivery. Run one suite at a time.

## Preserve safety boundaries

- Keep `inspect` as the default. It sends no source to MiniMax. Both `verify` and `publish` require source approval. The worker may write to GitHub only in `publish` mode.
- Keep credentials and run data (`.env` and `.state/`) out of Git. Never publish during tests.
- Stop at human review. Never approve, merge, or deploy a remediation PR.
