# Microsoft 365 mail connector

`@theoffice/connector-m365-mail` is build plan [PR-11](../../../docs/spec/13-build-plan.md#pr-11-microsoft-365-mail-connector): one instance per business, with the business's own Entra app, which Exchange RBAC for Applications scopes to its shared mailbox ([security](../../../docs/spec/07-security.md#microsoft-365-isolation), [connectors](../../../docs/spec/08-connectors.md#microsoft-365-mail)).

| File | Holds |
|---|---|
| `manifest.json` | the operations: a delta round per folder, the three calls of a reply, the Sent Items lookup by key, the Drafts lookup by key and a draft's deletion, and subscription create and renew. Every other Graph route, the one-call reply included, is refused by the executor's `guard`. |
| `mail.ts` | the data shapes (`InboundMessage`, `Cursor`, `Footer`), the adapter for a `mail.send` reply, the data-flow check and the footer check (G-50) |
| `inbound.ts` | subscriptions, the change-notification `webhook` (validation, clientState check, lifecycle events), the lifecycle table, and the delta round |
| `link.ts` | a re-export of the executor's `callFromLink`, the one parser of `@odata.nextLink` and `@odata.deltaLink` |
| `store.ts` | `recordRound`, as `office_executor`: a delta round's messages and its new cursor in one transaction, with any message it or Postgres refuses set aside. `openTasks`, as `office_control`: one `mail.inbound` task per new message, owned by the business's GM. This is the smallest seam for PR-12a's task system. `approvedBody`, as `office_executor`: the approved body from `mail_body`, which is `Config.body`. |
| `unsubscribe.ts` | the signed unsubscribe link the adapter puts in each reply's footer, and the endpoint: a GET shows a confirmation form, and only a POST writes `mail_suppression`, as `office_control` (G-50) |
| `isolation.ts` | the isolation test, the tenant-wide scan for grants that read mail or can grant it, and the check of every app's Exchange RBAC for Applications grants, which the operator runs per [the runbook](../../../docs/runbooks/m365-bootstrap.md) |
| `live-reply.ts` | the runbook's live reply test: a reply to a mail with a Reply-To, its Sent Items copy found by key, and the time it took to land |
| `mail.db.test.ts` | the build plan's Result, the Unit item through control, and the gate tests of G-16, G-23, G-27 and G-50 |
| `fake.ts` | a fake Graph tenant that replies as Microsoft Learn describes: per-app mailbox scopes that answer 403 outside them, two-message delta pages, reply drafts, lost answers, hostile links |

## The data, in order

1. **Subscription**: one per mailbox folder, with only the SHA-256 of its clientState stored. A notification wakes a delta round and carries nothing the connector trusts.
2. **Cursor**: the `$deltatoken` that closed the last complete round, and the `$skiptoken` a round that stopped at its page limit goes on from. A failed round keeps the old cursor, and the repeat adds nothing because messages are keyed by Graph id. When Graph answers that it no longer holds the token (410, or a 4xx whose code or nested `innererror` code names the sync state, such as `syncStateNotFound`, in any case), the round starts again as a full sync, once, and the failed call spends none of the round's pages, so even a one-page round saves the full sync's progress. The transport throws a Graph error with its `status`, `code` and `innererror`.
3. **Inbound message**: sender, Reply-To kept apart, subject, body and its hash, labelled `untrusted`. It can open a task; it cannot change a registry. A sender that is not one mail address, such as an Exchange X.500 name, is stored as null: the message still opens a task, and control refuses a reply to it as `unknown_lead`. A sender with a control or bidi character is not one mail address. The subject, body and Internet message id lose every NUL, which Postgres text cannot hold. A received time Postgres cannot store gives way to the sent time. `recordRound` sets aside a message it refuses (a lone surrogate, or no time in the years 1 to 9999) or Postgres refuses (a data exception, a failed check, or a Graph id too long for its index), in `mail_set_aside` with the reason, keyed by the SHA-256 of its escaped Graph id, and stores the rest of the round and its cursor, so one message never stalls its folder.
4. **Reply**: a `mail.send` whose `thread` names the inbound message and the connector it came through. The adapter refuses it before any call when the data-flow table forbids a data class for the recipient, when there is not exactly one recipient address, when the stored body does not hash to the approved `body_sha256`, or when the footer lacks a part. Graph's one-call reply goes to a Reply-To and adds recipients, so the adapter creates a reply draft, sets every recipient field to the resolved recipient, checks the draft Graph answers with, and only then sends it.

## Unsubscribe

The adapter renders each reply's footer itself: the business's disclosure and postal address from `Config.footer`, and an unsubscribe link signed for the reply's business and recipient with `Config.unsubscribe.key`. Opening the link shows a confirmation form and writes nothing, because mail gateways fetch links to scan them. Posting the form writes the suppression row.

This connector's JSON reply cannot carry the one-click headers: in JSON, Graph sets only custom headers whose names start with `x-` ([message resource type](https://learn.microsoft.com/graph/api/resources/message?view=graph-rest-1.0), read 5 December 2026). A reply sent as MIME could carry them, since `createReply` and `sendMail` take base64 MIME with its own Internet message headers, but Graph cannot then edit the draft's properties one by one, so the recipient update this adapter relies on would need its own MIME ([send MIME](https://learn.microsoft.com/graph/outlook-send-mime-message), [createReply](https://learn.microsoft.com/graph/api/message-createreply?view=graph-rest-1.0), read 5 December 2026). Learn does not say whether Exchange keeps a `List-Unsubscribe` header it is given, so a live send must show it first. Any send that carries the headers, through Graph's MIME or through SendGrid for a new message, also needs its DKIM signature to cover both of them, as RFC 8058 requires. Both headers of RFC 8058 carry the same signed link:

```text
List-Unsubscribe: <https://<unsubscribe host>/unsubscribe/<token>>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

The endpoint takes that one-click POST as it takes the form's.

## Idempotency

Graph keeps no idempotency keys. The reply draft carries the capability's key in a single-value extended property, and `sent.lookup` finds the Sent Items copy by it. The executor sends each of the reply's three calls once, each with its own `provider.called` row. Graph answers the send with 202 and no body, so the executor resolves it by that lookup, as it does after a lost answer, until `retry.max_landing_seconds` passes. Learn gives no landing bound; the 3600 seconds in the manifest stays until the runbook's live reply test measures it.

A reply that ends unsent can leave its draft in the shared mailbox: Graph answered it with the wrong recipients, or an answer was lost and the lookup confirmed no send. Before the executor records that end, it lists the Drafts folder by the reply's key and deletes each draft found, each call with its own `provider.called` row, so a crash repeats the cleanup on recovery. A person's draft carries no key and is never touched. `createReply` stamps the key through its `message` parameter, which takes any writeable property of the reply ([createReply](https://learn.microsoft.com/graph/api/message-createreply?view=graph-rest-beta), [Create single-value extended property](https://learn.microsoft.com/graph/api/singlevaluelegacyextendedproperty-post-singlevalueextendedproperties?view=graph-rest-1.0), read 5 December 2026), so a draft whose `createReply` answer was lost, which Graph addressed to the original's Reply-To, is deleted too. The runbook's live reply test fails if the real tenant drops that stamp. An owner stop also keeps these deletions.

## Left to later pull requests

- The executor wiring of the inbound calls. `deltaRound`, `createSubscription` and `renewSubscription` take a `Graph` whose `record` must finish before each call's `send`, so no call leaves without its record (G-70). In production the executor supplies both: `record` commits the call's `provider.called` row. PR-10's `call()` does this for the delta reads; the two subscription writes need a `writesWithoutCapability` entry there, and a migration that drops their `capability_operation` rows, which 0014 adds so that until then no record of them can skip an action request. Build plan [PR-09a](../../../docs/spec/13-build-plan.md#pr-09a-loop-cycles-watchdog-and-dead-mans-switch) owns this wiring, as G-70's row says.
- The HTTPS transport that mints the app's Graph token from the vault, and adds Graph's `Prefer: odata.maxpagesize` header: PR-17, with the executor's vault binding.
- Serving this connector's two public HTTPS endpoints together, `webhook` and `unsubscribeEndpoint`, and the mail subscription cycle that runs a delta round on each wake, renews subscriptions, and runs the isolation test weekly: PR-09a. Until it lands, the footer's link leads to no served endpoint, so no business goes live on this connector before PR-09a.
- A new message to a customer, which goes through SendGrid, and the confirmation link for a new `customer_contact` it would send: build plan [PR-11a](../../../docs/spec/13-build-plan.md#pr-11a-sendgrid-new-message-sender), as G-23's row says. Until it lands, control refuses customer mail with `no_sender`.
- Writing the approved bodies: PR-12's `mail.send` tool writes each drafted body into `mail_body` by its hash, as `office_control`. The adapter reads it through `approvedBody`, as `office_executor`.
