// One business with a live Stripe connector on a scratch database: an entity with a funded treasury, a role per title
// with its owner-signed delegations, the executor with the Stripe adapter, and the receiver for its webhooks. The
// database tests run it against the fake Stripe, and live.ts against Stripe's sandbox.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RoleTitle } from "@theoffice/core/authority/kinds.ts";
import { signDocument } from "@theoffice/core/authority/signed.ts";
import { type BusinessId, type ConnectorId, type LegalEntityId, newId, type PolicyVersionId, type RoleId, type TaskId } from "@theoffice/core/ids.ts";
import type { Instant } from "@theoffice/core/treasury/keys.ts";
import type { Clock, Transport } from "@theoffice/executor/connector.ts";
import { executor } from "@theoffice/executor/executor.ts";
import type pg from "pg";
import { authority } from "../../control/authority/authority.ts";
import { fund, type Scratch, vectors, type World } from "../../control/treasury/fixture.ts";
import { openTreasury, treasury } from "../../control/treasury/treasury.ts";
import { type Receiver, receive } from "./receive.ts";
import { MANIFEST, Stripe } from "./stripe.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller", "compliance", "independent_reviewer"];
type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
const ok = <T>(r: Result<T>): T => {
	if (!r.ok) throw new Error(`refused: ${r.reason}`);
	return r.value;
};

export type Options = {
	s: Scratch;
	// office_executor's pool.
	execPool: pg.Pool;
	transport: Transport;
	credential: string;
	webhookSecret: string;
	// Seconds since the epoch, for webhook signatures.
	now(): number;
	// The executor's clock, the time authority decides at, the treasury's funding time, and when approvals expire.
	clock: Clock;
	at: Instant;
	fundedAt: Instant;
	expires: Instant;
};

export async function processorWorld(o: Options) {
	const { s } = o;
	const owner = generateKeyPairSync("ed25519");
	const signing = generateKeyPairSync("ed25519");
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	const task = newId("task") as TaskId;
	const tty = newId("task_type");
	const policyVersion = newId("policy_version") as PolicyVersionId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [policyVersion, entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" || t === "worker" ? business : null, t]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 days')", [task, business, tty, role.compliance]);
	await openTreasury(s.control, entity);
	const t = treasury(s.control, entity);
	await fund({ entity, t } as World, 2_000_000, o.fundedAt);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const x of TITLES) if (x !== "owner") for (const k of ["spend", "data", "scope"]) ok(await a.delegate(signDocument({ role: role[x], kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const connector = newId("connector") as ConnectorId;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	// The owner has run the recovery check on this test account.
	const raw = { ...MANIFEST, environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-11-30T00:00:00.000Z" } };
	const ex = executor({
		pool: o.execPool,
		entity,
		environment: "development",
		controlKey: signing.publicKey,
		adapters: new Map([["stripe", Object.assign(new Stripe(), { manifest: raw })]]),
		vault: async (_c, ref) => ({ ref, environment: "development", secret: ref === "stripe-webhook-secret" ? o.webhookSecret : o.credential }),
		transport: o.transport,
		clock: o.clock,
	});
	const loaded = await ex.load();
	if (loaded.refused.length) throw new Error(`the executor refused the connector: ${JSON.stringify(loaded.refused)}`);
	const receiver: Receiver = { pool: o.execPool, connector, webhookSecret: o.webhookSecret, call: (c) => ex.call(connector, c), environment: "development", now: o.now };
	const ctx = { entity, policyVersion, role: role.controller };
	const db = await s.control.connect();
	const deliver = (d: { header: string; body: string }) => receive(receiver, d.header, d.body);

	// A refund through the whole authority path: submitted by compliance, approved by the routed approver, ready, and
	// its capability issued.
	async function refundRequest(charge: string, amount: number) {
		const sub = await a.submit({ requester: role.compliance, task, draft: { kind: "refund", entity, business, charge, amount_cents: amount, expires_at: o.expires }, at: o.at });
		if (!sub.ok) return sub;
		const title = (sub.value.approvers[0] ?? "gm") as RoleTitle;
		ok(await a.decide({ request: sub.value.request, approver: role[title], outcome: { outcome: "approved", expires_at: o.expires }, at: o.at }));
		ok(await a.reserve({ request: sub.value.request, at: o.at }));
		return { ok: true as const, value: { request: sub.value.request, approver: role[title], cap: ok(await a.issue({ request: sub.value.request, at: o.at })) } };
	}

	// The stop runbook's billing pause on a connector, the business's own unless the test names another. Only the owner
	// approves it.
	async function pauseRequest(voidOpen: boolean, on: ConnectorId = connector) {
		const sub = await a.submit({ requester: role.compliance, task, draft: { kind: "billing.pause", entity, business, connector: on, void_open_invoices: voidOpen, expires_at: o.expires }, at: o.at });
		if (!sub.ok) return sub;
		ok(await a.decide({ request: sub.value.request, approver: role.owner, outcome: { outcome: "approved", expires_at: o.expires }, at: o.at }));
		ok(await a.reserve({ request: sub.value.request, at: o.at }));
		return { ok: true as const, value: { request: sub.value.request, approvers: sub.value.approvers, cap: ok(await a.issue({ request: sub.value.request, at: o.at })) } };
	}

	// The billing.resume that owner.resume opened for a pause, if any, and its capability once the owner approves it at
	// `at`.
	const resumeOf = async (pause: string) =>
		(await s.admin.query("select id, state, action from action_request where action ->> 'kind' = 'billing.resume' and action ->> 'pause' = $1 order by id", [pause])).rows as { id: string; state: string; action: Record<string, unknown> }[];
	async function approveResume(request: string, at: Instant) {
		ok(await a.decide({ request: request as never, approver: role.owner, outcome: { outcome: "approved", expires_at: o.expires }, at }));
		ok(await a.reserve({ request: request as never, at }));
		return a.issue({ request: request as never, at });
	}

	// The business's ledger balance by account.
	const balances = async (): Promise<Record<string, number>> =>
		Object.fromEntries(
			(await s.admin.query("select p.account, sum(p.amount_cents)::int as total from posting p join journal_entry j on j.id = p.entry where j.entity = $1 and p.business = $2 group by p.account order by p.account", [entity, business])).rows.map((r) => [r.account, r.total]),
		);
	const obligations = async () => (await s.admin.query("select h.kind, o.amount_cents::int as amount, h.releases_at, o.closed_at from holdback h join obligation o on o.id = h.obligation where o.entity = $1 order by h.releases_at", [entity])).rows;
	// control's public key, which an executor process reads from its vault to check a capability.
	const controlKey = signing.publicKey;
	return { entity, business, role, task, a, t, ex, ctx, db, receiver, deliver, refundRequest, pauseRequest, resumeOf, approveResume, balances, obligations, connector, controlKey };
}
