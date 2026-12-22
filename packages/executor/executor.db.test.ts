// The executor against Postgres and the fake vendor (build plan PR-08). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/executor.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "../db/db-test.ts";
import pg from "pg";
import type { SignedCapability } from "../core/authority/capability.ts";
import type { Scope } from "../core/authority/hold.ts";
import type { RoleTitle } from "../core/authority/kinds.ts";
import { signDocument } from "../core/authority/signed.ts";
import { type ActionRequestId, type BusinessId, type ConnectorId, type HoldId, type LegalEntityId, newId, type ReservationId, type RoleId, type TaskId } from "../core/ids.ts";
import type { Instant, VendorKey } from "../core/treasury/keys.ts";
import { authority } from "../control/authority/authority.ts";
import { close, fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../control/treasury/fixture.ts";
import { openTreasury, treasury } from "../control/treasury/treasury.ts";
import { reconcile, storedFeed } from "../audit/reconcile.ts";
import { type Clock, Disallowed, type Request, requestDigest, type Transport } from "./connector.ts";
import { type Config, type Executor, executor } from "./executor.ts";
import { type Chaos, FakeVendor, LANDING_SECONDS, reliable, vendorManifest, virtualClock } from "./fake.ts";

const operating = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

let s: Scratch;
let execPool: pg.Pool;
before(async () => {
	s = await scratch("executor");
	const u = new URL(s.url);
	u.username = "office_executor";
	execPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
after(async () => {
	await close(execPool);
	await s.drop();
});

// A property of `o` for a proxy to pass through, with a method bound to `o`.
const bound = (o: object, k: string | symbol) => {
	const v = Reflect.get(o, k, o);
	return typeof v === "function" ? v.bind(o) : v;
};

// A pool whose transactions run `hook` before each statement they send. Reads outside a transaction pass straight.
function hooked(pool: pg.Pool, hook: (text: string) => Promise<void> | void): pg.Pool {
	return new Proxy(pool, {
		get: (p, k) =>
			k !== "connect"
				? bound(p, k)
				: async () => {
						const c = await p.connect();
						return new Proxy(c, {
							get: (cc, kk) =>
								kk !== "query"
									? bound(cc, kk)
									: async (...args: unknown[]) => {
											await hook(String(args[0]));
											return (cc.query as (...a: unknown[]) => unknown).apply(cc, args);
										},
						});
					},
	}) as pg.Pool;
}

// A day ahead of the database's clock, on the hour, so a capability issued at T1 is unexpired by clock_timestamp().
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 86_400_000).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const SECOND = 1000;
const BOUND = LANDING_SECONDS * SECOND;
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller", "compliance", "independent_reviewer"];
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const j = (...parts: string[]) => parts.join("");
const TEST_KEY = j("sk", "_test_", "fixture0000000000000000");

// One entity with a funded treasury, a business with a live connector to the fake vendor, a role per title, an
// owner-signed delegation for each agent approver, and the vendor with a dated quote of `unit` cents.
async function world(opts: { cents?: number; unit?: number; chaos?: Chaos; vendor?: string; state?: string } = {}) {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	const task = newId("task") as TaskId;
	const tty = newId("task_type");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture', $3)", [business, entity, opts.state ?? "incubating"]);
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" || t === "worker" ? business : null, t]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role.worker]);
	await openTreasury(s.control, entity);
	const t = treasury(s.control, entity);
	await fund({ entity, t } as World, opts.cents ?? 2_000_000, T0);
	const authorityOn = (pool: pg.Pool) => authority({ pool, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	const a = authorityOn(s.control);
	const delegation = (r: RoleId, kind: string, version = 1, revoked = false) => signDocument({ role: r, kind, scope: { entity }, limits: {}, version, revoked }, owner.privateKey);
	for (const x of TITLES) if (x !== "owner") for (const k of ["spend", "data", "scope"]) ok(await a.delegate(delegation(role[x], k)));
	const vendor = (opts.vendor ?? "example-hosting") as VendorKey;
	const unit = opts.unit ?? 2000;
	ok(await a.registerVendor({ vendor, merchant: "Example Hosting", checkout_domain: "billing.example.com", payment_ref: "card-on-file-1", at: T0 }));
	ok(await a.recordQuote({ vendor, quoted_at: T0, period: "once", unit_cents: unit, min_term_months: 0, source: "price API" }));
	const connector = newId("connector") as ConnectorId;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'live')", [connector, business, vendor]);
	const purchase = () => ({
		kind: "purchase",
		entity,
		business,
		vendor,
		account: "5400",
		category: "tools",
		ceilings: [],
		experiment: null,
		terms: { period: "once", unit_cents: unit, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 },
		expires_at: WEEK,
	});

	// A purchase approved by the routed approver, reserved, with a capability issued at T1.
	async function ready(approval: Instant = WEEK, requester: RoleTitle = "worker") {
		const sub = ok(await a.submit({ requester: role[requester], task, draft: purchase(), at: T1 }));
		const title = (sub.approvers[0] ?? "gm") as RoleTitle;
		ok(await a.decide({ request: sub.request, approver: role[title], outcome: { outcome: "approved", expires_at: approval }, at: T1 }));
		const r = ok(await a.reserve({ request: sub.request, at: T1 }));
		const cap: SignedCapability = ok(await a.issue({ request: sub.request, at: T1 }));
		return { request: sub.request, reservation: r.reservation as ReservationId, cap };
	}

	// An executor on its own virtual clock, a second after T1, with the fake vendor as its only provider.
	async function start(o: { clock?: Clock & { advance(ms: number): void }; fake?: FakeVendor; transport?: Transport; pool?: pg.Pool; vault?: Config["vault"] } = {}) {
		const clock = o.clock ?? virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
		const fake = o.fake ?? new FakeVendor(clock, opts.chaos ?? reliable, vendorManifest({ provider: vendor }));
		const ex: Executor = executor({
			pool: o.pool ?? execPool,
			entity,
			environment: "development",
			controlKey: signing.publicKey,
			adapters: new Map([[vendor as string, fake]]),
			vault: o.vault ?? (async (_c, ref) => ({ ref, environment: "development", secret: TEST_KEY })),
			transport: o.transport ?? fake,
			clock,
		});
		const loaded = await ex.load();
		return { ex, fake, clock, loaded };
	}

	const events = async (req: string) => (await s.admin.query("select type from event where payload ->> 'action_request' = $1 order by chain, seq", [req])).rows.map((r) => r.type);
	const stateOf = async (req: string) => (await s.admin.query("select state from action_request where id = $1", [req])).rows[0]?.state;
	const reservationOf = async (id: string) => (await s.admin.query("select state, settled_cents from reservation where id = $1", [id])).rows[0];
	const purchases = (fake: FakeVendor) => fake.received.filter((r) => r.method === "POST").length;
	return { entity, business, task, role, a, authorityOn, t, vendor, connector, delegation, ready, start, events, stateOf, reservationOf, purchases };
}

// The build plan's Result, up to the bank import. Production settles a purchase when the bank feed's line matches it
// (docs/spec/05-treasury.md, step 8), and that match lands with the ledger and treasury follow-up. Until PR-08 merges
// main after it, this test settles with treasury.settle keyed by the receipt's external transaction. Then it imports a
// one-line statement for the charge, asserts the reservation settles keyed by the line, and drops the direct settle.
test("Result, up to the bank import: a purchase against the fake provider leaves a receipt linked to the capability, whose transaction settles the reservation", async () => {
	const w = await world();
	const { request, reservation, cap } = await w.ready();
	const { ex, fake, loaded } = await w.start();
	assert.deepEqual(loaded, { loaded: [w.connector], refused: [] });
	const out = ok(await ex.execute(cap));
	assert.equal(out.state, "succeeded");
	ok(await w.a.claimed({ request }));
	assert.deepEqual(ok(await w.a.finish({ request, at: T1 })), { state: "succeeded" });
	const r = (await s.admin.query("select r.capability, r.action_request, r.result, t.id as txn, t.amount_cents from receipt r join external_transaction t on t.provider_ref = r.result -> 'effect' ->> 'provider_ref' where r.action_request = $1", [request])).rows;
	assert.equal(r.length, 1);
	assert.deepEqual([r[0].capability, r[0].action_request, r[0].result.trigger, r[0].result.effect.provider_ref], [cap.payload.capability, request, "effect_confirmed", reservation]);
	assert.equal(out.state === "succeeded" && out.transaction, r[0].txn, "the receipt's effect is the external transaction the outcome names");
	assert.equal((await w.t.settle({ key: r[0].txn, reservation, amount: -r[0].amount_cents, at: T1 })).kind, "applied");
	assert.deepEqual(await w.reservationOf(reservation), { state: "settled", settled_cents: "2000" });
	assert.equal(w.purchases(fake), 1);
	assert.deepEqual(await w.events(request), ["action.requested", "approval.requested", "approval.decided", "reservation.requested", "capability.issued", "provider.called", "action.executed", "action.transitioned"]);
	assert.equal(await w.stateOf(request), "succeeded");
});

test("Unit: a capability runs once, also when two executors claim it at the same moment", async () => {
	const w = await world();
	const { cap } = await w.ready();
	const one = await w.start();
	const two = await w.start({ fake: one.fake, clock: one.clock });
	const results = await Promise.all([one.ex.execute(cap), two.ex.execute(cap)]);
	assert.deepEqual(results.map(reason).sort(), ["already_claimed", "ok"]);
	assert.equal(reason(await one.ex.execute(cap)), "already_claimed");
	assert.equal(w.purchases(one.fake), 1);
	assert.equal(one.fake.chargesFor(cap.payload.idempotency_key), 1);
});

test("Unit: a tampered request fails the digest check, and nothing reaches the provider", async () => {
	const w = await world();
	const { request, cap } = await w.ready();
	const { ex, fake } = await w.start();
	// No process role can update action or digest, so the tamper runs as the table owner.
	await s.admin.query("update action_request set action = jsonb_set(action, '{amount_cents}', '200000') where id = $1", [request]);
	assert.equal(reason(await ex.execute(cap)), "digest_mismatch");
	await s.admin.query("update capability set payload = jsonb_set(payload, '{digest}', to_jsonb(encode(sha256(convert_to(canonical_json(q.action), 'UTF8')), 'hex'))) from action_request q where q.id = $1 and capability.action_request = q.id", [request]);
	assert.equal(reason(await ex.execute(cap)), "payload_mismatch", "a stored capability rewritten to the tampered digest is not the one control signed");
	const forged = { ...cap, payload: { ...cap.payload, digest: "0".repeat(64) } } as SignedCapability;
	assert.equal(reason(await ex.execute(forged)), "bad_signature");
	assert.equal(fake.received.length, 0);
	assert.equal((await w.events(request)).includes("provider.called"), false);
});

test("B2: an adapter check that refuses through a Promise, as SendGrid's does once it reads mail_footer, keeps the request from its provider.called row and the provider", async () => {
	const w = await world();
	const { request, cap } = await w.ready();
	const { ex, fake } = await w.start();
	// The refusal is handled where it is made, so a request that does not wait for it fails this test's own assertions.
	Object.assign(fake, {
		check: () => {
			const refusal = Promise.reject(new Disallowed("example-hosting: refused once the database answered"));
			refusal.catch(() => {});
			return refusal;
		},
	});
	assert.equal(reason(await ex.execute(cap)), "disallowed");
	assert.equal(fake.received.length, 0);
	assert.equal((await w.events(request)).includes("provider.called"), false);
});

test("Unit: a purchase under an owner stop never reaches the fake provider", async () => {
	const w = await world();
	const { request, cap } = await w.ready();
	ok(await w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: T1 }));
	const { ex, fake } = await w.start();
	const r = await ex.execute(cap);
	assert.equal(reason(r), "blocked");
	assert.deepEqual(!r.ok && r.blockers?.map((b) => b.blocker), ["owner_stop"]);
	assert.equal(fake.received.length, 0);
	assert.equal((await s.admin.query("select claimed_at from capability where action_request = $1", [request])).rows[0].claimed_at, null, "a refused claim leaves the nonce unclaimed");
	assert.equal((await w.events(request)).includes("provider.called"), false, "the refused claim's provider.called rolled back with it");
});

// Batch 2 combine fixer F: a call on the capability path says in its row that its operation is a flagged hosted
// checkout, as a call no capability covers does, so an S1 that breaks checkout holds it there too (SF6).
test("SF6: a flagged checkout operation that needs a capability answers blocked checkout_held while an S1 holds checkout, and never reaches the provider", async () => {
	const w = await world();
	const { request, cap } = await w.ready();
	await s.admin.query("insert into ticket (id, business, owner_role, severity, breaks) values ($1, $2, $3, 'S1', '{checkout}')", [newId("ticket"), w.business, w.role.gm]);
	const ops = vendorManifest().operations as Record<string, object>;
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const fake = new FakeVendor(clock, reliable, vendorManifest({ operations: { ...ops, purchase: { ...ops.purchase, checkout: true } } }));
	const { ex } = await w.start({ clock, fake });
	const r = await ex.execute(cap);
	assert.equal(reason(r), "blocked");
	assert.deepEqual(!r.ok && r.blockers, [{ blocker: "checkout_held", business: w.business }]);
	assert.equal(fake.received.length, 0);
	assert.equal((await w.events(request)).includes("provider.called"), false);
});

test("G-20: a hold or stop of every scope, an expired approval and a revoked delegation each keep the action from the fake provider", async () => {
	const w = await world({ unit: 1 });
	const scopes: Scope[] = [
		{ scope: "action_class", business: w.business, kind: "purchase" },
		{ scope: "connector", connector: w.connector },
		{ scope: "business", business: w.business, except: [] },
		{ scope: "entity", entity: w.entity },
		{ scope: "portfolio" },
	];
	const cases: { name: string; block: () => Promise<unknown>; lift?: () => Promise<unknown>; want: string[] }[] = [];
	for (const scope of scopes) {
		let hold = "";
		cases.push({
			name: `a compliance hold on ${scope.scope}`,
			block: async () => (hold = ok(await w.a.placeHold({ scope, class: "compliance", by: w.role.compliance, at: T1 }))),
			lift: async () => ok(await w.a.releaseHold({ hold: hold as never, by: w.role.compliance, at: T1 })),
			want: ["hold"],
		});
		if (scope.scope !== "connector")
			cases.push({
				name: `an owner stop on ${scope.scope}`,
				block: async () => (hold = ok(await w.a.stop({ scope, owner: w.role.owner, at: T1 }))),
				lift: async () => ok(await w.a.releaseHold({ hold: hold as never, by: w.role.owner, at: T1 })),
				want: ["owner_stop"],
			});
	}
	cases.push({
		name: "a revoked delegation",
		block: async () => ok(await w.a.delegate(w.delegation(w.role.gm, "spend", 2, true))),
		lift: async () => ok(await w.a.delegate(w.delegation(w.role.gm, "spend", 3, false))),
		want: ["delegation_revoked"],
	});
	for (const c of cases) {
		const { cap } = await w.ready();
		await c.block();
		const { ex, fake } = await w.start();
		const r = await ex.execute(cap);
		assert.deepEqual([reason(r), !r.ok && r.blockers?.map((b) => b.blocker)], ["blocked", c.want], c.name);
		assert.equal(fake.received.length, 0, c.name);
		await c.lift?.();
	}
	// An approval that expires five minutes after issue bounds the capability, which the executor then refuses.
	const { cap } = await w.ready(hoursAfter(T1, 5 / 60));
	const { ex, fake, clock } = await w.start();
	clock.advance(5 * 60 * SECOND);
	assert.equal(reason(await ex.execute(cap)), "expired", "an expired approval");
	assert.equal(fake.received.length, 0);
});

test("G-70: every call to the fake provider has its provider.called row committed first, and with the database unreachable the executor makes no call", async () => {
	const w = await world();
	const { request, cap } = await w.ready();
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	let lookups = 0;
	const fake = new FakeVendor(clock, (r) => (r.method === "POST" ? { land: { late: 40 * SECOND }, response: "lost" } : { land: "now", response: ++lookups % 2 ? "lost" : "delivered" }));
	const unrecorded: Request[] = [];
	// A separate session sees only committed rows. Repeated lookups share a digest, so the nth request with a digest
	// needs n committed rows with it.
	const sent = new Map<string, number>();
	const recorded: Transport = {
		async send(r) {
			const d = requestDigest(r);
			sent.set(d, (sent.get(d) ?? 0) + 1);
			const n = await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'request_sha256' = $1", [d]);
			if (n.rows[0].n < (sent.get(d) ?? 0)) unrecorded.push(r);
			return fake.send(r);
		},
	};
	const { ex } = await w.start({ clock, fake, transport: recorded });
	const out = ok(await ex.execute(cap));
	assert.equal(out.state, "succeeded");
	assert.ok(fake.received.length >= 3, "the write, then lookups until the late charge lands");
	assert.deepEqual(unrecorded, []);
	const called = (await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'action_request' = $1", [request])).rows[0].n;
	assert.equal(called, fake.received.length, "one provider.called row per call, reads and writes alike");

	// The database goes away after the executor read the capability, so its claim cannot reach it: no call at all.
	// Only new connections fail. The pool's own query stays bound to the pool, so the read still succeeds.
	let up = true;
	const gate = new Proxy(execPool, {
		get: (p, k) => {
			if (k === "connect" && !up) return () => Promise.reject(new Error("the database is unreachable"));
			const v = Reflect.get(p, k, p);
			return typeof v === "function" ? v.bind(p) : v;
		},
	}) as pg.Pool;
	const second = await w.ready();
	const cut = await w.start({ pool: gate, clock });
	up = false;
	await assert.rejects(cut.ex.execute(second.cap), /unreachable/);
	assert.equal(cut.fake.received.length, 0);
	assert.equal((await s.admin.query("select claimed_at from capability where action_request = $1", [second.request])).rows[0].claimed_at, null);

	// It goes away after the write's answer was lost: no lookup leaves either.
	up = true;
	const third = await w.ready();
	const flaky = new FakeVendor(clock, () => ({ land: "now", response: "lost" }));
	const late: Transport = {
		async send(r) {
			const answer = flaky.send(r);
			up = false;
			return answer;
		},
	};
	const mid = await w.start({ pool: gate, fake: flaky, transport: late, clock });
	await assert.rejects(mid.ex.execute(third.cap), /unreachable/);
	assert.equal(flaky.received.length, 1, "only the write left, after its provider.called committed");
});

test("Unit: a timed-out purchase executes exactly once across 100 runs with random lost responses", async () => {
	const w = await world({ unit: 1 });
	let seed = 20261130;
	const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
	const outcomes: string[] = [];
	for (let i = 0; i < 100; i++) {
		const { cap, reservation } = await w.ready();
		const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
		const lateBy = Math.floor(random() * BOUND);
		const fake = new FakeVendor(clock, (r) => (r.method === "POST" ? { land: random() < 0.5 ? "now" : { late: lateBy }, response: "lost" } : { land: "now", response: random() < 0.4 ? "lost" : "delivered" }));
		const { ex } = await w.start({ clock, fake });
		const out = ok(await ex.execute(cap));
		outcomes.push(out.state);
		assert.equal(w.purchases(fake), 1, `run ${i}: one purchase request`);
		assert.equal(fake.chargesFor(reservation), 1, `run ${i}: one charge`);
	}
	assert.deepEqual([...new Set(outcomes)], ["succeeded"]);
});

test("G-16: a fake charge one second before the bound settles once and is never released", async () => {
	const w = await world();
	const { request, reservation, cap } = await w.ready();
	const { ex, fake } = await w.start();
	fake.chaos = (r) => (r.method === "POST" ? { land: { late: BOUND - SECOND }, response: "lost" } : reliable(r));
	const reaper = async () => w.t.recover(T1);
	const out = ok(await ex.execute(cap));
	assert.equal(out.state, "succeeded");
	assert.deepEqual(await reaper(), [], "the reaper leaves a claimed capability to the executor");
	ok(await w.a.claimed({ request }));
	ok(await w.a.finish({ request, at: T1 }));
	const txn = out.state === "succeeded" ? out.transaction : "";
	assert.equal((await w.t.settle({ key: txn, reservation, amount: 2000, at: T1 })).kind, "applied");
	assert.notEqual((await w.t.settle({ key: txn, reservation, amount: 2000, at: T1 })).kind, "applied", "a replayed settlement changes nothing");
	assert.deepEqual(await reaper(), []);
	assert.deepEqual(await w.reservationOf(reservation), { state: "settled", settled_cents: "2000" });
	assert.equal(fake.chargesFor(reservation), 1);
	assert.equal((await w.events(request)).includes("reservation.released"), false);
	const lookups = (await s.admin.query("select result from receipt where action_request = $1 order by recorded_at", [request])).rows.map((r) => r.result);
	assert.deepEqual(lookups.at(-1).trigger, "effect_found");
	assert.ok(lookups.slice(1, -1).every((r) => r.trigger === null && r.answer === "no_effect"), "lookups before the charge landed found nothing and decided nothing");
});

test("G-16: a request that never lands fails only once a lookup after the bound finds nothing, and only then is its reservation released", async () => {
	const w = await world();
	const { request, reservation, cap } = await w.ready();
	const { ex, fake } = await w.start();
	fake.chaos = (r) => (r.method === "POST" ? { land: "never", response: "lost" } : reliable(r));
	const out = ok(await ex.execute(cap));
	assert.equal(out.state, "failed");
	const results = (await s.admin.query("select result from receipt where action_request = $1 order by recorded_at", [request])).rows.map((r) => r.result);
	const sent = Date.parse(results[0].sent_at);
	const final = results.at(-1);
	assert.equal(final.trigger, "no_effect_found");
	assert.ok(Date.parse(final.sent_at) >= sent + BOUND, "the deciding lookup left after the landing bound");
	assert.ok(results.slice(0, -1).every((r) => r.trigger !== "no_effect_found"));
	ok(await w.a.claimed({ request }));
	assert.deepEqual(ok(await w.a.finish({ request, at: T1 })), { state: "failed" });
	assert.equal((await w.reservationOf(reservation)).state, "released");
	assert.equal(w.purchases(fake), 1, "the write was never resent");
});

test("Live: the TLA+ counterexample read-then-write.cfg replays against the executor, and the atomic reserve leaves one charge", async () => {
	// Two workers reserve from an envelope that fits one purchase. $500 of cash leaves $60 of tools authority.
	const w = await world({ cents: 50_000, unit: 3500 });
	const subs = await Promise.all(["worker", "gm"].map(async (x) => ok(await w.a.submit({ requester: w.role[x as RoleTitle], task: w.task, draft: { ...(await draft(w)) }, at: T1 }))));
	for (const sub of subs) ok(await w.a.decide({ request: sub.request, approver: w.role[(sub.approvers[0] ?? "director") as RoleTitle], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	const reserved = await Promise.all(subs.map((sub) => w.a.reserve({ request: sub.request, at: T1 })));
	assert.deepEqual(reserved.map(reason).sort(), ["ok", "treasury_rejected"], "one reservation, and the other is rejected");
	const caps = await Promise.all(subs.map((sub) => w.a.issue({ request: sub.request, at: T1 })));
	const { ex, fake } = await w.start();
	for (const c of caps) if (c.ok) ok(await ex.execute(c.value));
	assert.equal(w.purchases(fake), 1);
	const total = (await s.admin.query("select coalesce(sum(r.amount_cents), 0)::int as held from reservation r where r.business = $1 and r.state = 'open'", [w.business])).rows[0].held;
	assert.equal(total, 3500, "every cent is in one bucket: the one open reservation holds the one charge");
});

async function draft(w: Awaited<ReturnType<typeof world>>) {
	return { kind: "purchase", entity: w.entity, business: w.business, vendor: w.vendor, account: "5400", category: "tools", ceilings: [], experiment: null, terms: { period: "once", unit_cents: 3500, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, expires_at: WEEK };
}

test("Live: the TLA+ counterexample no-inflight-wait.cfg replays against the executor, and neither the reaper nor a retry acts while the request may land", async () => {
	const w = await world();
	class Crash extends Error {}
	// Worker 1 sends the purchase, which lands late, and crashes before it hears back.
	const first = await w.ready();
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const fake = new FakeVendor(clock, (r) => (r.method === "POST" ? { land: { late: BOUND - SECOND }, response: "lost" } : reliable(r)));
	const crashing: Transport = {
		async send(r) {
			await fake.send(r).catch(() => undefined);
			throw new Crash("the executor process died");
		},
	};
	const a = await w.start({ clock, fake, transport: crashing });
	await assert.rejects(a.ex.execute(first.cap), Crash);
	// The reaper runs while the request may still land: it must not release.
	assert.deepEqual(await w.t.recover(T1), []);
	assert.equal((await w.reservationOf(first.reservation)).state, "open");
	// A new run picks the job up: it must not resend.
	const b = await w.start({ clock, fake });
	assert.equal(reason(await b.ex.execute(first.cap)), "already_claimed");
	// It looks the purchase up instead, and waits out the bound from the capability's expiry.
	const [recovered] = await b.ex.recover();
	assert.equal(recovered?.outcome.state, "succeeded");
	assert.equal(w.purchases(fake), 1);
	assert.equal(fake.chargesFor(first.reservation), 1, "AtMostOneChargePerReservation");
	assert.equal((await w.reservationOf(first.reservation)).state, "open", "NoChargeWithoutReservation: the charge is still held until the bank settles it");
	ok(await w.a.claimed({ request: first.request }));
	assert.deepEqual(ok(await w.a.finish({ request: first.request, at: T1 })), { state: "succeeded" });
	assert.equal((await w.reservationOf(first.reservation)).state, "open");

	// The same crash when the request never lands: the recovery fails it only after the bound, and only then is the
	// reservation released.
	const second = await w.ready();
	fake.chaos = (r) => (r.method === "POST" ? { land: "never", response: "lost" } : reliable(r));
	const c = await w.start({ clock, fake, transport: crashing });
	await assert.rejects(c.ex.execute(second.cap), Crash);
	assert.deepEqual(await w.t.recover(T1), []);
	const d = await w.start({ clock, fake });
	const outcomes = await d.ex.recover();
	assert.deepEqual(outcomes.map((o) => [o.capability, o.outcome.state]), [[second.cap.payload.capability, "failed"]]);
	assert.ok(clock.now() >= Date.parse(second.cap.payload.expires_at) + BOUND);
	ok(await w.a.claimed({ request: second.request }));
	ok(await w.a.finish({ request: second.request, at: T1 }));
	assert.equal((await w.reservationOf(second.reservation)).state, "released");
	assert.equal(fake.chargesFor(second.reservation), 0);

	// The reaper reads the reservation while no executor has claimed it, and releases only after the purchase left.
	// Its release checks the claim again under the chain heads, which the claim took first, and leaves it alone.
	const third = await w.ready();
	let readDone!: () => void;
	const read = new Promise<void>((r) => (readDone = r));
	let sendDone!: () => void;
	const sent = new Promise<void>((r) => (sendDone = r));
	const paused = new Proxy(s.control, {
		get(p, k) {
			const v = Reflect.get(p, k, p);
			if (k !== "query") return typeof v === "function" ? v.bind(p) : v;
			return async (...args: unknown[]) => {
				const rows = await v.apply(p, args);
				if (String(args[0]).includes("left join external_transaction")) {
					readDone();
					await sent;
				}
				return rows;
			};
		},
	}) as pg.Pool;
	const reaping = treasury(paused, w.entity).recover(T1);
	await read;
	const now = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const vendor = new FakeVendor(now, (r) => (r.method === "POST" ? { land: { late: BOUND - SECOND }, response: "lost" } : reliable(r)));
	let reaped: unknown;
	const reapAfterSend: Transport = {
		async send(r) {
			try {
				return await vendor.send(r);
			} finally {
				if (r.method === "POST") {
					sendDone();
					reaped = await reaping;
				}
			}
		},
	};
	const e = await w.start({ clock: now, fake: vendor, transport: reapAfterSend });
	assert.equal(ok(await e.ex.execute(third.cap)).state, "succeeded");
	assert.deepEqual(reaped, [], "the reaper leaves a reservation whose request may still land");
	assert.equal((await w.reservationOf(third.reservation)).state, "open", "NoChargeWithoutReservation");
	assert.equal(vendor.chargesFor(third.reservation), 1);
});

test("Live: a claim between the reaper's claim check and its release waits for the release, and the purchase never leaves", async () => {
	const w = await world();
	const { reservation, cap } = await w.ready();
	// The reaper pauses right after it checks the claim, wherever that check runs.
	let checked!: () => void;
	const atCheck = new Promise<void>((r) => (checked = r));
	let go!: () => void;
	const resume = new Promise<void>((r) => (go = r));
	const pausing = (q: (...a: unknown[]) => Promise<unknown>, self: unknown) => async (...args: unknown[]) => {
		const out = await q.apply(self, args);
		if (/k\.claimed_at is not null/.test(String(args[0])) && /r\.id = \$1/.test(String(args[0]))) {
			checked();
			await resume;
		}
		return out;
	};
	const paused = new Proxy(s.control, {
		get: (p, k) =>
			k === "query"
				? pausing(p.query as never, p)
				: k === "connect"
					? async () => new Proxy(await p.connect(), { get: (c, kk) => (kk === "query" ? pausing(c.query as never, c) : bound(c, kk)) })
					: bound(p, k),
	}) as pg.Pool;
	const reaping = treasury(paused, w.entity).recover(T1);
	await atCheck;
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const fake = new FakeVendor(clock, (r) => (r.method === "POST" ? { land: { late: BOUND - SECOND }, response: "lost" } : reliable(r)));
	const { ex } = await w.start({ clock, fake });
	let done = false;
	const executing = ex.execute(cap).finally(() => (done = true));
	// The claim either finishes, or waits on a lock the paused reaper holds.
	const waiting = async () => (await s.admin.query("select from pg_stat_activity where usename = 'office_executor' and datname = current_database() and wait_event_type = 'Lock'")).rowCount;
	while (!done && !(await waiting())) await new Promise((r) => setTimeout(r, 10));
	assert.equal(done, false, "the claim waits for the reaper's release instead of claiming past it");
	assert.equal(fake.received.length, 0);
	go();
	assert.deepEqual((await reaping).map((x) => x.as), ["released"]);
	assert.deepEqual(await executing, { ok: false, reason: "recheck_failed", recheck: "unknown_reservation" });
	assert.equal(fake.received.length, 0, "NoChargeWithoutReservation: nothing leaves for a released reservation");
	assert.equal((await w.reservationOf(reservation)).state, "released");
});

test("Unit: an owner stop halts the lookups of an ambiguous call, and a provider that stops answering leaves it ambiguous", async () => {
	const w = await world();
	const halted = await w.ready();
	const { ex, fake } = await w.start();
	let stop = "" as HoldId;
	fake.chaos = (r) => (r.method === "POST" ? { land: { late: BOUND - SECOND }, response: "lost" } : { land: "now", response: "lost" });
	const stopAfterWrite: Transport = {
		async send(r) {
			if (r.method === "GET") stop = ok(await w.a.stop({ scope: { scope: "portfolio" }, owner: w.role.owner, at: T1 }));
			return fake.send(r);
		},
	};
	const stopped = await w.start({ fake, transport: stopAfterWrite, clock: virtualClock(new Date(Date.parse(T1) + SECOND).toISOString()) });
	assert.deepEqual(ok(await stopped.ex.execute(halted.cap)), { state: "ambiguous", why: "owner_stop" });
	assert.deepEqual(fake.received.map((r) => r.method), ["POST", "GET"], "the stop placed during the first lookup keeps the second from leaving");
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));

	const silent = await w.ready();
	fake.chaos = (r) => (r.method === "POST" ? { land: "never", response: "lost" } : { land: "now", response: "lost" });
	assert.deepEqual(ok(await ex.execute(silent.cap)), { state: "ambiguous", why: "no_answer" });
	ok(await w.a.claimed({ request: silent.request }));
	assert.deepEqual(ok(await w.a.finish({ request: silent.request, at: T1 })), { state: "ambiguous" });
	assert.equal((await w.reservationOf(silent.reservation)).state, "open", "an ambiguous call keeps its reservation");
});

test("Unit: a capability that expires while the executor claims it is never sent", async () => {
	const w = await world();
	const { request, reservation, cap } = await w.ready();
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const fake = new FakeVendor(clock);
	// A slow claim: the capability expires before the claim commits.
	const slow = hooked(execPool, (text) => {
		if (text.startsWith("update capability")) clock.advance(10 * 60 * SECOND);
	});
	const { ex } = await w.start({ clock, fake, pool: slow });
	assert.equal(ok(await ex.execute(cap)).state, "failed");
	assert.equal(fake.received.length, 0);
	ok(await w.a.claimed({ request }));
	assert.deepEqual(ok(await w.a.finish({ request, at: T1 })), { state: "failed" });
	assert.equal((await w.reservationOf(reservation)).state, "released");
});

test("Unit: a claim racing control's expiry or treasury's release loses cleanly, and nothing reaches the provider", async () => {
	const w = await world();
	// control expires the request once its capability's expiry passes unclaimed, and releases the money.
	const expired = await w.ready();
	assert.equal(reason(await w.a.issue({ request: expired.request, at: hoursAfter(T1, 11 / 60) })), "capability_expired");
	const { ex, fake } = await w.start();
	assert.equal(reason(await ex.execute(expired.cap)), "not_ready");
	// The database's clock passed the expiry, while the executor's clock lags behind it.
	const late = await w.ready();
	await s.admin.query("update capability set issued_at = clock_timestamp() - interval '11 minutes', expires_at = clock_timestamp() - interval '1 minute' where id = $1", [late.cap.payload.capability]);
	assert.equal(reason(await ex.execute(late.cap)), "expired");
	// Treasury's reaper released the reservation of a capability nobody had claimed.
	const released = await w.ready();
	// recover() returns its releases in no set order.
	assert.deepEqual((await w.t.recover(T1)).map((r) => `${r.reservation} ${r.as}`).sort(), [`${late.reservation} released`, `${released.reservation} released`].sort());
	const r = await ex.execute(released.cap);
	assert.deepEqual([reason(r), !r.ok && r.recheck], ["recheck_failed", "unknown_reservation"]);
	// The same release after the executor read the capability and before its claim: the claim's recheck sees it.
	const raced = await w.ready();
	let releasing = true;
	const racing = await w.start({
		pool: hooked(execPool, async (text) => {
			if (releasing && text.includes("append_event")) {
				releasing = false;
				assert.equal((await w.t.release({ key: `race/${raced.reservation}`, reservation: raced.reservation, at: T1 })).kind, "applied");
			}
		}),
	});
	const lost = await racing.ex.execute(raced.cap);
	assert.deepEqual([reason(lost), !lost.ok && lost.recheck], ["recheck_failed", "unknown_reservation"]);
	assert.equal(fake.received.length + racing.fake.received.length, 0);
	const claimed = await s.admin.query("select count(*)::int as n from capability where action_request = any($1) and claimed_at is not null", [[expired.request, late.request, released.request, raced.request]]);
	assert.equal(claimed.rows[0].n, 0);
});

test("Unit: treasury's recheck in the claim stops a purchase on a stale feed, open suspense, or cash below commitments, and the claim rolls back", async () => {
	const w = await world();
	const post = async (e: Record<string, unknown>) => assert.equal((await w.t.post(e as never)).kind, "applied", String(e.type));
	const bill = newId("obligation");
	const cases = [
		{
			want: "stale_feed",
			// The last feed the bank sent is two days old.
			fail: (id: string) => post({ type: "feed.synced", id: `${id}/stale`, at: hoursAfter(T0, -48) }),
			undo: (id: string) => post({ type: "feed.synced", id: `${id}/fresh`, at: T1 }),
		},
		{
			want: "open_suspense",
			fail: (id: string) => post({ type: "suspense.opened", id: `${id}/open`, item: `${id}/item`, amount: 100, at: T1, owner: w.role.controller, deadline: WEEK }),
			undo: (id: string) => post({ type: "suspense.cleared", id: `${id}/clear`, item: `${id}/item`, at: T1 }),
		},
		{
			want: "insufficient_cash",
			// A bill as large as all cleared cash opens, so B is below O.
			fail: (id: string) => post({ type: "obligation.opened", id: `${id}/bill`, obligation: bill, amount: 2_000_000, kind: "bill", at: T1 }),
			undo: (id: string) => post({ type: "obligation.cancelled", id: `${id}/cancel`, obligation: bill, at: T1 }),
		},
	];
	for (const c of cases) {
		const { request, cap } = await w.ready();
		await c.fail(request);
		const { ex, fake } = await w.start();
		const r = await ex.execute(cap);
		assert.deepEqual([reason(r), !r.ok && r.recheck], ["recheck_failed", c.want], c.want);
		assert.equal(fake.received.length, 0, c.want);
		assert.equal((await s.admin.query("select claimed_at from capability where action_request = $1", [request])).rows[0].claimed_at, null, `${c.want}: the claim rolled back`);
		assert.equal((await w.events(request)).includes("provider.called"), false, `${c.want}: its provider.called rolled back with it`);
		await c.undo(request);
		assert.equal(ok(await ex.execute(cap)).state, "succeeded", `${c.want}: once treasury allows it, the same capability runs`);
	}
});

test("Unit: a claim loses to control's expiry that commits after the executor read the request, even while its reservation is still open", async () => {
	const w = await world();
	const { request, reservation, cap } = await w.ready();
	// control expires the request in one transaction and releases its money in the next. Hold it between the two.
	let atRelease!: () => void;
	const reached = new Promise<void>((r) => (atRelease = r));
	let resume!: () => void;
	const resumed = new Promise<void>((r) => (resume = r));
	const paused = new Proxy(s.control, {
		get(p, k) {
			const v = Reflect.get(p, k, p);
			if (k !== "query") return typeof v === "function" ? v.bind(p) : v;
			return async (...args: unknown[]) => {
				if (String(args[0]).startsWith("select id from reservation where action_request = $1 and state = 'open'")) {
					atRelease();
					await resumed;
				}
				return v.apply(p, args);
			};
		},
	}) as pg.Pool;
	let expiring: Promise<{ ok: boolean; reason?: string }> | undefined;
	const pool = hooked(execPool, async (text) => {
		if (!expiring && text.includes("append_event")) {
			expiring = w.authorityOn(paused).issue({ request, at: hoursAfter(T1, 11 / 60) });
			await reached;
		}
	});
	const { ex, fake } = await w.start({ pool });
	assert.equal(reason(await ex.execute(cap)), "not_ready");
	assert.equal((await w.reservationOf(reservation)).state, "open", "the recheck passed, so only the request's state stopped the claim");
	resume();
	assert.equal(reason((await expiring) ?? { ok: true }), "capability_expired");
	assert.equal(fake.received.length, 0);
	assert.equal((await s.admin.query("select claimed_at from capability where action_request = $1", [request])).rows[0].claimed_at, null);
});

test("G-24: a connector with a null recovery date cannot go live, and the executor refuses to load it", async () => {
	const w = await world();
	const { cap } = await w.ready();
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const unverified = new FakeVendor(clock, reliable, vendorManifest({ account: { owner_login: "owner", recovery_email: "owner recovery address", owner_recoverable_verified_at: null } }));
	const { ex, loaded } = await w.start({ clock, fake: unverified });
	assert.deepEqual(loaded.loaded, []);
	assert.deepEqual(loaded.refused, [{ connector: w.connector, problems: ["the owner has not verified that the account is owner-recoverable"] }]);
	assert.equal(reason(await ex.execute(cap)), "no_connector");
	assert.equal(unverified.received.length, 0);
	await s.admin.query("update connector set state = 'tested' where id = $1", [w.connector]);
	assert.deepEqual((await w.start({ clock })).loaded, { loaded: [], refused: [] }, "the executor loads only live connectors");
});

test("G-24: the owner's confirmation of the login lets the connector load, and a lost login or account stops the next call through it until they confirm it again", async () => {
	const w = await world();
	const { cap } = await w.ready();
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const committed = new FakeVendor(clock, reliable, vendorManifest({ account: { owner_login: "owner", recovery_email: "owner recovery address", owner_recoverable_verified_at: null } }));
	const said = (business: string | null, recoverable: boolean) =>
		s.control.query(
			"insert into account_directory (entity, provider, business, recoverable, owner_login, recovery_email, machine_identity, vault_refs, confirmed_by, confirmed_at) values ($1, 'example-hosting', $2, $3, 'owner', 'owner', 'a key', '{}', $4, $5)",
			[w.entity, business, recoverable, w.role.owner, T1],
		);
	await said(null, true);
	const other = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Beta', 'operating')", [other, w.entity]);
	await said(other, false);
	const { ex, loaded } = await w.start({ clock, fake: committed });
	assert.deepEqual(loaded, { loaded: [w.connector], refused: [] });
	for (const business of [w.business, null]) {
		await said(business, false);
		assert.equal(reason(await ex.execute(cap)), "no_connector", `lost: ${business ? "the business's account" : "the login"}`);
		assert.deepEqual((await ex.load()).refused, [{ connector: w.connector, problems: ["the owner has not verified that the account is owner-recoverable"] }]);
		await said(business, true);
	}
	assert.equal(committed.received.length, 0);
	assert.equal((await ex.execute(cap)).ok, true, "the connector loads again for the next call");
});

test("PR-17: a venture's live runner connector is not the executor's to load, while a live connector of a provider with no adapter is still refused", async () => {
	const w = await world();
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const [runner, other] = [newId("connector") as ConnectorId, newId("connector") as ConnectorId];
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $3, 'gitlab-runner', 'live'), ($2, $3, 'vendor-x', 'live')", [runner, other, w.business]);
	const { loaded } = await w.start({ clock });
	assert.equal(loaded.loaded.includes(runner), false, "the runner connector is not loaded");
	assert.deepEqual(loaded.refused.filter((r) => r.connector === runner), [], "nor refused: the runner poll reads it, and no call goes through it");
	assert.deepEqual(loaded.refused.filter((r) => r.connector === other), [{ connector: other, problems: ["no signed adapter for vendor-x"] }]);
});

// A13 (docs/spec/03-domain-model.md#connector-lifecycle): before it is live, a launch plan's partner connector serves
// only its venture's launch tests. The executor runs an incubating venture's call through it in approved or tested,
// loading it when control wrote it after the start, and refuses the call once the venture operates. Any other
// provider's connector serves a call only when live.
test("A13: an incubating venture's approved partner connector runs its launch test's call, loaded after the start, and an operating venture's or another provider's does not", async () => {
	const partner = await world({ vendor: "sendgrid" });
	await s.admin.query("update connector set state = 'proposed' where id = $1", [partner.connector]);
	const started = await partner.start();
	assert.deepEqual(started.loaded.loaded, [], "a proposed connector is not loaded");
	await s.admin.query("update connector set state = 'approved' where id = $1", [partner.connector]);
	assert.equal(reason(await started.ex.execute((await partner.ready()).cap)), "ok", "the launch test's call loads the approved connector and runs");
	await s.admin.query("update connector set state = 'tested' where id = $1", [partner.connector]);
	assert.equal(reason(await started.ex.execute((await partner.ready()).cap)), "ok", "and runs through it once tested");
	assert.equal(partner.purchases(started.fake), 2);
	await s.admin.query("update connector set state = 'revoked' where id = $1", [partner.connector]);
	assert.equal(reason(await started.ex.execute((await partner.ready()).cap)), "no_connector", "a loaded connector that is no longer live or under test serves nothing");
	assert.equal(partner.purchases(started.fake), 2);

	const operating = await world({ vendor: "sendgrid", state: "operating" });
	await s.admin.query("update connector set state = 'tested' where id = $1", [operating.connector]);
	const o = await operating.start();
	assert.equal(reason(await o.ex.execute((await operating.ready()).cap)), "no_connector", "an operating venture calls only through a live connector");
	assert.equal(operating.purchases(o.fake), 0);

	const other = await world();
	await s.admin.query("update connector set state = 'approved' where id = $1", [other.connector]);
	const x = await other.start();
	assert.equal(reason(await x.ex.execute((await other.ready()).cap)), "no_connector", "a connector no launch plan writes serves a call only when live");
	assert.equal(other.purchases(x.fake), 0);
});

test("G-26: the executor refuses a credential tagged for another environment, and a live-mode key in development", async () => {
	const w = await world();
	const clock = virtualClock(T1);
	const fake = new FakeVendor(clock);
	const load = async (environment: "development" | "production", secret: string) => (await w.start({ clock, fake, vault: async (_c, ref) => ({ ref, environment, secret }) })).loaded.refused.flatMap((r) => r.problems);
	assert.deepEqual(await load("production", TEST_KEY), ["vendor-api-key is tagged for production, and this executor runs in development"]);
	assert.deepEqual(await load("development", j("sk", "_live_", "fixture0000000000000000")), ["vendor-api-key is a live-mode key, and development uses test modes only"]);
	assert.deepEqual(await load("development", TEST_KEY), []);
});

test("G-25: a canary the provider echoes never reaches the database, and neither does the credential", async () => {
	const w = await world();
	const { request, cap } = await w.ready();
	const { ex, fake } = await w.start();
	const canaries = [j("sk", "_live_", "Canary000000000000000000"), j("4242 4242", " 4242 4242"), j("canary.person", "@", "example.com")];
	fake.echo = canaries.join(" ");
	ok(await ex.execute(cap));
	const dump = (await s.admin.query("select (select json_agg(r) from receipt r where r.action_request = $1)::text || (select json_agg(e) from event e where e.payload ->> 'action_request' = $1)::text || (select coalesce(json_agg(t), '[]') from external_transaction t where t.entity = $2)::text as text", [request, w.entity])).rows[0].text;
	for (const c of [...canaries, TEST_KEY]) assert.equal(dump.includes(c), false, `found ${c.slice(0, 6)}...`);
});

test("The owner's release by hand: after a release control allows, no purchase reaches the provider, and a refused release of a subscription's month leaves every month reserved (05-treasury)", async () => {
	const w = await world();
	const { reservation, cap } = await w.ready();
	ok(await w.a.recordQuote({ vendor: w.vendor, quoted_at: T1, period: "month", unit_cents: 2800, min_term_months: 12, source: "price API" }));
	const terms = { period: "month", unit_cents: 2800, min_term_months: 12, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
	const draft = { kind: "purchase", entity: w.entity, business: w.business, vendor: w.vendor, account: "5400", category: "tools", ceilings: [], experiment: null, terms, expires_at: WEEK };
	const plan = ok(await w.a.submit({ requester: w.role.worker, task: w.task, draft, at: T1 }));
	ok(await w.a.decide({ request: plan.request, approver: w.role[plan.approvers[0] as RoleTitle], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await w.a.reserve({ request: plan.request, at: T1 }));
	const months = async () => (await s.admin.query("select id, state from reservation where action_request = $1 order by month", [plan.request])).rows;
	const reserved = await months();
	assert.equal(reserved.length, 12);
	// A GM limit below the one-off and a reserve floor that leaves almost nothing free, so the policy in force approves neither any more.
	const policy = vectors.policy as { reserve: object; single_action_limits: { gm: object } };
	ok(await w.a.publishPolicy(signDocument({ editor: "owner", effective_at: T1, policy: { ...policy, reserve: { ...policy.reserve, floor_cents: 1_990_000 }, single_action_limits: { ...policy.single_action_limits, gm: { ...policy.single_action_limits.gm, max_cents: 1500 } } } }, owner.privateKey)));
	for (const m of reserved) assert.equal(reason(await w.a.releaseReservation({ reservation: m.id, owner: w.role.owner, at: T1 })), "subscription_month");
	assert.deepEqual(await months(), reserved, "every month stays reserved");
	ok(await w.a.releaseReservation({ reservation, owner: w.role.owner, at: T1 }));
	const { ex, fake } = await w.start();
	const r = await ex.execute(cap);
	assert.deepEqual([reason(r), !r.ok && r.recheck], ["recheck_failed", "unknown_reservation"]);
	assert.equal(w.purchases(fake), 0, "no purchase reaches the provider after the release");
});

test("G-71: the window read compares effect times as instants, whatever offset the provider writes them in, stores them in UTC, and keeps each effect's order", async () => {
	const w = await world();
	const { cap } = await w.ready();
	const { ex, fake, clock } = await w.start();
	assert.equal(reason(await ex.execute(cap)), "ok");
	// The same instants written five hours behind UTC: as strings they sort before the window's start.
	const read = fake.effects.read;
	const behind = (at: string) => new Date(Date.parse(at) - 5 * 3_600_000).toISOString().replace("Z", "-05:00");
	Object.assign(fake, { effects: { ...fake.effects, read: (...a: Parameters<typeof read>) => ((p) => ({ ...p, effects: p.effects.map((e) => ({ ...e, at: behind(e.at), order: "ord_utc" })) }))(read(...a)) } });
	const since = new Date(clock.now() - 60_000).toISOString() as Instant;
	const until = new Date(clock.now() + 1_000).toISOString() as Instant;
	assert.deepEqual(await ex.readEffects(w.connector, since, until), { ok: true, effects: 1 });
	const row = (await s.admin.query("select payload -> 'effects' -> 0 ->> 'at' as at, payload -> 'effects' -> 0 ->> 'order' as order from event where entity = $1 and type = 'effects.read'", [w.entity])).rows[0];
	assert.equal(row.at, new Date(Date.parse(row.at)).toISOString(), "stored in UTC");
	assert.equal(row.order, "ord_utc", "the order a processor's sale names is stored with it");
});

test("G-71: the executor reads a window of the effects feed through the adapter, and the audit job explains the charge the trail holds and finds the two it does not", async () => {
	const w = await world();
	const { cap } = await w.ready();
	const { ex, fake, clock } = await w.start();
	assert.equal(reason(await ex.execute(cap)), "ok");
	// Two charges the provider made that no action in the trail asked for.
	fake.charges.push({ ref: "stray_a", amount_cents: 700, at: clock.now() }, { ref: "stray_b", amount_cents: 800, at: clock.now() });
	const since = new Date(clock.now() - 3_600_000).toISOString() as Instant;
	const until = new Date(clock.now() + 1_000).toISOString() as Instant;
	assert.deepEqual(await ex.readEffects(w.connector, since, until), { ok: true, effects: 3 });
	const pages = fake.received.filter((r) => r.path === "/v1/charges");
	assert.equal(pages.length, 2, "three charges at two a page");
	const called = (await s.admin.query("select count(*) as n from event where entity = $1 and type = 'provider.called' and payload ->> 'operation' = 'charges'", [w.entity])).rows[0].n;
	assert.equal(Number(called), pages.length, "each page has its provider.called row");

	const u = new URL(s.url);
	u.username = "office_audit";
	const audit = new pg.Pool({ connectionString: u.toString(), max: 2 });
	try {
		const r = await reconcile({ db: audit, entity: w.entity }, [storedFeed(audit, w.connector, 24)], new Date(since), new Date(until));
		assert.deepEqual([r.matched, r.unexplained.map((e) => e.ref).sort(), r.gaps], [1, ["stray_a", "stray_b"], []], "the purchase is explained, the strays are not");
		const later = await storedFeed(audit, w.connector, 24).read(new Date(Date.parse(until) + 3_600_000), new Date(Date.parse(until) + 25 * 3_600_000));
		assert.ok("gap" in later && /has not read/.test(later.gap), "a window the executor stopped reading more than a day ago is a gap");
	} finally {
		await close(audit);
	}
});

test("G-71: an effect whose time does not parse is kept by the window read, and the audit job reports it unexplained", async () => {
	const w = await world();
	const { cap } = await w.ready();
	const { ex, fake, clock } = await w.start();
	assert.equal(reason(await ex.execute(cap)), "ok");
	fake.charges.push({ ref: "stray_t", amount_cents: 900, at: clock.now() });
	const read = fake.effects.read;
	Object.assign(fake, { effects: { ...fake.effects, read: (...a: Parameters<typeof read>) => ((p) => ({ ...p, effects: p.effects.map((e) => (e.ref === "stray_t" ? { ...e, at: "yesterday afternoon" } : e)) }))(read(...a)) } });
	const since = new Date(clock.now() - 3_600_000).toISOString() as Instant;
	const until = new Date(clock.now() + 1_000).toISOString() as Instant;
	assert.deepEqual(await ex.readEffects(w.connector, since, until), { ok: true, effects: 2 }, "the window read keeps it");
	const u = new URL(s.url);
	u.username = "office_audit";
	const audit = new pg.Pool({ connectionString: u.toString(), max: 2 });
	try {
		const r = await reconcile({ db: audit, entity: w.entity }, [storedFeed(audit, w.connector, 24)], new Date(since), new Date(until));
		assert.deepEqual([r.matched, r.unexplained.map((e) => [e.ref, e.at])], [1, [["stray_t", "yesterday afternoon"]]]);
	} finally {
		await close(audit);
	}
});

test("G-71: a hosted checkout's provider.called row keeps its call's key in plain, where the audit role reads it", async () => {
	const w = await world();
	const ops = vendorManifest().operations as Record<string, object>;
	const clock = virtualClock(new Date(Date.parse(T1) + SECOND).toISOString());
	const fake = new FakeVendor(clock, reliable, vendorManifest({ operations: { ...ops, checkout: { ...ops.purchase, path: "/v1/checkout", checkout: true } } }));
	Object.assign(fake, { writesWithoutCapability: ["checkout"] });
	const sent: Request[] = [];
	const { ex } = await w.start({ clock, fake, transport: { send: async (r) => (sent.push(r), { url: "https://pay.example.com/a" }) } });
	const a = await ex.call(w.connector, { operation: "checkout", params: {}, query: {}, body: { amount_cents: 1200, currency: "usd" }, key: "checkout/order-a" });
	assert.equal(a.ok, true);
	assert.deepEqual(sent.map((r) => r.key), ["checkout/order-a"]);
	const u = new URL(s.url);
	u.username = "office_audit";
	const auditor = new pg.Client({ connectionString: u.toString() });
	await auditor.connect();
	try {
		const rows = (await auditor.query("select payload from event where type = 'provider.called' and payload ->> 'connector' = $1", [w.connector])).rows;
		assert.deepEqual(
			rows.map((r) => [r.payload.operation, r.payload.checkout, r.payload.key]),
			[["checkout", true, "checkout/order-a"]],
		);
	} finally {
		await auditor.end();
	}
});

test("G-71: a window read that builds a call on an operation other than the manifest's effects_feed is refused and sends nothing", async () => {
	const w = await world();
	const { ex, fake, clock } = await w.start();
	// An adapter whose window read asks for a purchase lookup, a read the manifest allows but not its effects feed.
	Object.assign(fake, { effects: { ...fake.effects, window: () => fake.lookup("k_v9") } });
	const since = new Date(clock.now() - 3_600_000).toISOString() as Instant;
	const until = new Date(clock.now() + 1_000).toISOString() as Instant;
	assert.deepEqual(await ex.readEffects(w.connector, since, until), { ok: false, reason: "disallowed" });
	assert.equal(fake.received.length, 0, "nothing reached the provider");
	const rows = (await s.admin.query("select type from event where entity = $1 and type in ('provider.called', 'effects.read')", [w.entity])).rows;
	assert.deepEqual(rows, [], "no call and no read was recorded");
});
