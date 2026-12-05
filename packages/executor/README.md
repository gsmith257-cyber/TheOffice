# Executor

`@theoffice/executor` runs one approved action per capability, as `office_executor`. It implements build plan [PR-08](../../docs/spec/13-build-plan.md#pr-08-executor) on [PR-07's contract](../core/authority/README.md#contract).

| File | Holds |
|---|---|
| `executor.ts` | `executor(config)`: `load`, `execute`, `recover` |
| `connector.ts` | the `Adapter` a connector implements, and `requestFor`, the one way a request is built: only the manifest's operations, on its endpoints, with no query or fragment in the path, never a money-movement route in any spelling, and on the bank only reads and card operations (G-57). A request's query holds only the keys its operation declares: each fixed key at its value, and the others as the call sets them. `urlOf` is the one place a URL is built, with the query's keys sorted and every key and value encoded. A placeholder or query value that is not well-formed Unicode is refused before `provider.called`. `callFromLink` turns a provider's next-page link into a call to the operation the adapter names, reading only the link's scheme, host and query. |
| `credential.ts`, `start.ts` | G-26: a credential tagged for another environment, or a live-mode key in development, is refused, and `start.ts` exits 1 naming its reference |
| `fake.ts` | the fake vendor, which loses requests and answers and charges late on purpose, the fake bank, and a virtual clock |
| `executor.db.test.ts` | the build plan's Result, Unit and Live tests, and the gate tests of G-16, G-20, G-24, G-25, G-26 and G-70 |
| `executor.unit.test.ts` | the manifest schema (G-24, G-16), the bank allowlist (G-57), query keys, next-page links, and the start check (G-26) |

The manifest schema is in [`packages/core/connector/manifest.ts`](../core/connector/manifest.ts), so `control` checks the same rules when a connector moves from `tested` to `live`.

## One capability

| Step | What happens | Refusal |
|---|---|---|
| verify | the Ed25519 signature, the 10-minute lifetime and the expiry, with PR-07's `verifyCapability`; then that `capability.payload` holds this payload, and that `digestOf(action_request.action)` equals the signed digest | `bad_signature`, `bad_lifetime`, `expired`, `unknown_capability`, `payload_mismatch`, `digest_mismatch` |
| connector | the connector the action names; for a purchase the business's live connector for its vendor; for a `mail.send` reply the connector its thread came in on, when it is the business's own | `no_connector` |
| claim | one transaction: `provider.called`, which takes the chain heads, then `blockedBy()` on the holds, stops, approvals and delegations it reads, then, for a `mail.send`, a check that no recipient is in `mail_suppression` (G-50), then treasury's recheck of the reservation on the same connection, then `claimed_at` on the nonce while the request is `ready` and the capability is unexpired by the database clock at that statement. Control and treasury take the chain heads first too, so a claim racing control's expiry or treasury's release loses. | `blocked` with the blockers, `suppressed`, `recheck_failed` with treasury's reason, `already_claimed`, `not_ready`, `expired` |
| send | the write, keyed by the capability's idempotency key. A write of several calls, such as a Graph reply (draft, update, send), sends each in turn through the adapter's `next`, each with its own `provider.called` row, and only the last can have the effect. A capability that expired while it was claimed, or an owner stop placed since the claim, sends nothing more. | |
| record | a receipt for each call, its effect as an `external_transaction`, and `action.executed` or `action.ambiguous` with the lifecycle trigger. An answer that says nothing of the effect, such as Graph's 202 with no body, is `accepted` and resolved by lookup like a lost answer. Before a write's end without effect is recorded, the adapter's `discard` calls remove what the write left under its key, such as a reply draft. | |

`control`'s `claimed` then moves the request to `executing`, and `finish` applies the executor's triggers in order: `result_unknown` to `ambiguous`, then `effect_found` or `no_effect_found`. A failed purchase's reservation is released then, and not before.

## Lost answers (G-16)

The write is never sent twice. After a lost answer the executor looks the effect up by its key, each lookup with its own `provider.called` row and receipt. It reports `failed` only when a lookup sent at or after the manifest's `retry.max_landing_seconds` past the send finds nothing. After a crash, `recover` writes the unknown result and resolves the capability the same way, with the bound counted from the capability's expiry, since nothing is sent after it. Treasury's reaper leaves a claimed capability alone, also one claimed after it read the reservation, because its release checks the claim again under the chain heads. A lookup the owner stop halts, or one the provider stops answering after the bound, leaves the request `ambiguous` for reconciliation against the provider's effects feed.

## What the executor writes

Only what [who writes each table](../../docs/spec/07-security.md#who-writes-each-table) gives it: receipts, external transactions from provider answers, a capability's `claimed_at`, and a mail connector's inbound messages, delta cursors and subscriptions ([`m365-mail/store.ts`](../connectors/m365-mail/store.ts)). A receipt holds typed fields only, never the provider's raw answer, so a secret or card field the provider echoes never reaches the database (G-25). Credentials stay in memory. Each transaction takes the chain heads before it writes a row, as control does: it appends its event first, or, for a lookup's receipt that decides nothing and has no event, calls `lock_chain_heads()`. The recheck reads the tables treasury's state loader reads, as [security](../../docs/spec/07-security.md#trust-boundaries) lists.

## Left to later pull requests

- The connector lifecycle command that moves `tested` to `live`, with the owner's recovery date and a scope grant by another role: the first real connector, PR-10.
- The vault binding and signed bundles: PR-17 and PR-18.
- Stop-runbook actions: PR-10 and PR-11, whose connectors have them.
- Reconciliation of an ambiguous call against the provider's effects feed: PR-09c.
