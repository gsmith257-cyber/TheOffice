# Authority core

Pure types and rules for who may do what, from [authority](../../../docs/spec/04-authority.md), the [holds](../../../docs/spec/03-domain-model.md#holds) and [the owner stop](../../../docs/spec/07-security.md#the-owner-stop). Nothing here touches the database. [`packages/control/authority`](../../control/authority/README.md) runs these rules in Postgres transactions.

## Contract

Build on these exports. A change to any of them is a change to this section in the same pull request.

### Action requests: `action.ts`, `kinds.ts`

| Export | Shape | What a stacked PR may rely on |
|---|---|---|
| `ACTION_KINDS` | `Record<ActionKind, KindRule>`: `permission`, `data`, `effect` (`external` or `internal`), `standingCover`, `approval` (`routed`, `all` titles, or the `first` title that is not the requester), `stopRunbook`, `rail`, `challenge` | The one registry of kinds (G-19). Migration 0007 writes the same rows to `action_kind`, and a database test compares them. A new kind is a row here and a migration. |
| `ActionKind`, `isActionKind(k)` | the registry's keys | |
| `fixedApprovers(kind)` | `readonly RoleTitle[] \| null` | The titles a decision on the kind may name. Null for a routed kind. |
| `checkRegistry()`, `checkAutoApprove(list)` | problem lists | G-19's lints. No kind has a `bank_transfer` rail, and only a routed spend or data kind has `standingCover`. |
| `Draft`, `DraftOf<K>` | a union by `kind` | What an agent submits. It names registry ids (`vendor`, `charge`, `connector`, `customer`), never a destination. Every draft has `kind`, `entity`, `business` (null for an entity-wide kind) and `expires_at`. A purchase for a provisioning plan's step also names it, as `provisioning: { plan, step }`; left out, the field is absent from the action and its digest. |
| `Action`, `ActionOf<K>` | `DraftOf<K> & Resolved[K]` | What control stores in `action_request.action` and digests. A purchase adds `merchant`, `checkout_domain`, `payment_details`, `quoted_at`, `amount_cents` and `currency`. `action.merchant` and `action.account` are what the ledger matches bank lines on. |
| `Terms` | `period`, `unit_cents`, `min_term_months`, `fees_cents`, `tax_cents`, `usage_cap_cents` | G-13. Treasury's `commitmentCents(terms, horizon)` derives `amount_cents`. |
| `parseDraft(raw)` | `Parsed<Draft>` | The boundary parser. It rejects unknown kinds, unknown fields and resolved fields. |
| `RETURNABLE_FIELDS`, `ReturnableField` | per kind | The only fields a return may name. Never `business`, which the task fixes. |
| `PAYMENT_DETAILS_DELAY_HOURS` | `72` | G-23. |
| `"staffing.request"` | draft `{ business, staffing }`, the `stf_` id control filed; action adds `terms`, the `StaffingTerms` of [`packages/core/staffing`](../staffing/staffing.ts) | Permission `staff`, internal, routed, no standing cover. The digest covers the terms with their decider and the SHA-256 of the `StaffingFacts` snapshot. A return may name `staffing` and `expires_at`. |

### Digests: `digest.ts`

| Export | Shape | What a stacked PR may rely on |
|---|---|---|
| `digestOf(action)` | `(Action) => Digest` | SHA-256, lowercase hex, of the action's canonical JSON. Postgres reproduces it as `encode(sha256(convert_to(canonical_json(action), 'UTF8')), 'hex')`. The executor recomputes it from `action_request.action` and refuses a mismatch. |
| `Digest` | branded string | |
| `canonical(v)` | `(unknown) => string` | Keys sorted by code point, no whitespace, safe integers only. |

### Decisions and routing: `decision.ts`

| Export | Shape | What a stacked PR may rely on |
|---|---|---|
| `Decision` | `DecisionOutcome & { id, request, requester, digest, by, policy_version, decided_at, challenger, citations }` | A decision covers exactly its `digest`. |
| `DecisionOutcome` | `approved` with `expires_at`, `rejected` with `reason`, or `returned` with a nonempty `fields` list | |
| `DecidedBy` | `{ via: "role", role, title }` or `{ via: "standing", role, standing }` | Fills the `standing` variant: `role` is the owner's role, which signed the `sta_` record, and `standing` its id. The database row stores it as `approver` and `standing_authorization`. |
| `treasuryApprover(by)` | `Approver \| null` | What the reservation's `approver` column records. `standing` for a standing authorization's approvals. |
| `route(input)` | `Route` | `approvers` (every title signs), `owner_exception`, or `refused`. A spend kind takes treasury's `routeApprover` result in `spend`. A route to the owner alone is the one a standing authorization can cover. |
| `approvalState(titles, digest, decisions)` | `pending`, `approved` with the earliest expiry, `rejected` or `returned` | |
| `returnOrEscalate(kind, earlier, fields)`, `escalate(kind, hops, from, requester, active)`, `nextUp(...)`, `HOP_CAP` | `returnOrEscalate` returns a `ReturnStep`: `return`, `escalate`, or `reject` with the reason `returned_twice`. `escalate` returns an `Escalation`: a `Route` whose `refused` reason is `owner_must_answer` or `fixed_approver` | A repeated return escalates. At hop 4, or on reaching the owner, the request becomes an owner exception. The owner holds it there and answers: an escalation or a repeated return from the owner is refused, so no hop passes 4. A kind whose approval mode is `all` (a card action, a wind-down, an owner act) never escalates (`fixed_approver`), and its repeated return is a rejection with the reason `returned_twice`. |
| `RouteInput.staff` | `"director" \| "ceo" \| "owner" \| null` | The decider control computed when it filed a staffing request. `route` sends permission `staff` to that title alone, to the CEO when the decider is a director and none is active, and to an owner exception when it is null. |

### Holds, stops and capabilities: `hold.ts`, `capability.ts`

| Export | Shape | What a stacked PR may rely on |
|---|---|---|
| `Hold`, `OwnerStop`, `Scope`, `HoldClass` | a union by `scope` | The `hold` table stores both. A stop has class `stop`. |
| `blockedBy(subject, guards, now)` | `Blocker[]` | G-20's one check. Empty means the action may run. The executor calls it before every provider call with the guards it reads. Stop-runbook kinds pass an owner stop and no hold. |
| `RELEASERS`, `releaseRefusal(hold, by, blocked)` | | Who may release each class, and never the requester a hold blocks. |
| `CapabilityPayload` | `capability`, `request`, `digest`, `kind`, `entity`, `business`, `reservation`, `nonce`, `idempotency_key`, `issued_at`, `expires_at` | What control signs. `capability.payload` stores it and `capability.signature` the base64 Ed25519 signature over its canonical JSON. |
| `signCapability(payload, privateKey)`, `verifyCapability(signed, publicKey, now)` | | `verifyCapability` refuses `bad_signature`, `bad_lifetime` or `expired`. |
| `CAPABILITY_MAX_MINUTES` | `10` | A database check holds the same cap. |

### Evidence and records: `challenge.ts`, `citation.ts`, `owner-decisions.ts`, `signed.ts`, `sod.ts`

| Export | What a stacked PR may rely on |
|---|---|
| `requiresChallenge(subject, policy)`, `challengeRefusal(challenge, proposer, approver)` | G-28. The policy is the `challenge` section of the operating policy. |
| `isCurrentClaim(claim, at)`, `Claim` | G-29. Verified and before its review date. [The brain](../../control/brain/README.md) supplies the claims. |
| `OWNER_DECISION_IDS`, `OwnerDecisions`, `verifyOwnerDecisions(text, ownerKey)`, `startRefusals(decisions, today)`, `undefinedOwnerDecisionIds(text)` | G-31. |
| `signDocument(body, key)`, `verifyDocument(text, key, keys)` | Owner-signed canonical documents. Delegations, owner decisions and standing authorizations use them. |
| `SOD` | G-22. A test whose name carries an id tests that rule. |

### Standing authorizations: `standing.ts`

| Export | Shape | What a stacked PR may rely on |
|---|---|---|
| `StandingTerms`, `StandingAuthorization` | `entity`, `owner`, `kind`, `business`, `counterparty`, `caps`, `conditions`, `signed_at`, `expires_at`, plus `id` | What the owner signs, with the keys `STANDING_KEYS`. `owner` is the owner's role, which each decision under it names as approver. Migration 0009 stores the same columns in `standing_authorization`. |
| `Caps`, `Condition` | `per_action_cents`, `period_cents`, `period_days`; `{ condition: "plan", period, unit_cents, min_term_months }` | The period cap counts the requests approved under the authorization in the last `period_days`, an approval exactly that old included. A `plan` condition applies to a purchase. |
| `parseStanding(body)` | `StandingTerms`, or `excluded_act`, `expiry_over_90_days` or `invalid_standing` | `isCoverable(kind)` decides `excluded_act`: an act that is not a kind with `standingCover`, such as account creation, a policy change or a hold release. |
| `coverMiss(sta, action, at, used)` | `CoverMiss \| null` | Null when the authorization covers the action at `at`: its kind, entity, business and `counterpartyOf(action)` match, it is live (`signed_at <= at < expires_at`), its conditions hold, and `amountOf(action)` fits both caps. |

## What is not here yet

- The executor's nonce record, recheck and stop mode are in [`packages/executor`](../../executor/README.md).
- The refund, mail and connector resolvers read registries, so they are in [`packages/control/authority`](../../control/authority/README.md).
