# Microsoft 365 mail connector

`@theoffice/connector-m365-mail` is build plan [PR-11](../../../docs/spec/13-build-plan.md#pr-11-microsoft-365-mail-connector): one instance per business, with the business's own Entra app, which Exchange RBAC for Applications scopes to its shared mailbox ([security](../../../docs/spec/07-security.md#microsoft-365-isolation), [connectors](../../../docs/spec/08-connectors.md#microsoft-365-mail)).

| File | Holds |
|---|---|
| `manifest.json` | the operations: a delta round per folder, a reply, the Sent Items lookup by key, and subscription create and renew. Every other Graph route is refused by the executor's `guard`. |
| `mail.ts` | the data shapes (`InboundMessage`, `Cursor`, `Footer`), the adapter for a `mail.send` reply, the data-flow check and the footer check (G-50) |
| `inbound.ts` | subscriptions, notification checks against the stored clientState hash, the lifecycle table, and the delta round |
| `link.ts` | the one parser of `@odata.nextLink` and `@odata.deltaLink`. It follows the executor's `callFromLink` contract and becomes a re-export of it. |
| `store.ts` | `recordRound`, as `office_executor`: a delta round's messages and its new cursor in one transaction. `openTasks`, as `office_control`: one `mail.inbound` task per new message, owned by the business's GM. This is the smallest seam for PR-12a's task system. |
| `isolation.ts` | the isolation test and the tenant-wide `Mail.*` scan the operator runs, per [the runbook](../../../docs/runbooks/m365-bootstrap.md) |
| `mail.db.test.ts` | the build plan's Result, the Unit item through control, and the gate tests of G-16, G-23, G-27 and G-50 |
| `fake.ts` | a fake Graph tenant: per-app mailbox scopes that answer 403 outside them, two-message delta pages, a lost reply answer, a hostile link |

## The data, in order

1. **Subscription**: one per mailbox folder, with only the SHA-256 of its clientState stored. A notification wakes a delta round and carries nothing the connector trusts.
2. **Cursor**: the `$deltatoken` that closed the last complete round. A failed round keeps the old cursor, and the repeat adds nothing because messages are keyed by Graph id.
3. **Inbound message**: sender, Reply-To kept apart, subject, body and its hash, labelled `untrusted`. It can open a task; it cannot change a registry.
4. **Reply**: a `mail.send` whose `thread` names the inbound message and the connector it came through. The adapter refuses it before any call when the data-flow table forbids a data class for the recipient, when there is not exactly one recipient, when the stored body does not hash to the approved `body_sha256`, or when the footer lacks a part. It sets `toRecipients` itself, so Graph never follows a Reply-To an outsider chose.

## Idempotency

Graph keeps no idempotency keys. The reply carries the capability's key in a single-value extended property, and `sent.lookup` finds the Sent Items copy by it. The executor never resends a write, so after a lost answer it looks the reply up until `retry.max_landing_seconds` passes. Graph answers a reply with 202 and documents no landing bound; the 3600 seconds in the manifest is a guess for the operator to check in the live test.

## Left to later pull requests

- The HTTP transport that mints the app's token and adds Graph's `Prefer: odata.maxpagesize` header: PR-17's vault binding.
- The webhook endpoint that receives notifications, and the cycle that renews subscriptions and runs the isolation test weekly: PR-09a's loop. `notifications`, `dueForRenewal` and `isolationReport` are what they call.
- The unsubscribe endpoint that writes `mail_suppression`, the outbound body store behind `Config.body`, and the confirmation link for a new `customer_contact`.
