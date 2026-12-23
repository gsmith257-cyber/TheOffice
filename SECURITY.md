# Security

## Report a problem in private

Use [Report a vulnerability](https://github.com/gsmith257-cyber/TheOffice/security/advisories/new). Only the maintainers can read it. Please don't open a public issue or pull request for it.

Say what you did, what happened, and what an attacker gains. A failing test is the best report.

This is a volunteer project with no bug bounty. The maintainers answer as soon as they can, and credit you in the advisory unless you ask them not to.

## What counts

TheOffice lets AI agents spend money and write to customers, inside limits that code enforces. So a problem is serious when it lets an agent, a customer, or a stranger:

- move money, send a message, or publish something without the approval its rule asks for
- keep acting after the owner stops the company
- change or hide a record in the audit trail
- read a secret, or another business's or customer's data
- run code outside the sandbox, or change what CI runs or publishes

The [gate register](docs/spec/15-gates.md) lists every rule with its test. A way round any gate counts.

## What doesn't

- The fakes in tests and the nightly rehearsal, and the sample data of `pnpm demo`. They hold no real credential.
- Attacks that start with the owner's passkey, the owner's key, or root on the host.
- Something the [status page](docs/spec/13-status.md) already lists as not built.

Test only against your own copy. Never test against somebody else's deployment, or a real Stripe, Microsoft or bank account that is not yours.

## Versions

There are no releases yet. Fixes land on `main`.
