# Connectors

A connector is one provider adapter in `packages/connectors/<provider>`, plus one instance per business with its own credential. Only the executor runs connector code.

## Manifest

Every connector has a `manifest.json` that `control` validates on load. A connector without a valid manifest cannot go live.

| Field | Meaning |
|---|---|
| `owner` | the role accountable for it |
| `rail` | the money rail the provider's account sits on: `card`, `processor_refund`, `bank_transfer` or `none`. A connector whose account sends bank transfers holds the business's cash, so it may only read and run card operations, whatever the provider is called ([payment rails](05-treasury.md#payment-rails), G-57). |
| `vendor`, `endpoints`, `sdk_version` | the official API hosts and the pinned SDK |
| `operations` | the allowed operations, each with its effect (`read` or `write`), method, host, path and query keys. A path holds plain segments and `{placeholders}`, with no `?`, `#` or `%`, so a route has one spelling. `query` names the query keys an operation allows: a fixed value that every request carries and no call sets, such as Azure Resource Manager's `api-version`, or null for a value the adapter sets per call, such as a page size or cursor. A key is plain: a letter or `$`, then letters, digits, `_`, `.`, `$` or `-`. A bracketed key passes only when the schema names it, and it names one, Stripe's `created[gte]`, which the processor's backfill needs. A manifest may leave it out, which allows no query. The executor builds every URL from these parts, so no free-form query leaves it. A provider's next-page link is never sent as it came: the adapter names the operation it continues and the placeholders it already holds, and the executor reads only the link's query, refusing a link that is not https, is off the operation's host, has a fragment, repeats a key or sets a fixed key to another value. The send-money and bank checks judge the path alone, and a placeholder value that decodes to a `?` or `#` is refused (G-57). A placeholder or query value that is not well-formed Unicode cannot be encoded, so it is refused before the call is recorded. |
| `data_classes` | the data classes it may send and receive, from the data-flow table in [authority](04-authority.md) |
| `auth` | the authentication method, the vault secret references and the scopes. A reference that starts with `treasury/` names a secret in the treasury vault scope, where the bank token lives. A connector that names one gets the bank allowlist whatever its `rail` says (G-57). |
| `automated_access` | whether the provider's terms allow automated access, with a link to the clause and the check date |
| `price`, `rate_limits` | the dated quote and the provider's limits |
| `retry` | idempotency support, the lookup-by-reference operation and the retry rules |
| `approvals` | the action classes that need approval |
| `audit_fields` | the fields each receipt records |
| `usage_feed` | the provider operation that reports usage, used to find idle subscriptions, or the reason there is none. See [venture infrastructure](18-venture-infrastructure.md). |
| `effects_feed` | the provider operation that lists the provider's own record of effects, for daily reconciliation against the trail, or the reason there is none. See [audit](17-audit-and-transcripts.md). |
| `disputes` | for a connector on the `processor_refund` rail, which must have it: the dispute window in days for the payment methods its checkout accepts, and the fee per dispute. The treasury policy's `holdbacks.dispute_days` may not be shorter (G-14), and the dispute holdback adds the fee. |
| `account` | the account directory entry. It needs `owner_recoverable_verified_at`. |
| `bootstrap_steps` | the manual steps the owner did, and the interventions expected later |
| `expiry`, `revocation`, `recovery` | when the grant ends, how to revoke it, how the owner recovers the account |

The lifecycle is in the [domain model](03-domain-model.md). A connector author can never grant its own production scopes.

## Finding and reusing connectors

Agents look for missing capabilities. A GM proposes a connector with the hours or dollars it saves, the projected use and the minimum scopes. The registry answers whether another business already vetted the provider. A second business reuses the adapter with its own credential and its own contract.

## Launch connectors

| Connector | Process | Operations at launch | Owner bootstrap |
|---|---|---|---|
| Model providers | `runner` | inference on the registered routes | create the Console organizations, link plan credits if O-7 allows, issue API keys |
| Bank read feed | `executor` | import cleared transactions. A CSV the owner uploads is acceptable. | open the account, designate the operating account |
| Card on vendor accounts | `executor` | buy or change plans through the vendor's API or billing page | create each vendor account with the owner's login, attach the capped card |
| Merchant processor: Stripe, under O-3 | `executor` | hosted checkout, card only, with a required billing address; signed webhooks for sales, refunds and payouts; refunds to the original charge; payouts read for reconciliation and never written, since Stripe pays out on its own schedule and a payout route is a send-money route (G-57); billing pause | create the account and pass KYC, connect the payout account |
| Shopify, for a venture that chooses it | `executor` | the store's products, orders, refunds, payouts and webhooks, through Shopify's Admin API. Before it goes live, its manifest must show what the Stripe connector shows: refunds only to the original payment, payouts readable for reconciliation, an `effects_feed`, and terms that allow automated access. | create the store account and complete Shopify's payment onboarding, through an onboarding packet |
| Microsoft Graph mail | `executor` | read approved folders, draft and reply for one business mailbox, for inbound and support mail | create the shared mailbox in Outlook, register the app, assign the RBAC scope |
| SendGrid | `executor` | send transactional and marketing email, and look a send up by its key in Email Activity. The business's own suppression list is `mail_suppression`. SendGrid's suppression lists still apply, since no send sets a bypass flag. | create the account with the owner's login, authenticate the sending domain, add the Email Activity history add-on, and issue a key with only Mail Send and Email Activity read, never Full Access or Billing Access. The [connector's README](../../packages/connectors/sendgrid/README.md#operator-steps) lists the steps. |
| Virtual mailbox | `executor` | receive and scan mail at the postal address commercial email carries | agents choose and buy it under O-11. The owner completes the identity steps. |
| Internal GitLab | `executor` and developer, designer and QA sandboxes | one private project per venture that ships software, merge requests, CI results, project access tokens, registration of each venture's ephemeral runners, and starting and stopping the VM | builders deploy it from `infra/gitlab/` through a change plan. The owner adds the VM's break-glass SSH key and confirms it with a console command, which sets `owner_recoverable_verified_at`. |
| Azure resources | `executor` | apply change plans the review board approved, including runner jobs, App Service domains and DNS zones | create the subscription, billed to the company, and grant the executor's identity a role scoped to the company's resource group |
| Web fetch | `executor` | search and fetch public pages and marketplace listings for a research task, from the task type's allowlist and within its fetch budget. A request carries only public data, and results return to `query` as `untrusted` evidence. Browser jobs follow [security](07-security.md#browser-automation). | none |
| Object storage | all | store artifacts and evidence under the business prefix | create the storage account |
| Ledger export | `control` | CSV export for the accountant | none |

The card stays inside vendor accounts that the owner set up. The executor never handles a card number.

The executor's public host takes Stripe's signed webhooks at `POST /stripe/<connector>`. It answers 404 `no_connector` unless the path names a live Stripe connector of the executor's entity, and checks each delivery with that connector's `stripe-webhook-secret` from the vault. It stores each event once, by Stripe's event id, and refuses one past the signature's tolerance as stale.

Deferred until a venture needs them: a storefront platform, fulfillment partners such as print-on-demand, dropshipping or third-party logistics, SMS, calendar. A partner joins through the connector lifecycle like any other provider, and the agent-operability test in [research](10-research-and-ventures.md#the-agent-operability-test) checks that it can be driven by API before a venture depends on it.

## Microsoft 365 mail

[Security](07-security.md) holds the isolation rules. The connector-specific parts:

- Change notifications are verified with the subscription secret and renewed before expiry. The connector consumes lifecycle events.
- Missed notifications are recovered with delta queries, from cursors stored per mailbox and folder. When Graph no longer holds a cursor's token, the round starts a full sync, and messages stored by Graph id absorb the repeat.
- Inbound mail enters as untrusted evidence. It can open a task or a case. It cannot change a registry. A sender that is not one mail address is stored as none, so the message still opens a task and no reply can name it. A NUL, which Postgres text cannot hold, is dropped from the subject, body and message id, and a message Postgres still refuses is set aside with the reason, so its round and cursor are stored and the folder moves on. The executor stores the subject, the body and each Reply-To address through core's store redactor, so no secret, card number or personal data a sender wrote lands in `mail_message`, and it records the stored body's SHA-256. A reply never goes to a Reply-To. The sender's address is stored as it came, so a reply can name it. Whether G-25 allows that column waits on the owner question `mail-sender` in [the rehearsal runbook](../runbooks/rehearsal.md#owner-questions).
- The executor reaches Graph only when `M365_TENANT` and `M365_CLIENT_ID` are set. Graph's transport then mints its token from the vault secret `m365-mail/client-secret` and calls `login.microsoftonline.com` itself, with the executor's own `fetch`, for the token's POST. That host is in no manifest's endpoints, so the egress list at `/egress` does not hold it. No code enforces that list: the executor's network egress in [security](07-security.md#trust-boundaries) names the token host beside it, so a network rule built from the list must admit that host as well.
- The weekly isolation test runs its Graph checks with the business app's token and the scan app's token, from `M365_SCAN_CLIENT_ID` and the vault secret `m365/scan-client-secret`, against `M365_DENY`, `M365_OUTSIDE` and `M365_SCOPE_CHANGED_AT`. The Exchange RBAC rows come from the operator's PowerShell step, so the executor's run checks Graph only. A failed test places a compliance hold on each live `m365-mail` connector.
- Outbound mail from a business carries the AI disclosure and, for commercial mail, the postal address and a working opt-out. A reply carries all three, since the connector cannot tell support mail from commercial mail. PR-17's executor has no footer or sender on file, so its mail adapters refuse every send. Where each business's postal address comes from, and which address is its SendGrid sender, waits on the owner. The adapter signs its unsubscribe link for the business and the recipient. Opening the link shows a confirmation form, so a mail gateway that fetches links writes nothing; posting the form, or a one-click `List-Unsubscribe-Post`, writes the `mail_suppression` row that the executor checks before every send (G-50). [PR-09a](13-build-plan.md#pr-09a-loop-cycles-watchdog-and-dead-mans-switch) serves the endpoint with the change-notification webhook.
- A venture's signup form posts to the executor's public host at `POST /signup/<business>`. The host forwards the request's method, URL and body to control's `/signup` with the internal key, and serves only a page control signed with that key. Without control's address the route answers 503. Control's `signupEndpoint` records the address as [security](07-security.md) says for `customer_contact`, and the executor writes nothing.
- A reply to inbound mail goes out through Microsoft Graph, from the business's shared mailbox: a reply draft, an update that sets every recipient field to the resolved recipient, then a send. Graph's one-call reply would also reach a `Reply-To` the sender chose. New messages, transactional and marketing, go through SendGrid's Mail Send, build plan [PR-11a](13-build-plan.md#pr-11a-sendgrid-new-message-sender), from the business's authenticated domain, with the reply's footer and unsubscribe link and the two one-click headers. Control refuses a new message to a customer with `no_sender` while the business has no `live` SendGrid connector. SendGrid's Mail Send API can bypass every suppression list, per its documentation, so the connector's check refuses, before the provider call, a send that names any `bypass_` setting, or any key at any depth, header, tracking or recipient the adapter did not set, or a subject that is not one line of 1 to 200 characters. The executor fixes each request's body as the JSON it sends before the check runs, so the check, the digest that `provider.called` records and the wire read one value. Gate G-50 tests it. A SendGrid key has no test mode, so a development executor sends every message in SendGrid's sandbox mode, which delivers nothing, and a production one never does: the adapter reads the mode from its manifest's environment and the transport from the executor's. Each send carries its key as a custom argument, and a send whose answer was lost is looked up by it in Email Activity (G-16). See [legal and compliance](11-legal-compliance.md).

## SMS is deferred

The source plan's SMS example assumed a $15 all-in trial. A search-derived estimate of 10DLC brand and campaign registration was $19.50 before any messages. The review session could not reach the provider's pricing page. SMS waits until a venture shows customers need it. When it comes, the connector proposal prices registration from the provider's page and routes to the director at opening limits.
