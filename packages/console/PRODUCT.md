# Product: TheOffice owner console

Written with impeccable's `init` from the build plan and the spec. No interview could run in the builder session, so each fact below comes from the documents it names, and the inferences are marked.

## Platform

web. A desktop browser for the weekly batch, and a phone for a stop (inferred from the [owner's week](../../docs/spec/14-operating-loop.md#the-weekly-batch)).

## Users and jobs

One user, the owner, who supplies the capital and signs every rule ([charter](../../docs/spec/01-charter.md)).

- See free cash and the envelopes, and whether anything is stopped.
- Approve or reject the requests only the owner may decide.
- Work through the weekly batch in about 30 minutes, highest blocked value first, with a timer that charges the minutes.
- Stop a business, an entity or the portfolio at once, and resume once reconciliation is clean.
- Sign standing authorizations and policy versions after seeing their effect.
- See whether the operating loop runs: each cycle's last run and the open watchdog alerts ([build plan PR-09a](../../docs/spec/13-build-plan.md#pr-09a-loop-cycles-watchdog-and-dead-mans-switch)).

## Constraints

- The console writes nothing. Every command goes to `control`, which may refuse it, and the console shows the reason.
- Every money figure is treasury's own `derive()`. The console never estimates.
- An approval or signature covers exactly what the page showed.

## Voice

Plain and exact. Controls name their action ("Approve", "Stop Quiet Hours Audio"). A refusal names control's reason.
