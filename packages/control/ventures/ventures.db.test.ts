// The venture lifecycle against Postgres (build plan PR-15b): its Result and Unit items, and each guard read from its
// record. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/ventures/ventures.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { type ActionRequestId, type BusinessId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { VenturePolicy } from "../../core/ventures/triggers.ts";
import { after, before, test } from "../../db/db-test.ts";
import { dbLedger } from "../../runner/ledger.ts";
import { type Scratch, scratch, world } from "../treasury/fixture.ts";
import { ventures, type VentureSources } from "./ventures.ts";

const policy: VenturePolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).ventures;
const DAY_MS = 86_400_000;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString();
// G-18 reads the owner's limits under the owner's key; no owner row is set here.
const ownerKey = generateKeyPairSync("ed25519").publicKey;
// Every record the repository does not keep yet, wired to say nothing is live and nothing is missing.
const clean: VentureSources = { launchUntested: async () => 0, liveCheckouts: async () => 0, liveCampaigns: async () => 0, liveSubscriptions: async () => 0, customersWithoutNotice: async () => 0, payingCustomers: async () => 5 };

let s: Scratch;
let w: Awaited<ReturnType<typeof world>>;
let v: ReturnType<typeof ventures>;
const roles: Record<string, RoleId> = {};
before(async () => {
	s = await scratch("ventures");
	w = await world(s);
	for (const title of ["ceo", "controller", "compliance"]) {
		roles[title] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, null, $2)", [roles[title], title]);
	}
	v = ventures({ pool: s.control, policy, sources: clean, ownerKey });
});
after(async () => {
	await s.drop();
});

