# Flue Remediation Agent

## Keep documentation current

- Read [docs/architecture.md](docs/architecture.md) before changing the architecture, workflow, or permissions. Update it and any affected instructions here in the same change.
- Update the [README](README.md) when prerequisites, commands, modes, or reviewer-facing behavior change. Keep configuration details in [setup](docs/setup.md) and evaluation criteria in [testing](docs/testing.md).

## Verify changes

- Start behavior changes with a failing test. Run `npm run build` and `npm test` after changes.
- Keep offline checks in `test/evals/` credential-free. Use `npm run evals:benchmark -- --scripted` to verify reporting without paid calls. Live evals (`npm run evals` or `npm run eval`) use credits. Run one suite at a time and simulate GitHub delivery.
- Keep live scenarios in `src/evals/`. Use the existing grader once per trial. Preserve first scorecards, version changed graders and keep scripted, replay and live results separate. Follow [testing](docs/testing.md) for comparisons and CI reporting.

## Preserve safety boundaries

- Keep `inspect` as the default. It sends no source to a model. Both `verify` and `publish` require `sourceApproved` and a provider permitted by `approvedProviders`. Configurations without a list permit MiniMax only. The worker may write to GitHub only in `publish` mode.
- Use the same model for diagnosis, repair and retries. Keep provider credentials inside `src/model.ts` and pass only the selected key to Flue. Stop on configuration errors and never fall back to a different provider.
- Keep fixed instructions in `src/agents/prompts.ts` and tool permissions and validation in code. Let Flue handle provider retries. Release a repair attempt only on a validated pre-decision failure. Split only after two confirmed failed checks.
- Accept any catalog model from an approved provider. Keep representative offline tests for diagnosis and patch submission through Flue.
- Keep credentials and run data (`.env` and `.state/`) out of Git. Only aggregate summaries belong in CI. Never upload reports, source, tool payloads or logs. Never publish during tests.
- Stop at human review. Never approve, merge, or deploy a remediation PR.
