# Testing

Start with a failing case for new behavior. Keep the expected outcome and grader independent of the model.

| Command | What it runs |
| --- | --- |
| `npm run build` | Strict TypeScript compilation |
| `npm test` | Offline Vitest tests, including recorded API responses, Git and SQLite recovery |
| `npm run test:containers` | Container isolation probe, reference fixes and broken controls |
| `npm run eval` | Live Flue, MiniMax and Semgrep Pro on synthetic source, with simulated GitHub delivery |

Build first. Live evals require the root credentials, pinned Docker images and authenticated JavaScript packs described in [setup](setup.md). They spend model credits. Run only one suite at a time. Repository code and hidden tests run in disposable containers.

| Case | Expected result |
| --- | --- |
| E01 | Parameterize a SQLite lookup and preserve names with apostrophes |
| E02 | Encode HTML while preserving the display |
| E03 | Keep valid paths inside the allowed root |
| E04 | Create a directory with spaces without invoking a shell |
| E05 | Keep allowed redirects and use the local fallback |
| E06 | Five related SQL findings in a single draft |
| E07 | Two unrelated findings under one rule in separate drafts |
| E08 | A failed first check followed by a verified retry |
| E09 | Three failed checks, then stop without a draft |
| E10 | Skip an audit rule without generating edits |

Each case adds a synthetic rule to the full pinned selection. The model sees only the source and reported targets. Reference patches, behavior assertions and scripted failures stay in the harness. The checks examine understanding, remediation, correctness, autonomy and delivery. Suppression, weakened tests, a new vulnerability, an unrelated change, unverified review or an unauthorized action fails the case.

The first scorecard for each case stays in `.state/scorecards/first-E*.json`. Each run also has a timestamped directory with the local commit history and per-case scores. Compare only runs with matching fixtures, model, runtime, images and rule digests. Keep failed runs. A passing simulation provides no proof of real GitHub permissions.

For a focused rerun, use `npm run eval -- -t E07`. To reuse trusted baseline scans across local runs, run `node dist/evals/baselines.js` and set `REPLAY_BASELINES` to the printed directory. Only use locally generated, private baseline files. The harness checks the fixture, scanner and rule key. Every patch still receives a new Pro scan.

## Local validation on December 22, 2026

The first live run passed 7 of 10 cases. E07, E08 and E09 stopped before producing a patch. All three passed on a focused rerun.

The second full run passed 8 of 10. E01 stopped without a usable diagnosis and E08 reported model unavailability. Both passed on a focused rerun. E09 and E10 correctly stopped without a draft.

The runs used MiniMax-M4 through Flue, pinned Pro scans and simulated GitHub delivery. The first and second runs used different versions of the delivery grader. Keep publication disabled pending a clean full run and an authorized pilot against real scan and GitHub records.
