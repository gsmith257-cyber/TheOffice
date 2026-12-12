# Synthetic checks

Build plan PR-12e. The hourly synthetic checks of [QA and tickets](../../docs/spec/16-objectives-and-delivery.md#qa-and-tickets): page loads, signup and checkout, each a list of pages with the status and text each must answer.

| File | Does |
|---|---|
| `checks.json` | the checks, with the severity and what an S1 breaks for each |
| `run.ts` | runs the checks against a site through one `get`; a failed check carries the step, the status and the missing text as its ticket's evidence |
| `site/` | the fixture site, Quiet Hours Audio, that the tests and the nightly rehearsal serve |

The checks run as the `synthetic.hourly` cycle of the [operating loop](../../docs/spec/14-operating-loop.md#cycles): `checkSites` in `packages/control/loop/store.ts` through `releases.hourly` in `packages/control/delivery/release.ts`. A failure files a ticket, or keeps the open one, and a failure within an hour after a release, or at the first run that checks it while it serves, rolls the release back and opens an S1. A run rolls back only the venture's latest release, once. One venture whose run fails stops no other venture's checks; the run then fails, naming it.

## Status

The checks run only in tests. The `Sites` port, which hands `run.ts` each operating venture's live site, and the cycle's `releases.hourly` port are unwired in the running processes. [PR-17](../../docs/spec/13-build-plan.md#pr-17-nightly-rehearsal) wires both.

## Live steps (operator)

Both steps are blocked on PR-17's wiring.

1. Wire `get` to an HTTPS fetch of each operating venture's live site and checkout in the processor's test mode, and start the `synthetic.hourly` cycle.
2. Break a fixture venture's checkout page and check that the next run files an S1 that holds checkout.
