# The checks' fixture site

Build plan PR-12e. The synthetic checks themselves, `checks.json` and their runner, are in [`packages/control/checks/`](../../packages/control/checks/README.md), because `control`'s main runs them and no production main imports anything under `rehearsal/` (F8). This folder keeps what only the tests and the nightly rehearsal use.

| File | Does |
|---|---|
| `run.ts` | serves a site's files as the checks' `get` (`serveFiles`, `siteFiles`), and re-exports the runner for the tests that run the checks against the fixture |
| `site/` | the fixture site, Quiet Hours Audio, that the tests and the nightly rehearsal serve |
