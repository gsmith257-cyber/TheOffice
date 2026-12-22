// Build plan PR-12d's Unit items against Postgres: G-53's key-result rules, an objective nobody marks achieved by hand,
// SOD-11 and G-54 for tickets, and an S1 that opens a P0 task and holds checkout until its fix ships. Each rule is
// checked through control and again directly against the database as office_control, where migration 0025 refuses it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/delivery/delivery.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { newId } from "../../core/ids.ts";
import { METRICS, metricNamed } from "../../core/metrics/registry.ts";
import { after, before, test } from "../../db/db-test.ts";
import { loadTaskTypes, REPO } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { close, type Scratch, scratch } from "../treasury/fixture.ts";
import { type Delivery, delivery, P0_TASK_TYPE } from "./delivery.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
let s: Scratch;
let executor: pg.Pool;
let d: Delivery;
let tasks: ReturnType<typeof taskControl>;
const w = { entity: "", other: "", a: "", b: "", far: "", owner: "", ceo: "", director: "", gm: "", gmB: "", gmFar: "", qa: "", qa2: "", dev: "", con: "", conB: "" };

before(async () => {
	s = await scratch("delivery");
	const u = new URL(s.url);
	u.username = "office_executor";
	executor = new pg.Pool({ connectionString: u.toString(), max: 2 });
	for (const k of Object.keys(w) as (keyof typeof w)[]) w[k] = newId(k === "entity" || k === "other" ? "legal_entity" : ["a", "b", "far"].includes(k) ? "business" : k.startsWith("con") ? "connector" : "role");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC'), ($2, 'Other LLC')", [w.entity, w.other]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture'), ($4, $5, 1, $3, 'fixture')", [newId("policy_version"), w.entity, operating, newId("policy_version"), w.other]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Quiet Hours Audio', 'operating'), ($2, $3, 'Ledger Lane', 'operating'), ($4, $5, 'Far Away', 'operating')", [w.a, w.b, w.entity, w.far, w.other]);
	await s.admin.query(
		"insert into role values ($1, null, 'owner'), ($2, null, 'ceo'), ($3, $10, 'director'), ($4, $10, 'gm'), ($5, $11, 'gm'), ($6, $12, 'gm'), ($7, $10, 'qa'), ($8, $10, 'qa'), ($9, $10, 'worker')",
		[w.owner, w.ceo, w.director, w.gm, w.gmB, w.gmFar, w.qa, w.qa2, w.dev, w.a, w.b, w.far],
	);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live'), ($3, $4, 'stripe', 'live')", [w.con, w.a, w.conB, w.b]);
	// The director's staffing pool holds venture a, so the director supervises a's GM (C-1). Venture b is in no pool.
	const route = `pool-${w.director.slice(-10).toLowerCase()}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'codex', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, director, amount_bps, set_by, set_at) values ($1, $2, 'director', $3, 0, $4, now())", [w.entity, route, w.director, w.ceo]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 0, $5, now())", [w.entity, route, w.a, w.director, w.ceo]);
	tasks = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => ({ reviewer: w.qa, accepted: true, reason: null }),
		tz: "UTC",
		caps: { tasks_per_role_per_day: operating.loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: operating.loop.wip.open_tasks_per_role },
	});
	await tasks.sync();
	d = delivery({ pool: s.control, tasks, policy: operating });
});
after(async () => {
	await close(executor);
	await s.drop();
});

function ok<T>(r: T | { ok: false; reason: string; message: string }): T {
	if (r && typeof r === "object" && "ok" in r && r.ok === false) assert.fail(`refused: ${(r as { reason: string }).reason}: ${(r as { message: string }).message}`);
	return r as T;
}
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
// Paid orders the processor reported, a minute apart and ending before a time: the records a reading is computed from.
let charges = 0;
async function sales(business: string, connector: string, n: number, before: string): Promise<void> {
	for (let i = 1; i <= n; i++) {
		const id = ++charges;
		await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, 4900, $6)", [connector, `evt_d${id}`, w.entity, business, `ch_d${id}`, new Date(Date.parse(before) - i * 60_000).toISOString()]);
	}
}
// The SQLSTATE a statement fails with, or "ok".
async function sql(q: pg.Pool, text: string, values: unknown[] = []): Promise<string> {
	try {
		await q.query(text, values);
		return "ok";
	} catch (e) {
		return (e as { code: string }).code;
	}
}
const kr = (x: Record<string, unknown> = {}) => ({ metric: "venture.orders", baseline: 12, target: 40, deadline: "2026-02-01T00:00:00.000Z", ...x });
const venture = (x: Record<string, unknown> = {}) => ({
	entity: w.entity, by: w.gm, level: "venture" as const, department: null, business: w.a, parent: null, statement: "Reach 40 paying customers",
	deadline: "2026-02-01T00:00:00.000Z", key_results: [kr()], at: "2026-01-01T00:00:00.000Z", ...x,
});
// A checkout call's record, as the executor commits it before the call leaves (G-70).
// The row says it is a checkout with the flag the executor copies from the manifest, not with the operation's name.
const checkout = (business: string, connector: string, operation = "checkout", flagged = true) =>
	sql(executor, "select append_event($1, 'provider.called', $2, $3, (select id from policy_version where entity = $2), $4)", [newId("event"), w.entity, business, { connector, operation, request_sha256: "0".repeat(64), ...(flagged ? { checkout: true } : {}) }]);
// The same record written back by a restore under the write freeze, in a transaction rolled back afterwards.
async function restored(business: string, connector: string): Promise<string> {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("update write_freeze set frozen = true");
		await c.query(
			"insert into event (id, chain, seq, type, at, entity, business, actor, policy_version, payload, prev_hash, hash) values ($1, 'general', 1000000, 'provider.called', now(), $2, $3, 'office_executor', (select id from policy_version where entity = $2), $4, repeat('0', 64), repeat('f', 64))",
			[newId("event"), w.entity, business, { connector, operation: "checkout", request_sha256: "0".repeat(64), checkout: true }],
		);
		return "ok";
	} catch (e) {
		return (e as { code: string }).code;
	} finally {
		await c.query("rollback");
		c.release();
	}
}

test("G-44: only a metric of the registry is read, and a name the registry lacks is refused", async () => {
	// A row by a name the registry lacks takes no reading.
	await s.admin.query("insert into metric (name, description) values ('paying_customers', 'by name')");
	assert.equal(reason(await d.recordReading({ entity: w.entity, business: w.a, metric: "paying_customers", as_of: "2026-01-20T00:00:00.000Z" })), "unregistered_metric");
	assert.equal((await s.admin.query("select count(*)::int as n from metric_reading where metric = 'paying_customers'")).rows[0].n, 0);
	// Nor does a key result name it: propose takes the registry's names only, and writes the row of each it takes.
	assert.equal(reason(await d.propose(venture({ key_results: [kr({ metric: "paying_customers" })] }))), "unregistered_metric");
	assert.equal((await s.admin.query("select from metric where name = 'venture.net_revenue'")).rowCount, 0);
	ok(await d.propose(venture({ statement: "Earn $400", key_results: [kr({ metric: "venture.net_revenue", target: 400_00 })] })));
	assert.equal((await s.admin.query("select from metric where name = 'venture.net_revenue'")).rowCount, 1);
	// A reading writes its metric's row, with the registry's definition.
	for (const metric of ["venture.orders", "venture.refund_rate_bps"]) ok(await d.recordReading({ entity: w.entity, business: w.a, metric, as_of: "2025-11-01T00:00:00.000Z" }));
	assert.equal((await s.admin.query("select description from metric where name = 'venture.orders'")).rows[0].description, metricNamed("venture.orders")!.definition);
});

test("G-53: a key result without a registered metric, a numeric target or a deadline is refused", async () => {
	assert.equal(reason(await d.propose(venture({ key_results: [kr({ metric: "vibes" })] }))), "unregistered_metric");
	assert.equal(reason(await d.propose(venture({ key_results: [kr({ target: "40" })] }))), "no_numeric_target");
	assert.equal(reason(await d.propose(venture({ key_results: [kr({ target: null })] }))), "no_numeric_target");
	assert.equal(reason(await d.propose(venture({ key_results: [kr({ deadline: undefined })] }))), "no_deadline");
	assert.equal(reason(await d.propose(venture({ key_results: [kr(), kr(), kr(), kr()] }))), "key_results");
	assert.equal(reason(await d.propose(venture({ by: w.dev }))), "not_setter");
	assert.equal(reason(await d.propose(venture({ by: w.gmB }))), "not_setter");
	assert.equal(reason(await d.propose(venture({ entity: w.other }))), "entity_mismatch");
	const o = ok(await d.propose(venture()));
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'objective.transitioned' and payload ->> 'objective' = $1", [o.objective])).rows[0].n, 1);
	// The database refuses the same key results when a caller skips control.
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'vibes', 12, 40, '2026-02-01Z')", [newId("key_result"), o.objective]), "23503");
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.orders', 12, null, '2026-02-01Z')", [newId("key_result"), o.objective]), "23502");
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.orders', 12, 40, null)", [newId("key_result"), o.objective]), "23502");
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.orders', 12, 12, '2026-02-01Z')", [newId("key_result"), o.objective]), "23514");
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.orders', 12, 40, '2026-02-02Z')", [newId("key_result"), o.objective]), "23514");
	for (const _ of [1, 2]) assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.refund_rate_bps', 300, 100, '2026-02-01Z')", [newId("key_result"), o.objective]), "ok");
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.refund_rate_bps', 300, 100, '2026-02-01Z')", [newId("key_result"), o.objective]), "23514");
	// An objective's deadline is no later than its parent's, through control and in the database.
	const company = ok(await d.propose({ ...venture(), by: w.ceo, level: "company", business: null, deadline: "2026-01-20T00:00:00.000Z", key_results: [kr({ deadline: "2026-01-20T00:00:00.000Z" })] }));
	assert.equal(reason(await d.propose(venture({ parent: company.objective }))), "after_parent");
	assert.equal(
		await sql(s.control, "insert into objective (id, entity, business, level, parent, statement, owner_role, deadline) values ($1, $2, $3, 'venture', $4, 'x', $5, '2026-02-01Z')", [newId("objective"), w.entity, w.a, company.objective, w.gm]),
		"23514",
	);
	// rv1's R17: a parent of another entity is refused, through control and in the database, whatever its deadline.
	const foreign = newId("objective");
	await s.admin.query("insert into objective (id, entity, level, statement, owner_role, deadline) values ($1, $2, 'company', 'Other LLC grows', $3, '2027-01-01Z')", [foreign, w.other, w.ceo]);
	assert.equal(reason(await d.propose(venture({ parent: foreign }))), "unknown_parent");
	assert.equal(
		await sql(s.control, "insert into objective (id, entity, business, level, parent, statement, owner_role, deadline) values ($1, $2, $3, 'venture', $4, 'x', $5, '2026-02-01Z')", [newId("objective"), w.entity, w.a, foreign, w.gm]),
		"23514",
	);
});

test("C-1: a venture objective is approved by the director whose staffing pool holds the venture, and by the CEO for a venture in no pool", async () => {
	// A director role on venture b, as directors were named before C-1, supervises nothing: no pool holds b.
	const named = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'director')", [named, w.b]);
	const inPool = ok(await d.propose(venture({ statement: "Reach 50 paying customers" })));
	const noPool = ok(await d.propose(venture({ business: w.b, by: w.gmB, statement: "Reach 30 paying customers" })));
	const approve = (objective: string, by: string) => d.approve({ entity: w.entity, objective, by, at: "2026-01-02T00:00:00.000Z" });
	assert.deepEqual([reason(await approve(inPool.objective, w.ceo)), reason(await approve(inPool.objective, named))], ["not_approver", "not_approver"]);
	ok(await approve(inPool.objective, w.director));
	assert.deepEqual([reason(await approve(noPool.objective, named)), reason(await approve(noPool.objective, w.director))], ["not_approver", "not_approver"]);
	ok(await approve(noPool.objective, w.ceo));
});

test("G-53: an objective cannot be marked achieved by hand: control decides it from the metric at the deadline", async () => {
	const o = ok(await d.propose(venture()));
	assert.equal(reason(await d.approve({ entity: w.entity, objective: o.objective, by: w.dev, at: "2026-01-02T00:00:00.000Z" })), "not_approver");
	// The venture has a director, so the CEO does not approve its objectives.
	assert.equal(reason(await d.approve({ entity: w.entity, objective: o.objective, by: w.ceo, at: "2026-01-02T00:00:00.000Z" })), "not_approver");
	ok(await d.approve({ entity: w.entity, objective: o.objective, by: w.director, at: "2026-01-02T00:00:00.000Z" }));
	assert.equal(reason(await d.decide({ entity: w.entity, objective: o.objective, at: "2026-01-20T00:00:00.000Z" })), "before_deadline");
	assert.equal(reason(await d.decide({ entity: w.entity, objective: o.objective, at: "2026-02-02T00:00:00.000Z" })), "no_data");
	// A reading older than accountability.kr_data_max_age_days before the deadline decides nothing. Only control checks
	// the age: the database checks the verdict, not the data's age (16). control computes each reading from the
	// registry's records, here 30 paid orders before 15 January, and takes no value from its caller (G-44).
	await sales(w.a, w.con, 30, "2026-01-15T00:00:00.000Z");
	ok(await d.recordReading({ entity: w.entity, business: w.a, metric: "venture.orders", as_of: "2026-01-20T00:00:00.000Z" }));
	assert.equal(reason(await d.decide({ entity: w.entity, objective: o.objective, at: "2026-02-02T00:00:00.000Z" })), "no_data");
	assert.deepEqual(ok(await d.recordReading({ entity: w.entity, business: w.a, metric: "venture.orders", as_of: "2026-01-31T00:00:00.000Z" })), { ok: true, value: 30 });
	// A reading's business belongs to its entity, by direct SQL too (v1's probe F).
	assert.equal(await sql(s.control, "insert into metric_reading (metric, entity, business, value, as_of) values ('venture.orders', $1, $2, 1, now())", [w.other, w.a]), "23503");
	// The metric misses the target, so neither control's role nor anyone else's update makes it achieved.
	assert.equal(await sql(s.control, "update objective set state = 'achieved', decided_at = now() where id = $1", [o.objective]), "23514");
	assert.equal(await sql(s.control, "update objective set state = 'dropped', decided_at = now() where id = $1", [o.objective]), "23514");
	assert.deepEqual(ok(await d.decide({ entity: w.entity, objective: o.objective, at: "2026-02-02T00:00:00.000Z" })), { ok: true, state: "missed" });
	assert.equal(await sql(s.control, "update objective set state = 'achieved' where id = $1", [o.objective]), "23514");
	const ev = (await s.admin.query("select payload from event where type = 'objective.transitioned' and payload ->> 'objective' = $1 and payload ->> 'to' = 'missed'", [o.objective])).rows[0].payload;
	assert.deepEqual(ev.key_results.map((k: { reading: unknown }) => k.reading), [{ value: 30, as_of: "2026-01-31T00:00:00.000Z" }]);

	// A business whose reading meets the target, and one whose deadline has not come: only control's verdict at the
	// deadline moves either, and a draft cannot be created achieved.
	const b = ok(await d.propose(venture({ by: w.gmB, business: w.b })));
	ok(await d.approve({ entity: w.entity, objective: b.objective, by: w.ceo, at: "2026-01-02T00:00:00.000Z" }));
	// Key results are set while the objective is a draft: an active one takes no more, by direct SQL either.
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.refund_rate_bps', 300, 100, '2026-02-01Z')", [newId("key_result"), b.objective]), "23514");
	await sales(w.b, w.conB, 41, "2026-01-25T00:00:00.000Z");
	ok(await d.recordReading({ entity: w.entity, business: w.b, metric: "venture.orders", as_of: "2026-01-30T00:00:00.000Z" }));
	assert.equal(await sql(s.control, "update objective set state = 'missed', decided_at = now() where id = $1", [b.objective]), "23514");
	assert.deepEqual(ok(await d.decide({ entity: w.entity, objective: b.objective, at: "2026-02-01T00:00:00.000Z" })), { ok: true, state: "achieved" });
	// A falling target is met at or below it: refunds from 300 bps to 100 are achieved at 0, with none of its 41 orders refunded.
	const fall = ok(await d.propose(venture({ by: w.gmB, business: w.b, statement: "Cut refunds to 1%", key_results: [kr({ metric: "venture.refund_rate_bps", baseline: 300, target: 100 })] })));
	ok(await d.approve({ entity: w.entity, objective: fall.objective, by: w.ceo, at: "2026-01-02T00:00:00.000Z" }));
	assert.deepEqual(ok(await d.recordReading({ entity: w.entity, business: w.b, metric: "venture.refund_rate_bps", as_of: "2026-01-30T00:00:00.000Z" })), { ok: true, value: 0 });
	assert.deepEqual(ok(await d.decide({ entity: w.entity, objective: fall.objective, at: "2026-02-01T00:00:00.000Z" })), { ok: true, state: "achieved" });
	// Its reading already meets the target, so only the deadline refuses a decision, through control and in the database.
	const future = ok(await d.propose(venture({ deadline: "2099-01-01T00:00:00.000Z", key_results: [kr({ deadline: "2099-01-01T00:00:00.000Z" })] })));
	ok(await d.approve({ entity: w.entity, objective: future.objective, by: w.director, at: "2026-01-02T00:00:00.000Z" }));
	await sales(w.a, w.con, 10, "2026-02-10T00:00:00.000Z");
	assert.deepEqual(ok(await d.recordReading({ entity: w.entity, business: w.a, metric: "venture.orders", as_of: "2026-02-15T00:00:00.000Z" })), { ok: true, value: 40 });
	assert.equal((await s.admin.query("select objective_verdict($1) as v", [future.objective])).rows[0].v, "achieved");
	assert.equal(reason(await d.decide({ entity: w.entity, objective: future.objective, at: "2026-02-16T00:00:00.000Z" })), "before_deadline");
	assert.equal(await sql(s.control, "update objective set state = 'achieved', decided_at = now() where id = $1", [future.objective]), "23514");
	assert.equal(await sql(s.control, "insert into objective (id, entity, business, level, statement, owner_role, deadline, state, approved_by, started_at, decided_at) values ($1, $2, $3, 'venture', 'x', $4, '2026-02-01Z', 'achieved', $5, now(), now())", [newId("objective"), w.entity, w.a, w.gm, w.director]), "23514");
	// An objective is approved with one to three key results, by direct SQL too.
	const bare = newId("objective");
	assert.equal(await sql(s.control, "insert into objective (id, entity, business, level, statement, owner_role, deadline) values ($1, $2, $3, 'venture', 'x', $4, '2026-03-01Z')", [bare, w.entity, w.a, w.gm]), "ok");
	const activate = () => sql(s.control, "update objective set state = 'active', approved_by = $2, started_at = now() where id = $1", [bare, w.director]);
	assert.equal(await activate(), "23514");
	assert.equal(await sql(s.control, "insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'venture.orders', 12, 40, '2026-03-01Z')", [newId("key_result"), bare]), "ok");
	assert.equal(await activate(), "ok");
	assert.equal(reason(await d.drop({ entity: w.entity, objective: future.objective, by: w.director, reason: "", at: "2026-01-03T00:00:00.000Z" })), "no_reason");
	ok(await d.drop({ entity: w.entity, objective: future.objective, by: w.director, reason: "The venture moved to a subscription model", at: "2026-01-03T00:00:00.000Z" }));
	assert.equal(await sql(s.control, "update objective set approved_by = null where id = $1", [b.objective]), "23514");
	// L131: the level above turns a draft down, with a reason, and no role below it does.
	const draft = ok(await d.propose(venture()));
	const down = (by: string) => d.drop({ entity: w.entity, objective: draft.objective, by, reason: "No metric shows it", at: "2026-01-03T00:00:00.000Z" });
	assert.equal(reason(await down(w.gm)), "not_approver");
	ok(await down(w.director));
	const [end] = (await s.admin.query("select state, reason, approved_by, started_at from objective where id = $1", [draft.objective])).rows;
	assert.deepEqual(end, { state: "dropped", reason: "No metric shows it", approved_by: null, started_at: null });
	const [e] = (await s.admin.query("select payload from event where type = 'objective.transitioned' and payload ->> 'objective' = $1 order by seq desc limit 1", [draft.objective])).rows;
	assert.deepEqual([e.payload.from, e.payload.to], ["draft", "dropped"]);
	assert.equal(reason(await d.approve({ entity: w.entity, objective: draft.objective, by: w.director, at: "2026-01-04T00:00:00.000Z" })), "wrong_state");
});

// A bug through to verifying: filed by QA, triaged to `owner`, claimed and fixed by it, and released in `release`.
async function shipped(owner: string, release: string, at = "2026-12-07T10:00:00.000Z") {
	const t = ok(await d.file({ entity: w.entity, business: w.a, by: w.qa, kind: "bug", severity: "S2", breaks: [], summary: "Download link 404s", source: "release_check", found_by: "release check: downloads", evidence: { url: "/downloads/1" }, key_result: null, at }));
	ok(await d.triage({ entity: w.entity, ticket: t.ticket, by: w.qa, severity: "S2", breaks: [], owner, at }));
	ok(await d.claim({ entity: w.entity, ticket: t.ticket, by: owner, at }));
	ok(await d.openReview({ entity: w.entity, ticket: t.ticket, by: owner, pull_request: "PR 41", at }));
	ok(await d.ship({ entity: w.entity, ticket: t.ticket, release, at }));
	return t.ticket;
}

test("L129: control's daily pass reads every registered metric for the company and each open venture, and decides each objective past its deadline from readings as of its key results' deadlines", async () => {
	const e = { entity: newId("legal_entity"), a: newId("business"), b: newId("business"), shut: newId("business"), con: newId("connector"), conB: newId("connector"), gm: newId("role") };
	await s.admin.query("insert into entity values ($1, 'Daily LLC')", [e.entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), e.entity, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $4, 'A', 'operating'), ($2, $4, 'B', 'watch'), ($3, $4, 'Shut', 'financially_closed')", [e.a, e.b, e.shut, e.entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [e.gm, e.a]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live'), ($3, $4, 'stripe', 'live')", [e.con, e.a, e.conB, e.b]);
	const sold = async (business: string, con: string, n: number, on: string) => {
		for (let i = 0; i < n; i++) await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, 4900, $6)", [con, `evt_l${++charges}`, e.entity, business, `ch_l${charges}`, on]);
	};
	const objective = async (x: Record<string, unknown>, metric: string, target: number, deadline: string) => {
		const o = ok(await d.propose({ entity: e.entity, department: null, parent: null, statement: `Reach ${target}`, deadline, key_results: [{ metric, baseline: 0, target, deadline }], at: "2026-03-01T00:00:00.000Z", ...x } as never));
		await s.admin.query("update objective set state = 'active', approved_by = $2, started_at = '2026-03-01Z' where id = $1", [o.objective, w.ceo]);
		return o.objective;
	};
	// Three orders at A and four at B by 10 March, and five more at A after the deadline, which no verdict may count.
	await sold(e.a, e.con, 3, "2026-03-05T00:00:00.000Z");
	await sold(e.b, e.conB, 4, "2026-03-06T00:00:00.000Z");
	await sold(e.a, e.con, 5, "2026-03-12T00:00:00.000Z");
	const DUE = "2026-03-10T00:00:00.000Z";
	const company = await objective({ by: w.ceo, level: "company", business: null }, "venture.orders", 7, DUE);
	const missed = await objective({ by: e.gm, level: "venture", business: e.a }, "venture.orders", 8, DUE);
	const later = await objective({ by: e.gm, level: "venture", business: e.a }, "venture.orders", 8, "2026-04-10T00:00:00.000Z");
	const at = "2026-03-13T07:00:00.000Z";
	const r = await d.review({ entity: e.entity, at });
	assert.deepEqual(r, { read: 3, decided: [{ objective: company, state: "achieved" }, { objective: missed, state: "missed" }].sort((x, y) => (x.objective < y.objective ? -1 : 1)), refused: [] });
	assert.equal((await s.admin.query("select state from objective where id = $1", [later])).rows[0].state, "active");
	// The company's own reading sums its ventures, and a closed one gets none of its own.
	const orders = (await s.admin.query("select business, value::int as value from metric_reading where entity = $1 and metric = 'venture.orders' and as_of = $2", [e.entity, at])).rows;
	assert.deepEqual(new Map(orders.map((o) => [o.business, o.value])), new Map([[null, 12], [e.a, 8], [e.b, 4]]));
	const names = (await s.admin.query('select array_agg(distinct metric collate "C" order by metric collate "C") as m from metric_reading where entity = $1', [e.entity])).rows[0].m;
	assert.deepEqual(names, METRICS.map((m) => m.name).sort());
	// The next pass finds nothing left to decide.
	assert.deepEqual((await d.review({ entity: e.entity, at: "2026-03-14T07:00:00.000Z" })).decided, []);
});

test("SOD-11: a developer's verification of its own fix is refused, by control and by the database", async () => {
	const t = await shipped(w.dev, "rel_1");
	const passed = { passed: true, on: "rel_1" };
	assert.equal(reason(await d.verify({ entity: w.entity, ticket: t, by: w.dev, check: passed, at: "2026-12-07T12:00:00.000Z" })), "self_verification");
	// A QA role that claimed a ticket wrote its fix, so another QA role verifies it.
	const q = await shipped(w.qa2, "rel_2");
	assert.equal(reason(await d.verify({ entity: w.entity, ticket: q, by: w.qa2, check: { passed: true, on: "rel_2" }, at: "2026-12-07T12:00:00.000Z" })), "self_verification");
	assert.equal(await sql(s.control, "update ticket set state = 'closed', verified_by = $2, verified_on = 'rel_2' where id = $1", [q, w.qa2]), "23514");
	// Nobody but the trigger writes the fixers, so a fixer cannot be taken off the list.
	assert.equal(await sql(s.control, "update ticket set fixers = '{}' where id = $1", [q]), "42501");
	assert.equal(await sql(s.control, "update ticket set state = 'closed', verified_by = $2, verified_on = 'rel_1' where id = $1", [t, w.dev]), "23514");
	assert.deepEqual(ok(await d.verify({ entity: w.entity, ticket: q, by: w.qa, check: { passed: true, on: "rel_2" }, at: "2026-12-07T12:00:00.000Z" })), { ok: true, state: "closed", checkout_held: false });
	assert.deepEqual((await s.admin.query("select fixers, verified_by from ticket where id = $1", [q])).rows[0], { fixers: [w.qa2], verified_by: w.qa });
	// A claim handed to QA after in_progress, by direct SQL, still makes QA a fixer, so QA cannot verify it (v1's probe A).
	const at = "2026-12-07T10:00:00.000Z";
	const swap = ok(await d.file({ entity: w.entity, business: w.a, by: w.qa, kind: "bug", severity: "S3", breaks: [], summary: "Search box clears itself", source: "release_check", found_by: "release check: search", evidence: { url: "/search" }, key_result: null, at }));
	ok(await d.triage({ entity: w.entity, ticket: swap.ticket, by: w.qa, severity: "S3", breaks: [], owner: w.dev, at }));
	ok(await d.claim({ entity: w.entity, ticket: swap.ticket, by: w.dev, at }));
	assert.equal(await sql(s.control, "update ticket set state = 'in_review', pull_request = 'PR 43', claimed_by = $2 where id = $1", [swap.ticket, w.qa]), "ok");
	ok(await d.ship({ entity: w.entity, ticket: swap.ticket, release: "rel_s", at }));
	assert.deepEqual((await s.admin.query("select fixers from ticket where id = $1", [swap.ticket])).rows[0].fixers, [w.dev, w.qa]);
	assert.equal(reason(await d.verify({ entity: w.entity, ticket: swap.ticket, by: w.qa, check: { passed: true, on: "rel_s" }, at })), "self_verification");
	assert.equal(await sql(s.control, "update ticket set state = 'closed', verified_by = $2, verified_on = 'rel_s' where id = $1", [swap.ticket, w.qa]), "23514");
});

test("G-54: a ticket closes only when the check that found it passes on the released code, and moves only along its lifecycle", async () => {
	const t = await shipped(w.dev, "rel_3");
	const at = "2026-12-07T12:00:00.000Z";
	assert.equal(reason(await d.verify({ entity: w.entity, ticket: t, by: w.qa, check: { passed: false, on: "rel_3" }, at })), "check_not_passed");
	assert.equal(reason(await d.verify({ entity: w.entity, ticket: t, by: w.qa, check: { passed: true, on: "rel_2" }, at })), "check_not_passed");
	assert.equal(reason(await d.verify({ entity: w.entity, ticket: t, by: w.gm, check: { passed: true, on: "rel_3" }, at })), "not_qa");
	assert.equal(await sql(s.control, "update ticket set state = 'closed', verified_by = $2, verified_on = 'rel_2' where id = $1", [t, w.qa]), "23514");
	assert.equal(await sql(s.control, "update ticket set state = 'closed', verified_by = $2, verified_on = 'rel_3' where id = $1", [t, w.gm]), "23514");
	ok(await d.verify({ entity: w.entity, ticket: t, by: w.qa, check: { passed: true, on: "rel_3" }, at }));
	// The check fails again: reopened, the claim and the fix cleared, and the developer who fixed it stays a fixer.
	assert.deepEqual(ok(await d.reopen({ entity: w.entity, ticket: t, by: null, evidence: { failing: "downloads" }, at })), { ok: true, state: "triaged", checkout_held: false });
	assert.deepEqual((await s.admin.query("select claimed_by, verified_by, released_in, fixers from ticket where id = $1", [t])).rows[0], { claimed_by: null, verified_by: null, released_in: null, fixers: [w.dev] });
	// No skipping, no other venture's or entity's tickets, and the GM alone declines a ticket, with a reason.
	assert.equal(await sql(s.control, "update ticket set state = 'verifying', released_in = 'x', pull_request = 'y', claimed_by = $2 where id = $1", [t, w.dev]), "23514");
	assert.equal(reason(await d.claim({ entity: w.other, ticket: t, by: w.dev, at })), "unknown_ticket");
	assert.equal(reason(await d.claim({ entity: w.entity, ticket: t, by: w.qa, at })), "not_owner");
	const other = ok(await d.file({ entity: w.entity, business: w.b, by: w.gmB, kind: "chore", severity: "S4", breaks: [], summary: "Rename a label", source: "support_case", found_by: "support case 7", evidence: { case: 7 }, key_result: null, at }));
	assert.equal(await sql(s.control, "update ticket set state = 'duplicate', duplicate_of = $2 where id = $1", [t, other.ticket]), "23514");
	assert.equal(reason(await d.wontFix({ entity: w.entity, ticket: t, by: w.qa, reason: "cosmetic", at })), "not_gm");
	assert.equal(reason(await d.wontFix({ entity: w.entity, ticket: t, by: w.gm, reason: " ", at })), "no_reason");
	ok(await d.wontFix({ entity: w.entity, ticket: t, by: w.gm, reason: "The download page is being retired", at }));
	assert.equal(reason(await d.file({ entity: w.entity, business: w.a, by: w.dev, kind: "bug", severity: "S3", breaks: [], summary: "x", source: "release_check", found_by: "x", evidence: { x: 1 }, key_result: null, at })), "not_qa_or_gm");
	assert.equal(reason(await d.file({ entity: w.entity, business: w.b, by: w.qa, kind: "bug", severity: "S3", breaks: [], summary: "x", source: "release_check", found_by: "x", evidence: { x: 1 }, key_result: null, at })), "not_qa_or_gm");
	assert.equal(reason(await d.file({ entity: w.entity, business: w.a, by: w.dev, kind: "bug", severity: "S3", breaks: [], summary: "Refund page shows the old price", source: "support_case", found_by: "support case 9", evidence: { case: 9 }, key_result: null, at })), "ok");
	assert.equal(reason(await d.file({ entity: w.entity, business: w.a, by: w.qa, kind: "feature", severity: "S3", breaks: [], summary: "x", source: "release_check", found_by: "x", evidence: { x: 1 }, key_result: null, at })), "bad_kind");
	// Due times: an S2 two days from filing, or from reopening once reopened, and an S4 at the next planned release.
	assert.equal((await s.admin.query("select due_at from ticket where id = $1", [other.ticket])).rows[0].due_at, null);
	const filed = (await s.admin.query("select payload ->> 'due_at' as due from event where type = 'ticket.transitioned' and payload ->> 'ticket' = $1 and payload ->> 'from' = 'none'", [t])).rows[0].due;
	assert.deepEqual([filed, ((await s.admin.query("select due_at from ticket where id = $1", [t])).rows[0].due_at as Date).toISOString()], ["2026-12-09T10:00:00.000Z", "2026-12-09T12:00:00.000Z"]);
	// Triage a day after filing still counts the due time from filing.
	const late = ok(await d.file({ entity: w.entity, business: w.a, by: w.qa, kind: "bug", severity: "S3", breaks: [], summary: "Invoice PDF is blank", source: "release_check", found_by: "release check: invoices", evidence: { x: 1 }, key_result: null, at: "2026-12-07T10:00:00.000Z" }));
	ok(await d.triage({ entity: w.entity, ticket: late.ticket, by: w.qa, severity: "S2", breaks: [], owner: w.dev, at: "2026-12-08T09:00:00.000Z" }));
	assert.equal(((await s.admin.query("select due_at from ticket where id = $1", [late.ticket])).rows[0].due_at as Date).toISOString(), "2026-12-09T10:00:00.000Z");
});

test("G-54: by direct SQL, each move changes only its own columns, an owner is a role of the ticket's venture, and an S1 is filed with its P0 task", async () => {
	const at = "2026-12-07T10:00:00.000Z";
	const s1 = ok(await d.file({ entity: w.entity, business: w.b, by: null, kind: "bug", severity: "S1", breaks: ["checkout"], summary: "Card form never loads", source: "synthetic_check", found_by: "synthetic check: card form", evidence: { status: 0 }, key_result: null, at }));
	ok(await d.triage({ entity: w.entity, ticket: s1.ticket, by: w.gmB, severity: "S1", breaks: ["checkout"], owner: w.gmB, at }));
	ok(await d.claim({ entity: w.entity, ticket: s1.ticket, by: w.gmB, at }));
	// v1's probe B: lowering the severity on the way to review would release checkout with no fix shipped.
	const review = (set: string, values: unknown[] = []) => sql(s.control, `update ticket set state = 'in_review', pull_request = 'PR 50', ${set} where id = $1`, [s1.ticket, ...values]);
	assert.equal(await review("severity = 'S3', breaks = '{}'"), "23514");
	assert.equal(await review("due_at = now() + interval '1 year'"), "23514");
	assert.equal(await review("owner_role = $2", [w.gm]), "23514");
	assert.equal(await review("p0_task = null"), "23514");
	assert.equal(await d.checkoutHeld(w.b), true);
	ok(await d.openReview({ entity: w.entity, ticket: s1.ticket, by: w.gmB, pull_request: "PR 50", at }));
	// The released code is the one recorded when the fix shipped: closing cannot rewrite it to match the check.
	ok(await d.ship({ entity: w.entity, ticket: s1.ticket, release: "rel_b", at }));
	assert.equal(await sql(s.control, "update ticket set state = 'closed', released_in = 'rel_x', verified_by = $2, verified_on = 'rel_x' where id = $1", [s1.ticket, w.qa]), "23514");
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', severity = 'S2', breaks = '{}' where id = $1", [s1.ticket]), "23514");
	// v1's probe C: triage to an owner of another venture, and an S1 filed with no P0 task or owned outside its venture.
	const t = ok(await d.file({ entity: w.entity, business: w.a, by: w.qa, kind: "bug", severity: "S3", breaks: [], summary: "Tooltip covers the button", source: "release_check", found_by: "release check: tooltip", evidence: { x: 1 }, key_result: null, at }));
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', owner_role = $2, due_at = now() where id = $1", [t.ticket, w.gmB]), "23514");
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', owner_role = $2, due_at = now() where id = $1", [t.ticket, w.ceo]), "23514");
	assert.equal(await sql(s.control, "insert into ticket (id, business, owner_role, severity, breaks, summary) values ($1, $2, $3, 'S1', '{checkout}', 'x')", [newId("ticket"), w.b, w.gmB]), "23514");
	assert.equal(await sql(s.control, "insert into ticket (id, business, owner_role, severity, summary) values ($1, $2, $3, 'S3', 'x')", [newId("ticket"), w.b, w.gm]), "23514");
	assert.equal(await sql(s.control, "insert into ticket (id, business, owner_role, severity, summary, state, due_at) values ($1, $2, $3, 'S3', 'x', 'triaged', now())", [newId("ticket"), w.b, w.gmB]), "23514");
	assert.equal(await sql(s.control, "insert into ticket (id, business, owner_role, severity, summary) values ($1, $2, $3, 'S3', 'x')", [newId("ticket"), w.b, w.gmB]), "ok");
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', owner_role = $2, due_at = now() where id = $1", [t.ticket, w.dev]), "ok");
	// A claimant is a role of the ticket's venture or an entity-wide role, whichever move names it: not another venture's.
	const claim = (set: string, role: string) => sql(s.control, `update ticket set ${set}, claimed_by = $2 where id = $1`, [t.ticket, role]);
	assert.equal(await claim("state = 'in_progress'", w.gmB), "23514");
	assert.equal(await claim("state = 'in_progress'", w.gmFar), "23514");
	assert.equal(await claim("state = 'in_progress'", w.dev), "ok");
	assert.equal(await claim("state = 'in_review', pull_request = 'PR 51'", w.gmFar), "23514");
	assert.equal(await claim("state = 'in_review', pull_request = 'PR 51'", w.ceo), "ok");
});

test("G-54: an S1 opens a P0 task and alerts the GM, and one that breaks checkout holds checkout until its fix ships", async () => {
	const at = "2026-12-07T10:00:00.000Z";
	assert.equal(await checkout(w.a, w.con), "ok");
	const t = ok(await d.file({ entity: w.entity, business: w.a, by: null, kind: "bug", severity: "S1", breaks: ["checkout"], summary: "Checkout returns a 500", source: "synthetic_check", found_by: "synthetic check: checkout", evidence: { status: 500 }, key_result: null, at }));
	assert.ok(t.p0_task);
	assert.equal(t.checkout_held, true);
	// The P0 task is a developer.fix_s1_ticket task for the ticket, held by the GM until triage and due when the ticket is.
	const p0 = async (id: string) => (await s.admin.query("select tt.name, t.owner_role, t.deadline, t.state, t.input from task t join task_type tt on tt.id = t.task_type where t.id = $1", [id])).rows[0];
	const task = await p0(t.p0_task!);
	assert.deepEqual([task.name, task.owner_role, task.deadline.toISOString(), task.state, task.input], ["developer.fix_s1_ticket", w.gm, "2026-12-07T14:00:00.000Z", "open", { ticket: t.ticket, business: w.a }]);
	// A registered type, so the runner builds its run from the type's own files and evaluation (G-36), as the developer.
	// The type declares P0 (PR-12b's type classes), so the scheduler runs it as P0 work, once triage named its developer.
	const p0Run = () => tasks.request(t.p0_task!, { entity: w.entity, policy: "S1" });
	assert.equal(((await p0Run()) as { reason?: string }).reason, "not_due", "no run starts on an untriaged S1's fix");
	const filed = (await s.admin.query("select payload from event where type = 'ticket.transitioned' and payload ->> 'ticket' = $1", [t.ticket])).rows[0].payload;
	assert.deepEqual([filed.alert, filed.p0_task, filed.checkout_held], [{ gm: w.gm }, t.p0_task, true]);
	// Held: the checkout call's record is refused, so the executor sends nothing. Other ventures and other calls go on.
	assert.equal(await d.checkoutHeld(w.a), true);
	assert.equal(await checkout(w.a, w.con), "23514");
	// SF6: the hold reads the row's flag, not the operation's name: any flagged operation is held, and an unflagged
	// one is not, whatever it is called.
	assert.equal(await checkout(w.a, w.con, "open_session"), "23514");
	assert.equal(await checkout(w.a, w.con, "checkout", false), "ok");
	assert.equal(await checkout(w.a, w.con, "retrieve_session", false), "ok");
	assert.equal(await checkout(w.b, w.conB), "ok");
	// A restore under the write freeze replays history, so the hold lets the checkout record it brings back through.
	assert.equal(await restored(w.a, w.con), "ok");
	ok(await d.triage({ entity: w.entity, ticket: t.ticket, by: w.qa, severity: "S1", breaks: ["checkout"], owner: w.dev, at }));
	assert.equal((await s.admin.query("select p0_task from ticket where id = $1", [t.ticket])).rows[0].p0_task, t.p0_task);
	// Triage hands the P0 task to the ticket's new owner.
	assert.equal((await p0(t.p0_task!)).owner_role, w.dev);
	const run = await p0Run();
	assert.ok(!("ok" in run));
	assert.deepEqual([run.task_type, run.skill, run.identity, run.sandbox, run.role, run.priority], ["developer.fix_s1_ticket", "developer", "worker", true, w.dev, "P0"]);
	ok(await d.claim({ entity: w.entity, ticket: t.ticket, by: w.dev, at }));
	ok(await d.openReview({ entity: w.entity, ticket: t.ticket, by: w.dev, pull_request: "PR 42", at }));
	assert.equal(await checkout(w.a, w.con), "23514");
	// The fix ships: checkout is released.
	assert.deepEqual(ok(await d.ship({ entity: w.entity, ticket: t.ticket, release: "rel_9", at })), { ok: true, state: "verifying", checkout_held: false });
	assert.equal(await checkout(w.a, w.con), "ok");
	// The check fails again after the P0 task ended: checkout is held again, and a new P0 task opens.
	await s.admin.query("update task set state = 'cancelled' where id = $1", [t.p0_task]);
	// rv2's N1: by direct SQL, the reopened S1 cannot keep naming its ended task.
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', due_at = now() where id = $1", [t.ticket]), "23514");
	ok(await d.reopen({ entity: w.entity, ticket: t.ticket, by: null, evidence: { status: 500 }, at: "2026-12-07T16:00:00.000Z" }));
	assert.equal(await checkout(w.a, w.con), "23514");
	const again = (await s.admin.query("select p0_task, due_at from ticket where id = $1", [t.ticket])).rows[0];
	assert.notEqual(again.p0_task, t.p0_task);
	assert.equal(again.due_at.toISOString(), "2026-12-07T20:00:00.000Z");
	// An S1 past filing has a P0 task in the database too, and a security S1 does not hold checkout.
	const bare = newId("ticket");
	await s.admin.query("insert into ticket (id, business, owner_role, severity, breaks) values ($1, $2, $3, 'S1', '{security}')", [bare, w.b, w.gmB]);
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', due_at = now() where id = $1", [bare]), "23514");
	assert.equal(await d.checkoutHeld(w.b), false);
	// An S1 that breaks customer data holds checkout too.
	ok(await d.file({ entity: w.entity, business: w.b, by: null, kind: "bug", severity: "S1", breaks: ["customer_data"], summary: "Order export shows other customers' emails", source: "synthetic_check", found_by: "synthetic check: export", evidence: { leak: true }, key_result: null, at }));
	assert.equal(await d.checkoutHeld(w.b), true);
	assert.equal(await checkout(w.b, w.conB), "23514");
	assert.equal(reason(await d.file({ entity: w.entity, business: w.a, by: w.qa, kind: "bug", severity: "S1", breaks: [], summary: "x", source: "release_check", found_by: "x", evidence: { x: 1 }, key_result: null, at })), "bad_breaks");
});

// A task row written straight into the table, as a fixture of a task the ticket must not name.
async function taskRow(business: string, type: string, input: unknown, owner: string, state = "open"): Promise<string> {
	const id = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, input, state) select $1, $2, id, $4, now() + interval '1 day', $5, $6 from task_type where name = $3", [id, business, type, owner, input, state]);
	return id;
}
const ownerOf = async (task: string) => (await s.admin.query("select owner_role from task where id = $1", [task])).rows[0].owner_role as string;
// The tasks a ticket of venture a must not name as its P0 task, each wrong in one way: another venture's fix for it,
// another entity's task (`far`), a fix for another ticket, a task of another type for it, its own fix once ended, and
// a fix whose input pads its id with spaces.
const wrongFor = async (ticket: string, far: string) => [
	await taskRow(w.b, P0_TASK_TYPE, { ticket, business: w.b }, w.gmB),
	far,
	await taskRow(w.a, P0_TASK_TYPE, { ticket: newId("ticket"), business: w.a }, w.gm),
	await taskRow(w.a, "gm.daily_review", { ticket, business: w.a }, w.gm),
	await taskRow(w.a, P0_TASK_TYPE, { ticket, business: w.a }, w.gm, "cancelled"),
	await taskRow(w.a, P0_TASK_TYPE, { ticket: ` ${ticket} `, business: w.a }, w.gm),
];

test("G-54: a ticket's P0 task is its own live developer.fix_s1_ticket task, and only that task follows the owner triage names (rv1's P7 and P7b)", async () => {
	const at = "2026-12-07T10:00:00.000Z";
	const t = ok(await d.file({ entity: w.entity, business: w.a, by: null, kind: "bug", severity: "S1", breaks: ["checkout"], summary: "Card is charged twice", source: "synthetic_check", found_by: "synthetic check: charge", evidence: { charges: 2 }, key_result: null, at }));
	// rv1's P7, by direct SQL as office_control: triage names none of the wrong tasks, and none changes hands.
	const far = await taskRow(w.far, "gm.daily_review", {}, w.gmFar);
	const wrong = await wrongFor(t.ticket, far);
	const owners = await Promise.all(wrong.map(ownerOf));
	for (const x of wrong) assert.equal(await sql(s.control, "update ticket set state = 'triaged', owner_role = $2, due_at = now(), p0_task = $3 where id = $1", [t.ticket, w.dev, x]), "23514", x);
	assert.deepEqual(await Promise.all(wrong.map(ownerOf)), owners);
	// rv2's SF-A: nor is an S1 filed by direct SQL naming one, from control or from the superuser. Its own live fix is taken.
	const fresh = newId("ticket");
	const filing = (q: pg.Pool, task: string) => sql(q, "insert into ticket (id, business, owner_role, severity, breaks, p0_task) values ($1, $2, $3, 'S1', '{security}', $4)", [fresh, w.a, w.gm, task]);
	const wrongFresh = await wrongFor(fresh, far);
	for (const x of wrongFresh) assert.equal(await filing(s.control, x), "23514", x);
	assert.equal(await filing(s.admin, wrongFresh[0]!), "23514");
	assert.equal(await filing(s.control, await taskRow(w.a, P0_TASK_TYPE, { ticket: fresh, business: w.a }, w.gm)), "ok");
	// Its own live P0 task follows the owner triage names. The ticket's event records the hand-off: no task event does.
	ok(await d.triage({ entity: w.entity, ticket: t.ticket, by: w.qa, severity: "S1", breaks: ["checkout"], owner: w.dev, at }));
	assert.equal(await ownerOf(t.p0_task!), w.dev);
	const triaged = (await s.admin.query("select payload from event where type = 'ticket.transitioned' and payload ->> 'ticket' = $1 and payload ->> 'to' = 'triaged'", [t.ticket])).rows[0].payload;
	assert.deepEqual([triaged.owner_role, triaged.p0_task], [w.dev, t.p0_task]);
	assert.deepEqual((await s.admin.query("select type from event where correlation = $1 order by seq", [t.p0_task])).rows.map((r) => r.type), ["task.created"]);
	// rv1's P7b: a reopening that names the owner unchanged moves no task, neither another entity's nor its own.
	ok(await d.claim({ entity: w.entity, ticket: t.ticket, by: w.dev, at }));
	ok(await d.openReview({ entity: w.entity, ticket: t.ticket, by: w.dev, pull_request: "PR 60", at }));
	ok(await d.ship({ entity: w.entity, ticket: t.ticket, release: "rel_60", at }));
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', due_at = now(), p0_task = $2, owner_role = owner_role where id = $1", [t.ticket, far]), "23514");
	assert.equal(await ownerOf(far), w.gmFar);
	await s.admin.query("update task set owner_role = $2 where id = $1", [t.p0_task, w.qa2]);
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', due_at = now(), owner_role = owner_role where id = $1", [t.ticket]), "ok");
	assert.equal(await ownerOf(t.p0_task!), w.qa2);
	// rv1's R6: an owner change leaves a P0 task that has ended where it is.
	const ended = ok(await d.file({ entity: w.entity, business: w.a, by: null, kind: "bug", severity: "S1", breaks: ["checkout"], summary: "Card is charged twice", source: "synthetic_check", found_by: "synthetic check: charge", evidence: { charges: 2 }, key_result: null, at }));
	await s.admin.query("update task set state = 'failed' where id = $1", [ended.p0_task]);
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', owner_role = $2, due_at = now() where id = $1", [ended.ticket, w.dev]), "ok");
	assert.equal(await ownerOf(ended.p0_task!), w.gm);
});

test("G-54: an S1's P0 task opens in the filing's transaction, so a filing the database refuses leaves no task (rv1's R19)", async () => {
	const count = async () => (await s.admin.query("select count(*)::int as n from task where business = $1", [w.a])).rows[0].n;
	const before = await count();
	// Postgres refuses a NUL in text, after control's own checks pass and the P0 task has opened.
	await assert.rejects(d.file({ entity: w.entity, business: w.a, by: null, kind: "bug", severity: "S1", breaks: ["checkout"], summary: "Checkout returns \u0000", source: "synthetic_check", found_by: "synthetic check: checkout", evidence: { status: 500 }, key_result: null, at: "2026-12-07T10:00:00.000Z" }));
	assert.equal(await count(), before);
});

test("G-54: a move that leaves the ticket no longer an open S1 cancels its live P0 task in the same transaction (rv1's S2)", async () => {
	const at = "2026-12-07T10:00:00.000Z";
	const s1 = async () => ok(await d.file({ entity: w.entity, business: w.a, by: null, kind: "bug", severity: "S1", breaks: ["security"], summary: "Admin page needs no sign-in", source: "synthetic_check", found_by: "synthetic check: admin", evidence: { status: 200 }, key_result: null, at }));
	// Each P0 task's state, and the events that name it as their correlation.
	const p0Of = async (task: string) => ({
		state: (await s.admin.query("select state from task where id = $1", [task])).rows[0].state,
		events: (await s.admin.query("select type, payload ->> 'ticket' as ticket from event where correlation = $1 order by seq", [task])).rows.map((r) => `${r.type} ${r.ticket ?? ""}`.trim()),
	});
	const cancelled = (t: { ticket: string }) => ({ state: "cancelled", events: ["task.created", `task.cancelled ${t.ticket}`] });
	// Triage lowers the severity.
	const down = await s1();
	ok(await d.triage({ entity: w.entity, ticket: down.ticket, by: w.qa, severity: "S3", breaks: [], owner: w.dev, at }));
	assert.deepEqual(await p0Of(down.p0_task!), cancelled(down));
	// Marked a duplicate, and declined.
	const dup = await s1();
	ok(await d.duplicate({ entity: w.entity, ticket: dup.ticket, by: w.qa, of: down.ticket, at }));
	assert.deepEqual(await p0Of(dup.p0_task!), cancelled(dup));
	const wf = await s1();
	ok(await d.wontFix({ entity: w.entity, ticket: wf.ticket, by: w.gm, reason: "The admin page is being removed", at }));
	assert.deepEqual(await p0Of(wf.p0_task!), cancelled(wf));
	// The fix ships with its task still live: it stays live while QA verifies, and ends when QA closes the ticket.
	const fixed = await s1();
	ok(await d.triage({ entity: w.entity, ticket: fixed.ticket, by: w.qa, severity: "S1", breaks: ["security"], owner: w.dev, at }));
	ok(await d.claim({ entity: w.entity, ticket: fixed.ticket, by: w.dev, at }));
	ok(await d.openReview({ entity: w.entity, ticket: fixed.ticket, by: w.dev, pull_request: "PR 70", at }));
	ok(await d.ship({ entity: w.entity, ticket: fixed.ticket, release: "rel_70", at }));
	assert.deepEqual(await p0Of(fixed.p0_task!), { state: "open", events: ["task.created"] });
	ok(await d.verify({ entity: w.entity, ticket: fixed.ticket, by: w.qa, check: { passed: true, on: "rel_70" }, at }));
	assert.deepEqual(await p0Of(fixed.p0_task!), cancelled(fixed));
	// rv2's N1: reopened by direct SQL, the closed S1 cannot keep naming its cancelled task. Control's reopen names a
	// new live one in the same update.
	assert.equal(await sql(s.control, "update ticket set state = 'triaged', due_at = now() where id = $1", [fixed.ticket]), "23514");
	ok(await d.reopen({ entity: w.entity, ticket: fixed.ticket, by: null, evidence: { status: 200 }, at }));
	const again = (await s.admin.query("select k.id, k.state from ticket t join task k on k.id = t.p0_task where t.id = $1", [fixed.ticket])).rows[0];
	assert.notEqual(again.id, fixed.p0_task);
	assert.equal(again.state, "open");
	// A ticket triaged down from S1 keeps naming its cancelled task, and is reopened without a live one.
	ok(await d.claim({ entity: w.entity, ticket: down.ticket, by: w.dev, at }));
	ok(await d.openReview({ entity: w.entity, ticket: down.ticket, by: w.dev, pull_request: "PR 71", at }));
	ok(await d.ship({ entity: w.entity, ticket: down.ticket, release: "rel_71", at }));
	ok(await d.verify({ entity: w.entity, ticket: down.ticket, by: w.qa, check: { passed: true, on: "rel_71" }, at }));
	assert.deepEqual(ok(await d.reopen({ entity: w.entity, ticket: down.ticket, by: null, evidence: { status: 200 }, at })), { ok: true, state: "triaged", checkout_held: false });
	assert.deepEqual(await p0Of(down.p0_task!), cancelled(down));
	// A task that already ended is left as it is, with no second event.
	const ended = await s1();
	await s.admin.query("update task set state = 'failed' where id = $1", [ended.p0_task]);
	ok(await d.wontFix({ entity: w.entity, ticket: ended.ticket, by: w.gm, reason: "The admin page is being removed", at }));
	assert.deepEqual(await p0Of(ended.p0_task!), { state: "failed", events: ["task.created"] });
});