let charge = 0;
async function connector(business: BusinessId, state = "live", provider = "stripe"): Promise<string> {
	const id = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, $3, $4)", [id, business, provider, state]);
	return id;
}
// A paid order at a time, and a refund of it when asked.
async function sale(con: string, business: BusinessId, at: string, refunded = false): Promise<void> {
	const ch = `ch_fixture${++charge}`;
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, 4900, $6)", [con, `evt_s${charge}`, w.entity, business, ch, at]);
	if (refunded) await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.refunded', $5, 4900, $6)", [con, `evt_r${charge}`, w.entity, business, ch, at]);
}
// The payment feed's last completed sync for the entity.
async function synced(at: string): Promise<void> {
	await s.admin.query("insert into cycle_run (id, loop, planned_at, entity, deadline, started_at, state, output, recorded_at) values ($1, 'processor.backfill', $2, $3, $2, $2, 'completed', '{}', $2)", [newId("cycle_run"), at, w.entity]);
}
async function venture(state: string): Promise<BusinessId> {
	const id = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture venture', $3)", [id, w.entity, state]);
	return id;
}
// A director: a company role whose staffing pool the CEO puts the ventures in (docs/spec/06-agents-and-models.md#staffing-allowances).
let routes = 0;
async function director(...ventures: BusinessId[]): Promise<RoleId> {
	const id = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'director')", [id]);
	const route = `ventures-${++routes}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'claude-code', $2)", [route, 9000 + routes]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, director, amount_bps, set_by, set_at) values ($1, $2, 'director', $3, 1000, $4, now())", [w.entity, route, id, roles.ceo]);
	for (const b of ventures) await s.admin.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 100, $5, now())", [w.entity, route, b, id, roles.ceo]);
	return id;
}
async function gm(business: BusinessId): Promise<RoleId> {
	const id = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [id, business]);
	return id;
}
const state = async (b: BusinessId) => (await s.admin.query("select state from business where id = $1", [b])).rows[0].state;
const events = async (b: BusinessId) => (await s.admin.query("select payload from event where type = 'venture.transitioned' and business = $1 order by seq", [b])).rows.map((r) => `${r.payload.from} -> ${r.payload.to}`);
async function windDown(business: BusinessId, kind = "venture.wind_down", st = "approved"): Promise<ActionRequestId> {
	const task = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, (select id from task_type limit 1), $3, now() + interval '1 day')", [task, business, roles.ceo]);
	const id = newId("action_request") as ActionRequestId;
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, $6)", [id, task, roles.ceo, randomBytes(32).toString("hex"), { kind, business }, st]);
	return id;
}

test("PR-15b Result: a fixture venture moves to watch only from a trigger event", async () => {
	const biz = await venture("incubating");
	const dir = await director(biz);
	const con = await connector(biz);
	await sale(con, biz, ago(70.5));
	// Launched by its GM 70 days ago and verified by its director, from its first paid order and its launch tests.
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "launched", by: await gm(biz), verifiedBy: dir, at: ago(70) }), { ok: true, from: "incubating", to: "operating" });
	// 40 orders in its first 30 days, 10 of them refunded: a refund rate of 25%, above the 10% threshold.
	for (let i = 0; i < 39; i++) await sale(con, biz, ago(69 - i / 2), i < 10);
	// Nobody moves it to watch by hand: not its director, not the CEO, and not a write that skips control.
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "watch_triggered", by: dir, at: ago(1) }), { ok: false, reason: "not_decider" });
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "watch_triggered", by: roles.ceo!, at: ago(1) }), { ok: false, reason: "not_decider" });
	await assert.rejects(s.control.query("update business set state = 'watch' where id = $1", [biz]), { code: "23514", message: /only with its transition record/ });
	// A forged transition with an evaluation of its own transaction that did not say watch is refused too.
	const c = await s.control.connect();
	try {
		await c.query("begin");
		await c.query("insert into venture_evaluation (business, evaluated_at, verdict, reason, windows) values ($1, $2, 'none', null, '[]')", [biz, ago(2)]);
		await c.query("insert into venture_transition (business, from_state, event, to_state, evaluated_at, at) values ($1, 'operating', 'watch_triggered', 'watch', $2, $2)", [biz, ago(2)]);
		await assert.rejects(c.query("update business set state = 'watch' where id = $1", [biz]), { code: "23514", message: /only from a watch evaluation \(G-42\)/ });
	} finally {
		await c.query("rollback");
		c.release();
	}
	assert.equal(await state(biz), "operating");
	// The trigger: a fresh payment feed and a closed window over the refund threshold.
	await synced(ago(0.1));
	const r = await v.evaluate({ entity: w.entity, business: biz, at: ago(0) });
	assert.deepEqual(r, { ok: true, verdict: { verdict: "watch", reason: "refund_rate" }, moved: true });
	assert.equal(await state(biz), "watch");
	assert.deepEqual(await events(biz), ["incubating -> operating", "operating -> watch"]);
	const t = (await s.admin.query("select event, decided_by, evaluated_at from venture_transition where business = $1 and to_state = 'watch'", [biz])).rows[0];
	assert.equal(t.event, "watch_triggered");
	assert.equal(t.decided_by, null);
	assert.equal(new Date(t.evaluated_at).toISOString(), ago(0));
});

test("G-42: the database moves a venture to watch only on a watch evaluation of the same transaction, and only once", async () => {
	const biz = await venture("operating");
	// A watch verdict of 100 days ago, from another transaction, moves nothing.
	await s.control.query("insert into venture_evaluation (business, evaluated_at, verdict, reason, windows) values ($1, $2, 'watch', 'contribution', '[]')", [biz, ago(100)]);
	const c = await s.control.connect();
	try {
		await c.query("begin");
		await c.query("insert into venture_transition (business, from_state, event, to_state, evaluated_at, at) values ($1, 'operating', 'watch_triggered', 'watch', $2, now())", [biz, ago(100)]);
		await assert.rejects(c.query("update business set state = 'watch' where id = $1", [biz]), { code: "23514", message: /only from a watch evaluation \(G-42\)/ });
		await c.query("rollback");
		// A fresh one moves it once: after a forged return to operating, the same evaluation cannot move it again.
		await c.query("begin");
		await c.query("insert into venture_evaluation (business, evaluated_at, verdict, reason, windows) values ($1, $2, 'watch', 'contribution', '[]')", [biz, ago(1)]);
		await c.query("insert into venture_transition (business, from_state, event, to_state, evaluated_at, at) values ($1, 'operating', 'watch_triggered', 'watch', $2, now())", [biz, ago(1)]);
		await c.query("update business set state = 'watch' where id = $1", [biz]);
		await c.query("insert into venture_transition (business, from_state, event, to_state, decided_by, at) values ($1, 'watch', 'recovered', 'operating', $2, now())", [biz, roles.ceo]);
		await c.query("update business set state = 'operating' where id = $1", [biz]);
		await assert.rejects(c.query("insert into venture_transition (business, from_state, event, to_state, evaluated_at, at) values ($1, 'operating', 'watch_triggered', 'watch', $2, now())", [biz, ago(1)]), { code: "23505" });
	} finally {
		await c.query("rollback");
		c.release();
	}
	// control cannot stamp an evaluation's transaction itself.
	await assert.rejects(s.control.query("insert into venture_evaluation (business, evaluated_at, verdict, reason, windows, tx) values ($1, $2, 'none', null, '[]', txid_current())", [biz, ago(3)]), { code: "42501" });
	assert.equal(await state(biz), "operating");
});

const emit = async (b: BusinessId, type: string, payload: object) => {
	const id = newId("event");
	await s.control.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [id, type, w.entity, b, payload]);
	return id;
};
// A connector a launch plan's step made: approved, with its step's done event as the evidence.
const planned = async (b: BusinessId, provider: string, st: string) => {
	const id = await connector(b, st, provider);
	const done = await emit(b, "provisioning.step_done", { plan: "launch", step: provider });
	await emit(b, "connector.transitioned", { connector: id, provider, from: "proposed", to: "approved", evidence: done });
	return id;
};
// An incubating venture with a sale, ready to launch but for its planned connectors.
const launchable = async () => {
	const biz = await venture("incubating");
	const [dir, by] = [await director(biz), await gm(biz)];
	await sale(await connector(biz), biz, ago(70.5));
	return { biz, launch: () => v.move({ entity: w.entity, business: biz, event: "launched", by, verifiedBy: dir, at: ago(70) }) };
};

test("L74: launched refuses connector_not_live while a connector its launch plan made is not live, naming each, and moves once all are", async () => {
	const biz = await venture("incubating");
	const dir = await director(biz);
	const by = await gm(biz);
	const con = await connector(biz);
	await sale(con, biz, ago(70.5));
	// Two connectors the launch plan's steps made, each approved with its step's done event as the evidence. A tested
	// connector no plan made, and another venture's planned connector, do not hold the launch.
	const made = [await planned(biz, "m365-mail", "tested"), await planned(biz, "sendgrid", "approved")];
	await connector(biz, "tested", "slack");
	await planned(await venture("incubating"), "m365-mail", "tested");
	const launch = () => v.move({ entity: w.entity, business: biz, event: "launched", by, verifiedBy: dir, at: ago(70) });
	assert.deepEqual(await launch(), { ok: false, reason: "connector_not_live", connectors: [...made].sort() });
	assert.equal(await state(biz), "incubating");
	await s.admin.query("update connector set state = 'live' where id = $1", [made[0]]);
	assert.deepEqual(await launch(), { ok: false, reason: "connector_not_live", connectors: [made[1]] });
	await s.admin.query("update connector set state = 'live' where id = $1", [made[1]]);
	assert.deepEqual(await launch(), { ok: true, from: "incubating", to: "operating" });
});

// L80 (V7's F2): a revoked planned connector stops holding the launch once the business has a live connector of its
// provider, the replacement L75 asks for.
test("L80: a revoked planned connector stops holding the launch once a live connector of its provider replaces it", async () => {
	const { biz, launch } = await launchable();
	const old = await planned(biz, "sendgrid", "revoked");
	assert.deepEqual(await launch(), { ok: false, reason: "connector_not_live", connectors: [old] });
	const replacement = await planned(biz, "sendgrid", "approved");
	assert.deepEqual(await launch(), { ok: false, reason: "connector_not_live", connectors: [old, replacement].sort() }, "a replacement that is not live replaces nothing");
	await s.admin.query("update connector set state = 'live' where id = $1", [replacement]);
	assert.deepEqual(await launch(), { ok: true, from: "incubating", to: "operating" });
	assert.equal(await state(biz), "operating");
});

// L75 still holds: with no live connector of its provider in the business, a revoked planned connector refuses the launch.
test("L80: a revoked planned connector with no live connector of its provider in its business still refuses the launch", async () => {
	const { biz, launch } = await launchable();
	const old = await planned(biz, "sendgrid", "revoked");
	// A live connector of another provider, and another business's live connector of the same provider, replace nothing.
	await connector(biz, "live", "m365-mail");
	await connector(await venture("operating"), "live", "sendgrid");
	assert.deepEqual(await launch(), { ok: false, reason: "connector_not_live", connectors: [old] });
	assert.equal(await state(biz), "incubating");
});

test("PR-15b Unit, G-42: a stale feed with a low window gives data_incident and no transition", async () => {
	const biz = await venture("incubating");
	const dir = await director(biz);
	const con = await connector(biz);
	await sale(con, biz, ago(70.5));
	assert.equal((await v.move({ entity: w.entity, business: biz, event: "launched", by: await gm(biz), verifiedBy: dir, at: ago(70) })).ok, true);
	for (let i = 0; i < 39; i++) await sale(con, biz, ago(69 - i / 2), i < 10);
	// The payment feed is the entity's: here it last synced 30 hours before this evaluation, later than any other
	// test's sync.
	const at = new Date(NOW + 2 * DAY_MS).toISOString();
	await synced(new Date(Date.parse(at) - 30 * 3_600_000).toISOString());
	assert.deepEqual(await v.evaluate({ entity: w.entity, business: biz, at }), { ok: true, verdict: { verdict: "data_incident", reason: "stale_feed" }, moved: false });
	assert.equal(await state(biz), "operating");
	const e = (await s.admin.query("select verdict, reason, windows from venture_evaluation where business = $1 and evaluated_at = $2", [biz, at])).rows[0];
	assert.deepEqual([e.verdict, e.reason, e.windows], ["data_incident", "stale_feed", []]);
	assert.deepEqual(await events(biz), ["incubating -> operating"]);
});

test("PR-15b Result, Unit, G-43: closing with a 119-day-old sale is refused with dispute_window_open, in control and in the database", async () => {
	const biz = await venture("commercially_closed");
	const con = await connector(biz, "revoked");
	await sale(con, biz, ago(119));
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "financially_closed", by: roles.controller!, verifiedBy: roles.compliance!, at: ago(0) }), { ok: false, reason: "dispute_window_open" });
	// The database refuses the same move when a caller skips control.
	const c = await s.control.connect();
	try {
		await c.query("begin");
		await c.query("insert into venture_transition (business, from_state, event, to_state, decided_by, verified_by, at) values ($1, 'commercially_closed', 'financially_closed', 'financially_closed', $2, $3, now())", [biz, roles.controller, roles.compliance]);
		await assert.rejects(c.query("update business set state = 'financially_closed' where id = $1", [biz]), { code: "23514", message: /dispute_window_open/ });
	} finally {
		await c.query("rollback");
		c.release();
	}
	assert.equal(await state(biz), "commercially_closed");
	// A day later the window has passed, and both the Controller and Compliance close it.
	const later = await venture("commercially_closed");
	await sale(await connector(later, "revoked"), later, ago(120.01));
	assert.deepEqual(await v.move({ entity: w.entity, business: later, event: "financially_closed", by: roles.controller!, at: ago(0) }), { ok: false, reason: "not_decider" });
	assert.deepEqual(await v.move({ entity: w.entity, business: later, event: "financially_closed", by: roles.controller!, verifiedBy: roles.compliance!, at: ago(0) }), { ok: true, from: "commercially_closed", to: "financially_closed" });
});

test("G-43: each close record refuses from its record, and a record nobody keeps yet refuses as record_missing", async () => {
	const biz = await venture("commercially_closed");
	await connector(biz, "live");
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "financially_closed", by: roles.controller!, verifiedBy: roles.compliance!, at: ago(0) }), { ok: false, reason: "live_connector" });
	await windDown(biz, "refund", "approved");
	await s.admin.query("update connector set state = 'revoked' where business = $1", [biz]);
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "financially_closed", by: roles.controller!, verifiedBy: roles.compliance!, at: ago(0) }), { ok: false, reason: "refund_open" });
	// A source that answers no record refuses the close as record_missing.
	const winding = await venture("winding_down");
	const missing = ventures({ pool: s.control, policy, sources: { ...clean, liveCampaigns: async () => null } });
	// Its GM decides, and the CEO verifies, standing in as director for a venture in the CEO pool.
	const close = { entity: w.entity, business: winding, event: "commercially_closed", by: await gm(winding), verifiedBy: roles.ceo!, at: ago(0) } as const;
	assert.deepEqual(await missing.move(close), { ok: false, reason: "record_missing" });
	const notices = ventures({ pool: s.control, policy, sources: { ...clean, customersWithoutNotice: async () => 2 } });
	assert.deepEqual(await notices.move(close), { ok: false, reason: "notice_missing" });
	assert.deepEqual(await v.move(close), { ok: true, from: "winding_down", to: "commercially_closed" });
});

test("G-43: the subscription register is the live-subscription record: a subscription that still renews refuses the close, and a cancelled one running to its term's end does not", async () => {
	const winding = await venture("winding_down");
	const { liveSubscriptions: _, ...others } = clean;
	const register = ventures({ pool: s.control, policy, sources: others });
	const close = { entity: w.entity, business: winding, event: "commercially_closed", by: await gm(winding), verifiedBy: roles.ceo!, at: ago(0) } as const;
	const sub = newId("subscription");
	await s.admin.query("insert into subscription (id, business, owner_role, renews_on, monthly_cents, min_term_months) values ($1, $2, $3, current_date + 20, 2900, 1)", [sub, winding, await gm(winding)]);
	assert.deepEqual(await register.move(close), { ok: false, reason: "live_subscription" });
	const [tty, review] = [newId("task_type"), newId("task")];
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [review, winding, tty, await gm(winding)]);
	await s.admin.query("update subscription set state = 'renewal_due', review_task = $2 where id = $1", [sub, review]);
	assert.deepEqual(await register.move(close), { ok: false, reason: "live_subscription" });
	await s.admin.query("update subscription set state = 'cancelled', ends_on = current_date + 20 where id = $1", [sub]);
	assert.deepEqual(await register.move(close), { ok: true, from: "winding_down", to: "commercially_closed" });
});

test("G-43: an open holdback of either kind refuses financially_closed, and a released one does not", async () => {
	for (const kind of ["refund", "dispute"] as const) {
		const biz = await venture("commercially_closed");
		const con = await connector(biz, "revoked");
		await sale(con, biz, ago(200));
		const obligation = newId("obligation");
		await s.admin.query("insert into obligation (id, entity, business, kind, amount_cents) values ($1, $2, $3, 'holdback', 4900)", [obligation, w.entity, biz]);
		await s.admin.query("insert into holdback (obligation, connector, sale, kind, releases_at) values ($1, $2, $3, $4, now() + interval '30 days')", [obligation, con, `evt_s${charge}`, kind]);
		const close = { entity: w.entity, business: biz, event: "financially_closed", by: roles.controller!, verifiedBy: roles.compliance!, at: ago(0) } as const;
		assert.deepEqual(await v.move(close), { ok: false, reason: "holdback_open" }, kind);
		await s.admin.query("update obligation set closed_at = now() where id = $1", [obligation]);
		assert.deepEqual(await v.move(close), { ok: true, from: "commercially_closed", to: "financially_closed" }, kind);
	}
});

test("G-42, G-43: the database refuses a forged move outside the table, to a state its row does not name, under a hold, or into winding_down without the CEO's approval", async () => {
	// A row and a state change as office_control, past control, rolled back: the error, or ok.
	const forge = async (business: BusinessId, row: [string, string, string, RoleId, RoleId | null, ActionRequestId | null], to = row[2]) => {
		const c = await s.control.connect();
		try {
			await c.query("begin");
			await c.query("insert into venture_transition (business, from_state, event, to_state, decided_by, verified_by, request, at) values ($1, $2, $3, $4, $5, $6, $7, now())", [business, ...row]);
			return await c.query("update business set state = $2 where id = $1", [business, to]).then(() => "ok", (e: Error) => e.message);
		} finally {
			await c.query("rollback");
			c.release();
		}
	};
	const incubating = await venture("incubating");
	assert.match(await forge(incubating, ["incubating", "recovered", "operating", roles.ceo!, null, null]), /no transition recovered from incubating to operating/);
	assert.match(await forge(incubating, ["incubating", "launched", "operating", roles.ceo!, roles.controller!, null], "turnaround"), /only with its transition record/);
	const watched = await venture("watch");
	const hold = newId("hold");
	await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'business', $2, 'compliance', 'compliance')", [hold, watched]);
	try {
		assert.match(await forge(watched, ["watch", "recovered", "operating", roles.ceo!, null, null]), /a hold stops every move but winding_down/);
		assert.match(await forge(watched, ["watch", "no_testable_cause", "winding_down", roles.ceo!, null, await windDown(watched, "venture.wind_down", "pending_approval")]), /needs the CEO's approved venture\.wind_down/);
		assert.equal(await forge(watched, ["watch", "no_testable_cause", "winding_down", roles.ceo!, null, await windDown(watched)]), "ok");
	} finally {
		await s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [hold, roles.compliance]);
	}
	assert.deepEqual([await state(incubating), await state(watched)], ["incubating", "watch"]);
});

test("G-42: under a hold, evaluate records the watch verdict and moves nothing", async () => {
	const biz = await venture("operating");
	const con = await connector(biz);
	for (let i = 0; i < 40; i++) await sale(con, biz, ago(69 - i / 2), i < 10);
	await synced(ago(0.07));
	const hold = newId("hold");
	await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'business', $2, 'compliance', 'compliance')", [hold, biz]);
	try {
		assert.deepEqual(await v.evaluate({ entity: w.entity, business: biz, at: ago(0) }), { ok: true, verdict: { verdict: "watch", reason: "refund_rate" }, moved: false });
	} finally {
		await s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [hold, roles.compliance]);
	}
	assert.equal(await state(biz), "operating");
	assert.deepEqual((await s.admin.query("select verdict from venture_evaluation where business = $1", [biz])).rows, [{ verdict: "watch" }]);
});

test("G-42: the payment feed is the entity's own last completed backfill", async () => {
	const biz = await venture("operating");
	await sale(await connector(biz), biz, ago(5));
	const at = new Date(NOW + 10 * DAY_MS).toISOString();
	const hoursBefore = (h: number) => new Date(Date.parse(at) - h * 3_600_000).toISOString();
	const other = newId("legal_entity");
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	const run = (entity: string, state: "completed" | "missed", when: string) =>
		s.admin.query("insert into cycle_run (id, loop, planned_at, entity, deadline, started_at, state, output, reason, recorded_at) values ($1, 'processor.backfill', $2, $3, $2, $2, $4, $5, $6, $2)", [newId("cycle_run"), when, entity, state, state === "completed" ? {} : null, state === "missed" ? "fixture" : null]);
	// The entity's last completed backfill is two days old. An hour ago its backfill was missed, and another entity's
	// completed: neither makes this entity's feed fresh.
	await run(w.entity, "completed", hoursBefore(48));
	await run(w.entity, "missed", hoursBefore(1));
	await run(other, "completed", hoursBefore(1));
	assert.deepEqual(await v.evaluate({ entity: w.entity, business: biz, at }), { ok: true, verdict: { verdict: "data_incident", reason: "stale_feed" }, moved: false });
});

test("03: a watch venture's director moves it back to operating once the first sampled window since watch is in band", async () => {
	const biz = await venture("watch");
	const dir = await director(biz);
	const con = await connector(biz);
	// control moved it to watch 40 days ago, and it has had 30 orders since, none refunded and no S1.
	await s.admin.query("insert into venture_evaluation (business, evaluated_at, verdict, reason, windows) values ($1, $2, 'watch', 'contribution', '[]')", [biz, ago(40)]);
	await s.admin.query("insert into venture_transition (business, from_state, event, to_state, evaluated_at, at) values ($1, 'operating', 'watch_triggered', 'watch', $2, $2)", [biz, ago(40)]);
	for (let i = 0; i < 30; i++) await sale(con, biz, ago(39 - i / 2));
	// The window closes 30 days after the move: before then nothing is back in band.
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "recovered", by: dir, at: ago(11) }), { ok: false, reason: "out_of_band" });
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "recovered", by: dir, at: ago(0) }), { ok: true, from: "watch", to: "operating" });
});

test("03: a wind-down needs the CEO's approved venture.wind_down, and a hold stops every move but winding down", async () => {
	const biz = await venture("watch");
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "no_testable_cause", by: roles.ceo!, at: ago(0) }), { ok: false, reason: "no_wind_down" });
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "no_testable_cause", by: roles.ceo!, request: await windDown(biz, "venture.wind_down", "pending_approval"), at: ago(0) }), { ok: false, reason: "no_wind_down" });
	const hold = newId("hold");
	await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'business', $2, 'compliance', 'compliance')", [hold, biz]);
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "recovered", by: roles.ceo!, at: ago(0) }), { ok: false, reason: "held" });
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "no_testable_cause", by: roles.ceo!, request: await windDown(biz), at: ago(0) }), { ok: true, from: "watch", to: "winding_down" });
	await s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [hold, roles.compliance]);
});

test("G-43: the move to winding_down runs onWindingDown inside its transaction, and a throw there refuses the move", async () => {
	const biz = await venture("watch");
	const failing = ventures({ pool: s.control, policy, sources: clean, onWindingDown: async () => Promise.reject(new Error("no notice task")) });
	await assert.rejects(failing.move({ entity: w.entity, business: biz, event: "no_testable_cause", by: roles.ceo!, request: await windDown(biz), at: ago(0) }), /no notice task/);
	assert.equal(await state(biz), "watch", "the move rolled back");
	const seen: string[] = [];
	const opening = ventures({
		pool: s.control,
		policy,
		sources: clean,
		onWindingDown: async (c, x) => void seen.push(`${x.business} ${(await c.query("select state from business where id = $1", [x.business])).rows[0].state}`),
	});
	assert.deepEqual(await opening.move({ entity: w.entity, business: biz, event: "no_testable_cause", by: roles.ceo!, request: await windDown(biz), at: ago(0) }), { ok: true, from: "watch", to: "winding_down" });
	assert.deepEqual(seen, [`${biz} winding_down`], "it runs once, and sees the move it belongs to");
});

test("04: a venture's director is the director whose pool holds it, and the CEO stands in only for the CEO pool", async () => {
	const [biz, other, unpooled] = [await venture("watch"), await venture("watch"), await venture("watch")];
	const [mine, theirs] = [await director(biz), await director(other)];
	const gmOther = await gm(other);
	const recovered = (business: BusinessId, by: RoleId) => v.move({ entity: w.entity, business, event: "recovered", by, at: ago(0) });
	// Neither the other pool's director nor the CEO decides a pooled venture's director move, and another venture's
	// role does not act for it at all.
	assert.deepEqual(await recovered(biz, theirs), { ok: false, reason: "not_decider" });
	assert.deepEqual(await recovered(biz, roles.ceo!), { ok: false, reason: "not_decider" });
	assert.deepEqual(await recovered(biz, gmOther), { ok: false, reason: "unknown_role" });
	// Its own director's move reaches the guards: no sampled window since the move to watch.
	assert.deepEqual(await recovered(biz, mine), { ok: false, reason: "out_of_band" });
	// A venture in the CEO pool has no director but the CEO.
	assert.deepEqual(await recovered(unpooled, roles.ceo!), { ok: false, reason: "out_of_band" });
	assert.deepEqual(await recovered(unpooled, mine), { ok: false, reason: "not_decider" });
});

test("03: the GM moves a venture to operating and to commercially_closed, and its director verifies", async () => {
	const biz = await venture("incubating");
	const [dir, manager] = [await director(biz), await gm(biz)];
	const step = (event: "launched" | "commercially_closed", by: RoleId, verifiedBy?: RoleId) => v.move({ entity: w.entity, business: biz, event, by, ...(verifiedBy ? { verifiedBy } : {}), at: ago(1) });
	// No paid order yet, so no launch.
	assert.deepEqual(await step("launched", manager, dir), { ok: false, reason: "no_paid_order" });
	await sale(await connector(biz, "revoked"), biz, ago(2));
	for (const event of ["launched", "commercially_closed"] as const) {
		// The GM without its director's verification, and the director as the decider, are refused.
		assert.deepEqual(await step(event, manager), { ok: false, reason: "not_decider" });
		assert.deepEqual(await step(event, dir), { ok: false, reason: "not_decider" });
		assert.deepEqual(await step(event, dir, manager), { ok: false, reason: "not_decider" });
		assert.deepEqual(await step(event, manager, dir), { ok: true, from: event === "launched" ? "incubating" : "winding_down", to: event === "launched" ? "operating" : "commercially_closed" });
		if (event === "launched") assert.equal((await v.move({ entity: w.entity, business: biz, event: "thesis_falsified", by: roles.ceo!, request: await windDown(biz), at: ago(1) })).ok, true);
	}
	const t = (await s.admin.query("select event, decided_by, verified_by from venture_transition where business = $1 and event <> 'thesis_falsified' order by id", [biz])).rows;
	assert.deepEqual(t, ["launched", "commercially_closed"].map((event) => ({ event, decided_by: manager, verified_by: dir })));
});

// Night r3h-n2's deadlock (L65): the day 14 close held its venture's row `for update` and waited for the chain heads,
// while the runner's run start for that venture held the heads and waited on the row in its event's foreign-key check.
test("R3i: a venture's move and a run start that names the venture both commit, with no deadlock", async () => {
	const biz = await venture("incubating");
	const [dir, manager] = [await director(biz), await gm(biz)];
	await sale(await connector(biz, "revoked"), biz, ago(2));
	const task = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, (select id from task_type limit 1), $3, now() + interval '1 day')", [task, biz, manager]);
	const u = new URL(s.url);
	u.username = "office_runner";
	const runner = new pg.Pool({ connectionString: u.toString(), max: 2, options: "-c lock_timeout=10s" });
	const ledger = await dbLedger(runner, [{ id: "claude-r3i", tool: "claude-code", order: 9900, home: "/nonexistent" }]);
	const waiting = async (query: string) => (await s.admin.query("select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like $1", [query])).rowCount! > 0;
	const until = async (done: () => Promise<boolean>, what: string) => {
		for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await done()) return;
		assert.fail(`timed out waiting for ${what}`);
	};
	// The director's role row, locked here, stops the move after it locked its venture and before it appends its event.
	const gate = await s.admin.connect();
	try {
		await gate.query("begin");
		await gate.query("select from role where id = $1 for update", [dir]);
		const move = v.move({ entity: w.entity, business: biz, event: "launched", by: manager, verifiedBy: dir, at: ago(1) });
		await until(() => waiting("insert into venture_transition%"), "the move to wait on the director's row");
		let settled = false;
		const start = ledger.start({ run: newId("agent_run"), task, role: manager, entity: w.entity, business: biz, keySha256: "0".repeat(64), evaluationKey: "1".repeat(64), canaryRuns: null, sandbox: false, tools: ["report"], account: "claude-r3i" as never, priority: "P1", estimate_bps: 1, payload: {} }, Date.now(), () => true);
		start.then(() => (settled = true), () => (settled = true));
		await until(async () => settled || (await waiting("select append_event%")), "the run start to finish or wait");
		await gate.query("commit");
		const [moved, started] = await Promise.allSettled([move, start]);
		assert.deepEqual(moved.status === "fulfilled" ? moved.value : String(moved.reason), { ok: true, from: "incubating", to: "operating" });
		assert.equal(started.status === "fulfilled" ? started.value : String(started.reason), true);
	} finally {
		await gate.query("rollback").catch(() => {});
		gate.release();
		await runner.end();
	}
});

test("03: control inserts a business only in incubating, the lifecycle's first state, and only through the funded row", async () => {
	for (const later of ["operating", "watch", "turnaround", "winding_down", "commercially_closed", "financially_closed"]) {
		await assert.rejects(s.control.query("insert into business (id, entity, name, state) values ($1, $2, 'Late start', $3)", [newId("business"), w.entity, later]), { code: "23514" }, later);
	}
	// Migration 0041: a business control inserts commits only with its funded transition and the idea that moved into
	// Incubate naming it, which research's incubate writes through openVenture (packages/control/research/incubate.db.test.ts).
	await assert.rejects(s.control.query("insert into business (id, entity, name) values ($1, $2, 'Fresh start')", [newId("business"), w.entity]), { code: "23514" });
});

test("Recovery: a watch venture's director authorizes a dated experiment with a ceiling and exit thresholds, and it exits only when they are met", async () => {
	const biz = await venture("watch");
	const dir = await director(biz);
	const con = await connector(biz);
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "recovery_authorized", by: dir, at: ago(10) }), { ok: false, reason: "no_recovery" });
	const r = await v.authorizeRecovery({ entity: w.entity, business: biz, by: dir, hypothesis: "a clearer refund page halves refunds", deadline: ago(-20), spend_ceiling_cents: 20_000, exit_contribution_cents: 0, exit_refund_rate_bps: 500, at: ago(10) });
	assert.equal(r.ok, true);
	const experiment = (r as { experiment: string }).experiment;
	assert.equal(await state(biz), "turnaround");
	// G-41: its forecast is archived with it, and the pass rule is the exit thresholds.
	const forecasts = (await s.admin.query("select made_by, prediction from forecast where subject = $1 and kind = 'experiment'", [experiment])).rows;
	assert.deepEqual(forecasts, [
		{
			made_by: dir,
			prediction: { hypothesis: "a clearer refund page halves refunds", pass_rule: "contribution at least 0 cents and refund rate at most 500 bps from authorization to the deadline", deadline: ago(-20), spend_ceiling_cents: 20_000 },
		},
	]);
	const ceiling = (await s.admin.query("select kind, limit_cents from ceiling where experiment = $1", [experiment])).rows[0];
	assert.deepEqual([ceiling?.kind, Number(ceiling?.limit_cents)], ["experiment_loss", 20_000]);
	for (let i = 0; i < 10; i++) await sale(con, biz, ago(9 - i / 2), i < 2);
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "exit_met", by: dir, at: ago(0) }), { ok: false, reason: "exit_not_met" });
	for (let i = 0; i < 30; i++) await sale(con, biz, ago(4 - i / 10));
	// The thresholds now hold, but not after the deadline.
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "exit_met", by: dir, at: ago(-21) }), { ok: false, reason: "exit_not_met" });
	assert.deepEqual(await v.move({ entity: w.entity, business: biz, event: "exit_met", by: dir, at: ago(0) }), { ok: true, from: "turnaround", to: "operating" });
});

test("G-41: the database refuses a recovery experiment without its archived forecast", async () => {
	const biz = await venture("watch");
	const dir = await director(biz);
	const experiment = newId("experiment");
	const c = await s.control.connect();
	try {
		await c.query("begin");
		await c.query("insert into experiment (id, business, hypothesis) values ($1, $2, 'a forged recovery')", [experiment, biz]);
		await c.query(
			"insert into venture_recovery (experiment, business, authorized_by, authorized_at, deadline, spend_ceiling_cents, exit_contribution_cents, exit_refund_rate_bps) values ($1, $2, $3, now(), now() + interval '20 days', 20000, 0, 500)",
			[experiment, biz, dir],
		);
		await assert.rejects(c.query("commit"), { code: "23514", message: /no archived forecast \(G-41\)/ });
	} finally {
		await c.query("rollback").catch(() => {});
		c.release();
	}
	assert.equal((await s.admin.query("select from venture_recovery where experiment = $1", [experiment])).rowCount, 0);
});

test("G-18: a proposal at 59 days is refused, and at 60 days that condition holds", async () => {
	const biz = await venture("operating");
	const con = await connector(biz);
	for (let i = 0; i < 30; i++) await sale(con, biz, ago(59 - i));
	const use = { purpose: "a second acquisition channel", stop_condition: "stop at a $200 loss" };
	// The proposal is dated by control's clock: today, and a day later.
	const propose = (days: number, sources: Partial<VentureSources> = clean) =>
		ventures({ pool: s.control, policy, sources, ownerKey, now: () => ago(days) as Instant }).ownerCapital({ entity: w.entity, business: biz, by: roles.ceo as RoleId, use });
	const at59 = await propose(0);
	assert.equal(at59.ok, false);
	assert.ok((at59 as { reasons: string[] }).reasons.includes("too_soon"));
	const at60 = await propose(-1);
	assert.ok(!(at60 as { reasons: string[] }).reasons.includes("too_soon"));
	// The real source counts payers, and these sales name none, so it counts no paying customer and refuses.
	assert.ok(((await propose(-1, {})) as { reasons: string[] }).reasons.includes("too_few_customers"));
	// A compliance case not yet decided is an open issue, referred or not.
	const issue = async () => ((await propose(-1)) as { reasons: string[] }).reasons.includes("open_issue");
	assert.equal(await issue(), false);
	const kase = newId("compliance_case");
	await s.admin.query("insert into compliance_case (id, business, state) values ($1, $2, 'referred')", [kase, biz]);
	assert.equal(await issue(), true);
	await s.admin.query("update compliance_case set state = 'decided' where id = $1", [kase]);
	assert.equal(await issue(), false);
});

test("G-44: the data dictionary fills the metric table, and a snapshot stores each registered venture metric's reading", async () => {
	await v.syncRegistry();
	await v.syncRegistry();
	// The loop view's metrics are in the table too, for improvement items; a venture's snapshot reads the venture view.
	assert.deepEqual((await s.admin.query(`select name from metric order by name collate "C"`)).rows.map((r) => r.name), [
		"loop.adhoc_runs",
		"loop.l3_run_share_bps",
		"loop.rejected_results",
		"loop.task_type_incidents",
		"loop.watchdog_alerts",
		"venture.contribution", "venture.net_revenue", "venture.orders", "venture.refund_rate_bps", "venture.refunded_orders"]);
	const biz = await venture("operating");
	const con = await connector(biz);
	for (let i = 0; i < 4; i++) await sale(con, biz, ago(5 - i), i === 0);
	const readings = (await v.snapshot({ entity: w.entity, business: biz, at: ago(0) })) as { metric: string; value: number }[];
	assert.deepEqual(readings.map((r) => [r.metric, r.value]), [["venture.orders", 4], ["venture.refunded_orders", 1], ["venture.refund_rate_bps", 2500], ["venture.net_revenue", 0], ["venture.contribution", 0]]);
	assert.equal((await s.admin.query("select count(*)::int as n from metric_reading where business = $1", [biz])).rows[0].n, 5);
});
