# ADR 0001: Run the control plane as a Postgres-centred modular monolith

Status: accepted, 29 November 2026.

## Context

The launch has one pilot venture, $500 of cash, a $60 tools envelope, and an owner who already has Azure, Entra and Microsoft 365. The control plane must hold these properties from the first commit:

- Two concurrent purchases never reserve the same dollar.
- A replayed bank debit or webhook changes money once.
- Every fact that changes money or authority is in an append-only log.
- Agents reason, but only the control plane authorizes, and only the executor touches providers.
- Each business is isolated from the others, and the owner can stop any part out of band.

The source plan proposed Temporal for workflows, OPA for policy, separate model and tool gateways, QuickBooks Online for books and Metabase for reporting. This ADR compares that shape with one database and four processes split by credential.

## Shape A: services around Temporal and OPA

| State | Owner |
|---|---|
| Workflow progress, timers, retries | Temporal history |
| Policy rules | Rego bundles in OPA |
| Budgets and reservations | Postgres |
| Books | QuickBooks Online, plus an internal commitments journal |
| Events | Postgres outbox, published to a bus |

The race test needs a Postgres transaction and a Temporal activity to agree, and the money rules live in two languages: TypeScript and Rego. A builder learns Temporal's determinism rules, Rego, and the QuickBooks API before the first sale. Each of the five runtimes is a separate thing to secure, patch and back up.

## Shape B: one Postgres, four processes

| State | Owner |
|---|---|
| Workflow progress | State-machine rows in Postgres, one table per lifecycle, written only by `control` |
| Timers and retries | A Postgres job queue in the same database |
| Policy rules | Pure TypeScript functions over a signed, versioned JSON policy document |
| Budgets, reservations, books | One double-entry ledger in Postgres, written only by the `control` treasury module |
| Events | One insert-only `event` table. Each process inserts its own facts. `LISTEN/NOTIFY` feeds the console. |

```
packages/
	core/        pure domain: ids, money, policy types, state machines, treasury math. No I/O.
	db/          migrations, typed queries, row-level security policies, database roles
	control/     process: authority, treasury, work queue, decisions, capability issuer
	runner/      process: agent loops and the model gateway. Its only tools are typed requests to control.
	executor/    process: provider adapters. Verifies capabilities, calls providers, records receipts.
	console/     process: owner web UI. Reads projections, sends owner commands through control.
	connectors/  one folder per provider adapter, each with a manifest
```

Each process runs under its own Postgres role and its own Entra managed identity. The grants enforce the boundaries.

| Process | Writes | Holds secrets for |
|---|---|---|
| `control` | ledger, envelopes, reservations, decisions, capabilities, lifecycle rows | capability signing key |
| `runner` | its own task notes and artifacts, action requests | the plan logins and API keys agents run on |
| `executor` | receipts, provider sync cursors | provider credentials, scoped per business |
| `console` | nothing directly. Owner commands, and the reads only `control` makes, go through `control`'s `/console` routes. | owner session, the Entra app's secret and the console key only |

The split is by credential. The console is the one process on a public ingress, so it holds the least: the `office_console` pool, which only reads and cannot read a result's body, the Entra settings, and a console key that opens only `control`'s 18 `/console` routes. It never holds the internal key, because that key opens `control`'s runner, signup, checkout, release and mail routes and the executor's port, so a compromised console would reach capabilities and provider credentials. `control` keeps the signing key, the owner's public key and `office_control`, takes the console's session as the console's claim that the owner signed in, and verifies every passkey-signed document the console forwards itself.

The core signatures:

```ts
type Cents = number & { readonly __brand: "Cents" };
type BusinessId = string & { readonly __brand: "BusinessId" };
type ActionDigest = string & { readonly __brand: "ActionDigest" };

// Every external effect is one variant. Its params include every field an attacker could want to change.
type ActionRequest = { [K in ActionKind]: { kind: K; business: BusinessId; task: TaskId; requester: RoleId; params: ActionParams[K] } }[ActionKind];

declare function digest(a: ActionRequest): ActionDigest; // SHA-256 of canonical JSON

// control
declare function requestAction(a: ActionRequest): Promise<
	| { status: "approved"; capability: Capability }
	| { status: "needs_approval"; approver: RoleId; decision: DecisionId }
	| { status: "denied"; reason: DenialReason }
>;

// executor
declare function execute(c: Capability, a: ActionRequest): Promise<Receipt>; // rejects unless digest(a) === c.digest
```

The race test is one conditional `UPDATE ... WHERE remaining >= amount` in one transaction. The money rules live in one language and are checked by `spec/treasury/vectors.ts`.

## Decision

Use shape B. The decision rests on state ownership, one language for money rules, and fewer runtimes to secure. Hosting prices were not verified in the review session. A cheaper price for the shape A services would not change the decision, because shape A still splits the money rules across two languages and two stores. It gives each piece of state one owner and one writer. It keeps the money rules in one language with golden vectors, and it runs on one small database. A builder learns Postgres and TypeScript, which every later phase needs anyway.

## Exit criteria for each deferred tool

| Deferred tool | Adopt it when |
|---|---|
| Temporal | More than 10 workflow types need compensation logic, or the job queue sustains more than 50 jobs per second, or a workflow must outlive a database restore. |
| OPA | A process outside the TypeScript codebase must evaluate the same policy, or an external auditor requires policies in a standard language. |
| QuickBooks Online | Monthly revenue justifies the subscription, or the accountant or tax preparer needs it. Until then, export the ledger. |
| Metabase | The owner asks a question the console's SQL views cannot answer twice in one month. |
| A separate vector database | Superseded by [ADR 0002](0002-markdown-brain-with-faiss.md): the brain is Markdown files, searched with Faiss in its own worker. |

## Consequences

- The database is a single point of failure. Point-in-time restore and a tested restore drill are part of milestone 1, not later.
- The job queue and the state machines are hand-built. Keep each lifecycle a transition table in `packages/core`, so that adding a state is a table edit.
- Policy changes ship as signed JSON documents, not code deploys. The TypeScript functions that read them change through normal review.
