# Remediation agent

- Read [docs/architecture.md](docs/architecture.md) before changing the architecture, workflow, or permissions.
- Whenever the architecture changes, update that document and any affected instructions in this file in the same change.
- Use [setup](docs/setup.md) for configuration and [testing](docs/testing.md) for evals.
- Add a failing test first. Run `npm run build` and `npm test` after changes.
- Keep secrets and run data out of Git. Never publish during tests or approve, merge, or deploy a fix.
