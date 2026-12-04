# Authority on Postgres

`@theoffice/control-authority` runs the rules of [`packages/core/authority`](../../core/authority/README.md) as `office_control`, one transaction per command, each with its event. It implements build plan [PR-07](../../../docs/spec/13-build-plan.md#pr-07-authority).

| File | Holds |
|---|---|
| `authority.ts` | `authority(config)`: `submit`, `decide`, `escalate`, `recordChallenge`, `reserve`, `issue`, `claimed`, `finish`, `placeHold`, `releaseHold`, `stop`, `delegate`, `signStanding`, `publishPolicy`, `signOwnerDecisions`, `startRefusals`, `registerVendor`, `recordQuote`, `applyPaymentDetails`, `resolve` |
| `start.ts` | G-31's start check: in production it exits 1 and names each owner decision that is missing or past its review date |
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

Lock order: every transaction calls `lock_chain_heads()` before it locks or writes a row, as [treasury](../treasury/treasury.ts) does. `reserve` calls treasury between two of its own transactions, never inside one, and a retry finds the treasury key spent and the reservation in place.

## Registries

`resolve` turns a draft's registry ids into the destination the digest covers. The vendor registry is here: `vendor`, its dated `vendor_quote` (G-13), and `payment_details`, which the resolver reads only once `usable_from` has passed (G-23). A `mail.send` resolves here too (PR-11): a lead is an inbound `mail_message` of the same business, whose recipient is its sender and never its Reply-To, and which gets public and business-internal data only; a customer is the latest `customer_contact`, and a pending one gets no customer data (G-23). Refusals: `unknown_lead`, `unknown_customer`, `data_flow`, `contact_pending`, and `no_sender` for a customer message that passes those checks, since no connector sends a new message yet: only replies go out, through the connector their thread came in on. The charge and connector registries arrive with PR-10. Until then a `refund` or connector draft is refused with `registry_unavailable`.

## Standing authorizations

`signStanding` stores an owner-signed `sta_` record with its `standing_authorization.signed` event. `submit` covers a request whose first hop routes to the owner alone: it takes the live authorizations of the request's kind and business, earliest expiry first, and approves under the first one `coverMiss` passes. The decision names the authorization's owner as approver, expires no later than the authorization, and cites it, so `reserve` hands treasury the approver `standing`, which counts toward the velocity cap (G-09). The period cap counts every request approved under the authorization, including one treasury later rejected, so it fails closed. Migration 0009 refuses an authorization for a kind without standing cover, one not signed by an owner role, one that lives over 90 days, and a decision that cites an authorization outside its kind, business or lifetime.

## Left to later pull requests

- A request that reaches the owner by escalation, rather than by its first routing, is the owner's to decide in person.
- The `standing_authorization.expired` event and the owner's editor: PR-09a's loop and PR-09's console.
- A `mail.send` commits no money, so its caps never bind. A count cap, if one is needed, is not built.
- The executor's claim, recheck, stop mode and receipts, and its own call to `blockedBy()` before each provider call, are in [`packages/executor`](../../executor/README.md), PR-08.
- The decision deadline, a sweep of capabilities that expired unclaimed and nobody retried, and the 14-day owner-decision review job: PR-09a's loop.
- The brain's claims behind `ClaimSource`: PR-13.
