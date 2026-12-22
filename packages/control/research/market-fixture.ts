// A market test in database tests (L164): the owner's answer on it, the advertising bought for it, and the processor's
// sales, each written as the record production writes, on the day the test gives.
import { type ActionRequestId, type BusinessId, type ExperimentId, type IdeaId, newId, type OwnerExceptionId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Scratch } from "../treasury/fixture.ts";
import { answerTest, LATEST_TEST, type TestAnswer } from "./market-test.ts";

type S = Pick<Scratch, "admin" | "control">;
// Rows whose foreign keys a fixture leaves out, and an event's own time, which append_event sets to now.
async function raw(s: S, sql: string, values: unknown[]): Promise<void> {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query(sql, values);
		await c.query("commit");
	} finally {
		c.release();
	}
}

// The owner answers what an idea's latest test asks them, and its item clears. Returns why control refused, or null.
export async function ownerAnswers(s: S, owner: RoleId, idea: IdeaId, at: Instant, answer: TestAnswer = { outcome: "approved" }): Promise<string | null> {
	const c = await s.control.connect();
	try {
		await c.query("begin");
		const item = await c.query(`select e.payload ->> 'owner_exception' as id from event e where e.type = 'owner.exception_opened' and e.payload -> 'market_test' ->> 'experiment' = ${LATEST_TEST("$1::text")}`, [idea]);
		const exception = item.rows[0].id as OwnerExceptionId;
		const refused = await answerTest(c, { exception, answer, owner, at });
		if (!refused) await c.query("update owner_exception set cleared_at = $2 where id = $1", [exception, at]);
		await c.query(refused ? "rollback" : "commit");
		return refused;
	} finally {
		c.release();
	}
}

// The idea a venture came from, with its registered test, which the owner approved: raw rows, for tests of what reads them
// that take no idea through research. `grade` sets the test's result.
export async function marketTest(s: S, x: { entity: string; business: string; owner: RoleId }): Promise<{ idea: IdeaId; experiment: ExperimentId; grade(passed: boolean): Promise<void> }> {
	const [idea, experiment, at] = [newId("idea") as IdeaId, newId("experiment") as ExperimentId, new Date().toISOString() as Instant];
	await raw(s, "insert into idea (id, entity, facts, stage, filed_by, filed_at, card_key, business) values ($1, $2, '{}', 'incubate', $3, $4, $1, $5)", [idea, x.entity, x.owner, at, x.business]);
	await raw(s, "insert into experiment (id, business, hypothesis, idea, registration, false_fail_bps, false_pass_bps, registered_by, registered_at) values ($1, $2, 'buyers pay', $3, $4, 900, 900, $5, $6)", [
		experiment,
		newId("business"),
		idea,
		{ pass_at_least: 2, spend_ceiling_cents: 8_000, window_days: 30 },
		x.owner,
		at,
	]);
	await raw(s, "insert into test_approval (experiment, owner_exception, outcome, max_cents, decided_by, decided_at) values ($1, $2, 'approved', 10000, $3, $4)", [experiment, newId("owner_exception"), x.owner, at]);
	return { idea, experiment, grade: (passed) => raw(s, "update experiment set passed = $2, observed = '{}', graded_by = $3, graded_at = now() where id = $1", [experiment, passed, x.owner]) };
}

// The venture an idea becomes, open unless given another state, as its funding and its launch leave the two.
export async function venture(s: S, x: { entity: string; idea: IdeaId; state?: string }): Promise<BusinessId> {
	const id = newId("business") as BusinessId;
	await raw(s, "insert into business (id, entity, name, state) values ($1, $2, 'Market test', $3)", [id, x.entity, x.state ?? "operating"]);
	await raw(s, "update idea set stage = 'incubate', business = $2 where id = $1", [x.idea, id]);
	return id;
}

// A purchase the owner made at `at`, for a test when it names one.
export async function bought(s: S, x: { entity: string; business: string; experiment?: string; at: Instant; cents?: number; vendor?: string; kind?: string; to?: string }): Promise<ActionRequestId> {
	const id = newId("action_request") as ActionRequestId;
	const action = { kind: x.kind ?? "purchase", entity: x.entity, business: x.business, vendor: x.vendor ?? "ads", amount_cents: x.cents ?? 8_000, experiment: x.experiment ?? null };
	const to = x.to ?? "succeeded";
	const [task, role] = [newId("task"), newId("role")];
	await raw(s, "insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now())", [task, x.business, newId("task_type"), role]);
	await raw(s, "insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, $6)", [id, task, role, "0".repeat(64), action, to]);
	const event = newId("event");
	await s.control.query("select append_event($1, 'action.transitioned', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [event, x.entity, x.business, { action_request: id, from: "executing", to }]);
	await raw(s, "update event set at = $2 where id = $1", [event, x.at]);
	return id;
}

let charges = 0;
// A sale to a payer at `at`, refunded or disputed after when asked.
export async function sold(s: S, x: { entity: string; business: string; connector: string; payer: number; at: Instant; then?: "refunded" | "part" | "disputed" }): Promise<void> {
	const charge = `ch_market${++charges}`;
	const row = (type: string, cents: number, payer: string | null) =>
		s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at, payer) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
			x.connector,
			`evt_${newId("event").slice(4)}`,
			x.entity,
			x.business,
			type,
			charge,
			cents,
			x.at,
			payer,
		]);
	await row("charge.succeeded", 4_900, x.payer.toString(16).padStart(64, "0"));
	if (x.then === "disputed") await row("charge.dispute.created", 4_900, null);
	if (x.then === "refunded" || x.then === "part") await row("charge.refunded", x.then === "part" ? 100 : 4_900, null);
}

// The processor's sales read up to `at`, as the backfill cycle records it.
export async function salesRead(s: S, entity: string, at: Instant, state = "completed"): Promise<void> {
	const done = state === "completed";
	await s.admin.query("insert into cycle_run (id, loop, planned_at, entity, deadline, started_at, state, output, reason, recorded_at) values ($1, 'processor.backfill', $2, $3, $2, $2, $4, $5, $6, $2)", [newId("cycle_run"), at, entity, state, done ? "{}" : null, done ? null : "failed"]);
}

// A whole test of an open venture: its advertising bought at `at`, `orders` customers who paid the day after, and the
// sales read once its window ended.
export async function tested(s: S, x: { entity: string; business: string; experiment: string; at: Instant; orders: number; cents?: number }): Promise<Instant> {
	const days = (await s.admin.query("select (registration ->> 'window_days')::int as n from experiment where id = $1", [x.experiment])).rows[0].n as number;
	const later = (n: number) => new Date(Date.parse(x.at) + n * 86_400_000).toISOString() as Instant;
	await bought(s, { entity: x.entity, business: x.business, experiment: x.experiment, at: x.at, ...(x.cents === undefined ? {} : { cents: x.cents }) });
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, x.business]);
	for (let i = 1; i <= x.orders; i++) await sold(s, { entity: x.entity, business: x.business, connector, payer: i, at: later(1) });
	await salesRead(s, x.entity, later(days));
	return later(days);
}
