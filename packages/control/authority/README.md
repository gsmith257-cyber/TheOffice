# Authority on Postgres

`@theoffice/control-authority` runs the rules of [`packages/core/authority`](../../core/authority/README.md) as `office_control`, one transaction per command, each with its event. It implements build plan [PR-07](../../../docs/spec/13-build-plan.md#pr-07-authority).

| File | Holds |
|---|---|
| `authority.ts` | `authority(config)`: `submit`, `decide`, `escalate`, `recordChallenge`, `reserve`, `issue`, `claimed`, `finish`, `placeHold`, `releaseHold`, `stop`, `clearException`, `releaseReservation`, `delegate`, `signStanding`, `publishPolicy`, `signOwnerDecisions`, `enrollPasskey`, `removePasskey`, `startRefusals`, `startCheck`, `registerVendor`, `recordQuote`, `applyPaymentDetails`, `resolve` |
| `start.ts` | G-31's start check: in production it exits 1 and names each owner decision that is missing or past its review date |
| `passkey.ts` | the operator's step for the owner's first passkey: it signs the Passkey page's record with the owner key, offline |
| `authority.db.test.ts` | the build plan's Result and Unit tests, and the gate tests of G-13, G-19, G-20, G-23, G-28, G-29, G-31 and G-57 |
| `standing.db.test.ts` | [PR-07a](../../../docs/spec/13-build-plan.md#pr-07a-standing-authorizations)'s Result and Unit tests, and G-09 |

## The path of one request

| Command | State after | Event |
|---|---|---|
| `submit` | `pending_approval`; `approved` for an auto-approved kind, or for a request routed to the owner that a live standing authorization covers. A task of another entity is `wrong_entity`, and a GM or worker of another business is `requester_in_other_business` | `action.requested`, then `approval.requested` for hop 1, then `approval.decided` citing the `sta_` id when one covers it |
| `decide` | `approved` once every routed title approved this digest; `rejected`; `returned` | `approval.decided` |
| `escalate`, or a second return for the same field | unchanged, at the next hop | `approval.requested`, or `owner.exception_opened` at the hop cap |
| `escalate` of a kind with fixed approvers | unchanged, refused as `fixed_approver` | none |
| a second return for the same field, of a kind with fixed approvers | `rejected`, by a decision whose reason is `returned_twice` | `approval.decided` |
| `reserve` | `ready`, or `rejected` when treasury rejects, refused as `treasury_rejected` with treasury's reason | treasury's `reservation.requested`, or `action.transitioned` for a kind with no spend |
| `issue` | `ready`. A retry returns the same capability until it is claimed (`already_issued`). Once it expires unclaimed, `expired`, refused as `capability_expired`, and treasury releases the reservations | `capability.issued`, once; then `action.transitioned` and treasury's `reservation.released` |
| `claimed` | `executing`, after the executor set `claimed_at` | the executor's `provider.called` |
| `finish` | `ambiguous`, `succeeded` or `failed`, applying the executor's triggers in order. A failed purchase's reservation is released then. | `action.transitioned` for each step, after the executor's `action.ambiguous` or `action.executed` |

Lock order: every transaction calls `lock_chain_heads()` before it locks or writes a row, as [treasury](../treasury/treasury.ts) does. A transaction that holds the heads reads only on its own client, never through a second pool connection: on a small or busy pool that connection may never come back. `reserve` calls treasury between two of its own transactions, never inside one, and a retry finds the treasury key spent and the reservation in place.

## Owner commands from the console

[`packages/console`](../../console/README.md) sends the owner's commands here: `decide`, `stop`, `releaseHold`, `clearException`, `publishPolicy`, `signStanding`, `signOwnerDecisions`, `enrollPasskey`, `removePasskey` and `releaseReservation`, and it reads `startCheck`, G-31's check of the latest owner decision record, for its decisions page. These rules live here for it:

- `releaseHold` of an owner stop is `owner.resume`. It is refused as `open_suspense` while treasury has an open reconciliation difference (G-10). It reads treasury's state with `stateOn` on its own connection, under the chain heads it holds, so no `suspense.opened` can commit between the check and the release.
- `clearException` sets an owner exception's `cleared_at` and records `owner.exception_cleared` with the minutes the console measured, a whole number of at least 1. Another role is refused as `not_owner`, and a cleared exception as `wrong_state`.
- `publishPolicy` and `signOwnerDecisions` record a version only when its signed `effective_at` is after the latest version's, and refuse it otherwise as `stale_policy` or `stale_record`, so a replayed earlier version cannot roll policy or the owner's decisions back. Migration 0012 stores each policy version's `effective_at`; versions recorded before it have none, so `publishPolicy` also refuses, as `stale_policy`, a version whose signature an earlier version carries. That protects every version recorded before 0012 from the first publish after it. `publishPolicy` refuses an owner-signed version that holds a key the policy does not define as `unknown_policy_key`, while the treasury reads a stored version without such keys ([owner settings](../../../docs/spec/05-treasury.md#owner-settings)).
- The owner's passkeys follow [the owner's signature](../../../docs/spec/07-security.md#the-owners-signature). `enrollPasskey` records a passkey whose record `{ credential_id, origin, public_key, rp_id }` the owner key or an enrolled passkey signed, as `owner.passkey_enrolled`. The first one is the operator's step: `node passkey.ts <record.json> <owner key PEM>` signs the record the Passkey page shows, offline, and the owner pastes it back. `removePasskey` records an owner-signed `{ credential_id, removed_at }` as `owner.passkey_removed`; for a lost passkey, the operator's step signs the removal the Passkey page shows, and a passkey not enrolled is refused as `wrong_state`. Every check reads `owner_passkey` in order and verifies each row again (`passkeysOf`), so a row nobody signed counts for nothing. Records signed with the raw owner key before the passkey keep verifying.
- Replacing a passkey: add the new one, which the old one signs. Records the old one signed stay valid while it stays enrolled. Removing it withdraws it from every check, including records it signed before: the start check then refuses until the owner signs the owner decision record again with a passkey still enrolled. Policy versions and standing authorizations already recorded stay in force. A removed passkey is refused as `passkey_removed` if enrolled again.
- `releaseReservation` is the owner's release by hand of an open one-off reservation that the policy in force would not approve ([treasury](../../../docs/spec/05-treasury.md#recheck-before-execution)). It calls treasury's `releaseByHand`, which flags the reservation again under the chain heads, with `unapproved`, the rule the console's preview uses, and records `reservation.released` with the owner's session. It refuses a reservation whose capability an executor claimed (`capability_claimed`), as `recover` does; a subscription's month (`subscription_month`), since the subscription's capability names no reservation for the executor to recheck, so only cancelling the subscription ends it; and one the policy in force still approves (`not_flagged`). A released one-off's request keeps its state, and the executor's recheck refuses its capability, since its reservation is no longer open.
- `stop` takes one action class of a business, one business, the entity or the portfolio. A scope that names a business of another entity or none, another entity, or a kind the registry does not define is refused as `unknown_target`. A stop of a stop-runbook kind, such as `ads.pause`, is refused as `not_stoppable`: those kinds are how a stop acts, so no stop blocks them.

## Registries

`resolve` turns a draft's registry ids into the destination the digest covers. The vendor registry is here: `vendor`, its dated `vendor_quote` (G-13), and `payment_details`, which the resolver reads only once `usable_from` has passed (G-23). The charge registry is the processor's own record of its sales in `processor_event` (PR-10): a `refund` names a charge of its business, for no more than it has left, and resolves to that `original_charge`. A `billing.pause` names a live connector of its business. A `billing.resume` names a pause of its business and resolves to the restores its receipts recorded for writes that landed or whose answer was lost; `releaseHold` opens one for each pause in a lifted owner stop's scope that has a restore and no live resume, requested by the pause's requester and approved by the owner. A `mail.send` resolves here too (PR-11): a lead is an inbound `mail_message` of the same business, whose recipient is its sender and never its Reply-To, and which gets public and business-internal data only; a customer is the latest `customer_contact`, and a pending one gets no customer data (G-23). Refusals: `unknown_lead`, `unknown_customer`, `data_flow`, `contact_pending`, and `no_sender` for a customer message that passes those checks, since no connector sends a new message yet: only replies go out, through the connector their thread came in on. No merged pull request builds the registries behind `connector.grant_scope`, `connector.set_data_classes`, `ads.pause` or `mail.cancel_scheduled` yet, so those drafts are refused with `registry_unavailable`.

## Standing authorizations

`signStanding` stores an owner-signed `sta_` record with its `standing_authorization.signed` event. `submit` covers a request whose first hop routes to the owner alone: it takes the live authorizations of the request's kind and business, earliest expiry first, and approves under the first one `coverMiss` passes. The decision names the authorization's owner as approver, expires no later than the authorization, and cites it, so `reserve` hands treasury the approver `standing`, which counts toward the velocity cap (G-09). The period cap counts every request approved under the authorization, including one treasury later rejected, so it fails closed. Migration 0009 refuses an authorization for a kind without standing cover, one not signed by an owner role, one that lives over 90 days, and a decision that cites an authorization outside its kind, business or lifetime.

## Left to later pull requests

- A request that reaches the owner by escalation, rather than by its first routing, is the owner's to decide in person.
- The `standing_authorization.expired` event: PR-09a's loop.
- A `mail.send` commits no money, so its caps never bind. A count cap, if one is needed, is not built.
- The executor's claim, recheck, stop mode and receipts, and its own call to `blockedBy()` before each provider call, are in [`packages/executor`](../../executor/README.md), PR-08.
- The decision deadline, a sweep of capabilities that expired unclaimed and nobody retried, and the 14-day owner-decision review job: PR-09a's loop.
- The brain's claims behind `ClaimSource`: PR-13.
