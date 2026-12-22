# Compliance in control

Build plan PR-14: cases, playbooks with tests, and the launch gate from [legal and compliance](../../../docs/spec/11-legal-compliance.md). The playbooks, templates and cited sources are data in [`playbooks/`](../../../playbooks/).

| File | Holds |
|---|---|
| `venture.ts` | what the gate reads about a venture, and the offer digest (G-49) |
| `checks.ts` | the launch-gate checks, each a pure function that names every reason it fails |
| `library.ts` | the cited sources, the legal templates and their rendering, and counsel's confirmation status |
| `playbook.ts` | the playbooks, their tests and the playbook lint |
| `cases.ts` | cases on Postgres: open with a hold, decide, refer, reopen (G-48). `decideTerms` is a role's own decision, which says what a vendor's terms allow, and `ownerDecidesCase` is the owner's record of the human decision on a referred case (L145). A review date is a local day: `dayAfter` counts from the run's day in `ctx.tz`, the loop's time zone, as `reopenDue` reads it |
| `gate.ts` | gate runs, launch blockers and the checkout behind them (G-49). `openCheckout` answers `checkout_held` while an open S1 holds the venture's checkout, read before the call or from the executor's `blocked` answer. `launchOf` is the authority's `launch` source for a campaign: the blockers of the business's latest registered offer, or `no_offer` (L41) |
| `launch.ts` | a venture's own offer (L133): `fileOffer` for the GM's terms, `checkOffer` for the run Compliance asks for on QA's release check, and `launches`, which says what waits on whom for the inbox and the `launch_gate` view. The documents are rendered from the terms, never filed |
| `offers.ts` | the offer registry a passing gate run writes, with the whole offer in its `terms`, and each sale's refund window from it |
| `country.ts` | the refund for a sale billed outside the checkout countries (G-51) |

```sh
pnpm --filter @theoffice/control-compliance test       # tsc, the checks and the playbook lint
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-compliance test:db
```

No migration: cases use `compliance_case` and `hold`, and a pass is the launch case's `case.decided` event.

## Operator steps

These need counsel and production, so builders do not run them.

1. Counsel reads each entry of `playbooks/sources.json` against its current official text. For an entry with no quote, counsel supplies the text and the date read.
2. Counsel reads each template in `playbooks/templates/`.
3. For each one confirmed, the operator fills its `counsel` record in a pull request: `{"confirmed_by": "<name>", "confirmed_on": "<YYYY-MM-DD>", "sha256": "<hash>"}`, where the hash is `sha256` of the quote or of the template file, as `library.ts` computes it. A changed quote or template reads as unconfirmed again.
4. Until every source and template the passing playbooks use is confirmed, `launchBlockers` in production names each one, so no production checkout opens and no production campaign sends.
