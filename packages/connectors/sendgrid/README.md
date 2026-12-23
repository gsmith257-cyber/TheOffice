# SendGrid connector

Build plan [PR-11a](../../../docs/spec/13-build-plan.md#pr-11a-sendgrid-new-message-sender). A business's new messages to its customers, transactional and marketing, go through SendGrid's v3 Mail Send from the business's authenticated domain, as [connectors](../../../docs/spec/08-connectors.md#microsoft-365-mail) says. A reply to inbound mail goes through the [Microsoft 365 connector](../m365-mail/README.md). The footer, the unsubscribe link, the data-flow check and the approved-body store are PR-11's, imported from `m365-mail`.

| File | Holds |
|---|---|
| `manifest.json` | two operations: `mail.send` (POST `/v3/mail/send`) and `messages.lookup` (GET `/v3/messages`, the Email Activity API), which finds a send by its key. The executor's `guard` refuses every other route. |
| `sendgrid.ts` | the adapter for a `mail.send` to a customer, and its `check`, which the executor runs on every request it builds, before `provider.called` |
| `contact.ts` | `recordContact`, as `office_control`: a customer's first address is confirmed, and a later one is `pending` with its own confirmation body stored in `mail_body` (G-23). The signed confirmation link, and its endpoint: a GET shows a form, and only a POST confirms. |
| `transport.ts` | the HTTPS transport, whose sandbox switch comes from the executor's environment |
| `live-sandbox.ts` | the operator's sandbox check, step 5 below |
| `fake.ts` | a fake SendGrid account that answers as the documents below say |
| `sendgrid.unit.test.ts`, `live-sandbox.unit.test.ts` | the adapter, the check, the links and the transport, without a database |
| `sendgrid.db.test.ts` | the build plan's Result and Unit items through control and the executor, `no_sender`, the launch gate, gates G-16, G-23 and G-50, and G-25's recipient binding (L47) with the executor's column grant (L51) |

## What a send can never do

SendGrid's [Mail Send reference](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send), read on 10 December 2026, lists four `mail_settings` filters that send past a suppression list: `bypass_list_management`, `bypass_spam_management`, `bypass_bounce_management` and `bypass_unsubscribe_management`. The adapter's `check` refuses a send that names any of them, enabled or not, or any other `mail_settings` key that starts with `bypass_`. It also refuses, before the provider call (G-50):

- any top-level key but `personalizations`, `from`, `subject`, `content`, `headers`, `mail_settings` and `tracking_settings`. So `asm`, `send_at`, `batch_id`, `template_id` and the rest never go.
- `mail_settings` other than sandbox mode as the adapter set it and SendGrid's own footer off.
- tracking turned on. Click tracking would rewrite the unsubscribe and confirmation links, and subscription tracking adds a link that skips the business's own list.
- recipients other than the one address the executor hands it, a key other than the send's own, a `from` other than exactly the business's sender, or a `subject` that is not one line of 1 to 200 characters, as the approved body's first line is. A CR or LF in it would start another header.
- headers other than `List-Unsubscribe` and `List-Unsubscribe-Post` with the footer's link (RFC 8058). An `X-SMTPAPI` header cannot carry a bypass filter.
- content other than exactly one `text/plain` part, with no key but `type` and `value`, that carries PR-11's disclosure, postal address and unsubscribe link.

So every key the check lets through, at any depth, is one the adapter sets. The check does not compare the text with the approved body: it runs synchronously, and the body store is read asynchronously. The approval's digest names the body, and `write` renders it.

The executor checks `mail_suppression` when it claims the capability, as it does for a reply.

The stored action holds no address (G-25). It binds the `customer_contact` row control chose, by its `seq` in `contact`, and that row's address by `recipient_sha256`, which the digest covers. The executor reads the row at send time and refuses `recipient_missing` or `recipient_mismatch` before any provider call; otherwise it hands the adapter the address with the action, and `dataFlowProblem` checks the hash again ([approval binds the whole action](../../../docs/spec/04-authority.md#approval-binds-the-whole-action)). A contact row is never rewritten or removed, so a message approved before a contact change still goes to the address its approver approved. `office_executor` reads only `business`, `customer`, `seq` and `address` of `customer_contact`.

## A new contact

A customer's first address is the contact on file. Any other address, one on file before included, is a contact change: it is recorded `pending`, with `confirmation_sha256`, the hash of its confirmation body (migration 0028). The body carries a random reference, so each change has its own body, hash and link, and the database refuses a second contact with a hash already on file. It names the new address only masked, as `j***@g***.com`, so its owner can spot a change they did not ask for and no stored or sent body holds the address (L58, G-25). The latest contact given again changes nothing. A customer's contacts are a history, and the latest is the one with the latest `recorded_at`, then the one recorded last (`seq`). The database numbers `seq`: control's insert grant leaves it out, so control cannot choose it. Control does supply `recorded_at`, so a contact given at an instant before the latest stays history and changes nothing. `recordContact` answers the customer's latest contact after the call, as control routes mail, so a pending answer's hash is the one confirmation body control lets through. While the latest contact is pending, control lets only that body through, and sends it to the latest confirmed address. The adapter replaces the body's `{{confirm}}` marker with a link signed for the business, the customer and the body's hash. The link is signed with its own key, derived from the unsubscribe key with HKDF-SHA256 under the label `theoffice G-23 confirmation link`, so neither kind of link passes for the other. Only a POST to the link confirms the contact, and only while it is the latest contact, by the order control routes mail by. A POST of a link for an earlier change answers 409, that a newer change replaced it, and writes nothing. The confirming update changes only a pending row, so a second POST, even one that read the row before the first committed, leaves `confirmed_at` as the first set it. The POST takes the chain heads' lock, so it writes nothing while writes are [frozen after a restore](../../../docs/spec/07-security.md#backups-restore-and-replay). The mail host serves it at the `confirm` path beside the unsubscribe route.

## Sandbox mode

A SendGrid key has no test mode of its own, so development's test mode is SendGrid's sandbox mode, which validates a send and delivers nothing. The adapter reads the mode from its manifest's environment, and the transport from the executor's, which the executor's load matches to the manifest's (G-24). A development manifest sends every message in sandbox mode, and a production one never does. Each transport refuses a send in the other mode before it leaves.

## Idempotency

Each send carries its idempotency key in `personalizations[0].custom_args.office_key`. SendGrid accepts a send with 202 and keeps no key of its own, so the executor never resends it. After a lost answer or a 5xx, it looks the send up in Email Activity by `unique_args['office_key']="<key>"` until the manifest's landing bound. Email Activity needs SendGrid's paid history add-on, which keeps 30 days of events. In sandbox mode SendGrid answers 200 and makes no Email Activity event.

## Operator steps

A builder holds no SendGrid key, so the sandbox send is an operator step. Builders run `live-sandbox.ts` against the fake in `live-sandbox.unit.test.ts`.

1. Create the business's SendGrid account with the owner's login, with a recovery address outside the business's sending domain, and confirm SendGrid on the console's Accounts page ([account directory](../../../docs/spec/07-security.md#provider-accounts-belong-to-the-owner)). One confirmation covers every business's account under that login.
2. Authenticate the business's sending domain (SPF and DKIM), and set the business's sender to an address on it.
3. Add the Email Activity history add-on. Without it, a send whose answer was lost stays ambiguous until a person checks.
4. Create an API key with only Mail Send and Email Activity read, and store it in the vault as `sendgrid/api-key`.
5. Run the sandbox check: `SENDGRID_API_KEY=<key> node packages/connectors/sendgrid/live-sandbox.ts --from <sender> --to <a test address>`. It sends a new message and a confirmation link with sandbox mode on, through a transport that refuses any other send, and passes when SendGrid validates both with 200. SendGrid delivers nothing. Its JSON report holds each request as it left, without the key, and SendGrid's answer to it, which the build plan's Live item asks to record. Attach the report to the go-live.
6. Nothing sets the connector `live` by hand. `control`'s minute pass moves it `tested`, then `live`, on its first landed call, since SendGrid needs no owner bootstrap ([connector rows](../../../docs/spec/03-domain-model.md), L74). Control refuses that business's customer mail with `no_sender` only while the business has no SendGrid connector the executor serves: a `live` one, or, while the venture incubates, its `approved` or `tested` one (L69).

G-23's flow runs outside tests since build plan [PR-17](../../../docs/spec/13-build-plan.md#pr-17-nightly-rehearsal): [authority's](../../../docs/spec/04-authority.md#data-flow-table) contact change is the action kind `customer.change_contact`, and the GM's approval records the pending contact through `recordContact` ([`packages/control/tools/contact.ts`](../../control/tools/contact.ts)). The executor's public host forwards `/confirm` to control's port, where `confirmEndpoint` answers: a GET shows the form, and only a POST confirms.

## Left open

- The launch gate. `launchBlockers` takes an offer, and no registry maps a business to its offer yet. So control asks `Config.launch` for every new message but a confirmation link, and refuses with `launch_gate` when nothing wires it. Control's process does not wire it, so the only customer message control lets through is a confirmation link, until something wires `Config.launch` from the venture's declared offer. The recommended follow-up entry, in [PR-11a's section](../../../docs/spec/13-build-plan.md#pr-11a-sendgrid-new-message-sender) of the build plan, adds a `purpose`, `transactional` or `campaign`, to `mail.send` under the digest, so a transactional message that names an order or charge of the customer skips the gate.
- The footer and the sender come from the `mail_footer` view through m365-mail's `mailIdentity`; a business with no sender or no postal address on file is refused before the call.
- Reconciliation. The adapter has no `effects` window read, so the audit job reports SendGrid as a gap (`LAUNCH_GAPS` in [`reconcile.ts`](../../audit/reconcile.ts)). SendGrid's [Filter all messages](https://www.twilio.com/docs/sendgrid/api-reference/email-activity/filter-all-messages) and [Email Activity guide](https://www.twilio.com/docs/sendgrid/for-developers/sending-email/getting-started-email-activity-api), read 17 December 2026, show why: a request lists at most 1000 messages and documents no next page or cursor; the time filter is `last_event_time`, which moves with each later open or click, not the send time; and a listed message carries `msg_id` but not the `unique_args` that hold the send's key, which its receipt names as `sendgrid:<key>`. A feed needs one of: the send's `X-Message-Id` recorded as its `provider_ref`, so a listed `msg_id` names it; or a per-message read of `unique_args`, which a second operation in the feed would need. Email Activity keeps 30 days.
- Sandbox mode cannot show that DKIM signs the two unsubscribe headers, or how long Email Activity takes to list a send. The first real send shows both. Raise `retry.max_landing_seconds` if the lookup misses it.
- The price page, `sendgrid.com/en-us/pricing`, was refused by this builder's network on 10 December 2026, so `price` is unread.
