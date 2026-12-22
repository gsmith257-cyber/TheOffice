// An idea's market test (docs/spec/10-research-and-ventures.md#the-market-test, L164). It runs as a live pilot: the
// venture the idea becomes sells its real offer, its GM buys the advertising with purchases that name the experiment, and
// control counts what came of it. No role types a result in. The owner approves each test before its idea can be
// pitched, knowing that nobody has bought anything yet, and until the test passes its venture gets no second tranche.
//
// This file imports nothing that imports it back: research, ventures, authority and the loop all read it.
import type pg from "pg";
import { type ExperimentId, type IdeaId, type LegalEntityId, newId, type OwnerExceptionId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

type Db = pg.Pool | pg.ClientBase;
const DAYS_TO_ANSWER = 7;

// SQL for the idea's test: the latest one registered for it, since a later registration replaces an earlier one.
export const LATEST_TEST = (idea: string) => `(select x.id from experiment x where x.idea = ${idea} order by x.registered_at desc, x.id desc limit 1)`;
// SQL for the market test of the venture `business`: that of the idea that became it.
export const TEST_OF = (business: string) => `(select ${LATEST_TEST("i.id")} from idea i where i.business = ${business})`;
// SQL that holds while the venture's market test has not passed. A venture no idea became has none to pass.
export const UNPROVEN = (business: string) => `exists (select from experiment u where u.id = ${TEST_OF(business)} and u.passed is not true)`;
// SQL for a live pilot, which loop.wip.live_pilots counts, of the business row `b`: a venture not yet open, or one whose
// test still runs or failed.
export const LIVE_PILOT = (b: string) => `(not ${b}.research and (${b}.state = 'incubating' or ${b}.state in ('operating', 'watch', 'turnaround') and ${UNPROVEN(`${b}.id`)}))`;
// SQL for a sale that stands, of the processor's row `s`: neither refunded in full nor disputed.
export const STANDS = (s: string) =>
	`(not exists (select from processor_event r where r.connector = ${s}.connector and r.charge = ${s}.charge and r.type = 'charge.dispute.created')
	and ${s}.amount_cents > coalesce((select max(r.amount_cents) from processor_event r where r.connector = ${s}.connector and r.charge = ${s}.charge and r.type = 'charge.refunded'), 0))`;
// SQL for when the experiment `x` of the idea `i` began: when the first purchase that names it was made. Null before.
export const STARTED = (x: string, i: string) =>
	`(select min(t.at) from action_request q join event t on t.type = 'action.transitioned' and t.payload ->> 'to' = 'succeeded' and t.payload ->> 'action_request' = q.id
	where q.action ->> 'kind' = 'purchase' and q.action ->> 'experiment' = ${x}.id and q.action ->> 'business' = ${i}.business)`;
// SQL for the entity's last completed read of the processor's sales that a grade may rest on.
export const SALES_READ = (entity: string) => `(select max(planned_at) from cycle_run where entity = ${entity} and loop = 'processor.backfill' and state = 'completed')`;

export const unproven = async (c: Db, business: string): Promise<boolean> => (await c.query(`select ${UNPROVEN("$1::text")} as yes`, [business])).rows[0].yes;

// What the owner reads: the test as registered, and the most it may cost with the stack it needs.
export type TestAsk = {
	experiment: ExperimentId;
	idea: IdeaId;
	hypothesis: string;
	pass_at_least: number;
	window_days: number;
	refund_policy: string;
	spend_ceiling_cents: number;
	stack_cents: number;
	max_cents: number;
	false_fail_bps: number;
	false_pass_bps: number;
};
type Append = (type: string, payload: object) => Promise<unknown>;

// Registering a test asks the owner on the Weekly batch, in the registration's own transaction, and takes back what an
// earlier test of the idea still asks.
export async function askTest(c: Db, ask: TestAsk, at: Instant, append: Append): Promise<void> {
	await withdrawTests(c, ask.idea, append);
	const ox = newId("owner_exception") as OwnerExceptionId;
	const act = `Decide whether to test an idea on real customers, for up to $${(ask.max_cents / 100).toFixed(2)}`;
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, null, $2::timestamptz + make_interval(days => $3), $4)", [ox, at, DAYS_TO_ANSWER, act]);
	await append("owner.exception_opened", { owner_exception: ox, act, market_test: ask });
}

const OPEN = `select o.id from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.payload ? 'market_test' and o.cleared_at is null`;
// An idea that leaves Test takes back what it still asks the owner.
export async function withdrawTests(c: Db, idea: IdeaId, append: Append): Promise<void> {
	const open = (await c.query(`${OPEN} and e.payload -> 'market_test' ->> 'idea' = $1`, [idea])).rows as { id: string }[];
	for (const o of open) {
		await c.query("update owner_exception set cleared_at = now() where id = $1", [o.id]);
		await append("owner.exception_cleared", { owner_exception: o.id, withdrawn: true });
	}
}

export type TestAnswer = { outcome: "approved" | "declined"; reason?: string };
export type TestRefusal = "test_decision_required" | "test_reason_required" | "not_a_market_test";
// The owner's answer, in the transaction that clears the item, or why it is refused. An item that asks about a test clears
// only with it, and no other item takes one.
export async function answerTest(c: Db, x: { exception: OwnerExceptionId; answer: TestAnswer | undefined; owner: RoleId; at: Instant }): Promise<TestRefusal | null> {
	const ask = (await c.query("select payload -> 'market_test' as ask from event where type = 'owner.exception_opened' and payload ->> 'owner_exception' = $1 and payload ? 'market_test'", [x.exception])).rows[0]?.ask as TestAsk | undefined;
	if (!ask) return x.answer === undefined ? null : "not_a_market_test";
	if (!x.answer || !["approved", "declined"].includes(x.answer.outcome)) return "test_decision_required";
	const reason = String(x.answer.reason ?? "").trim();
	if ((x.answer.outcome === "declined" && !reason) || reason.length > 500) return "test_reason_required";
	await c.query("insert into test_approval (experiment, owner_exception, outcome, max_cents, reason, decided_by, decided_at) values ($1, $2, $3, $4, $5, $6, $7)", [ask.experiment, x.exception, x.answer.outcome, ask.max_cents, reason || null, x.owner, x.at]);
	return null;
}

// The owner's answer on the idea's test. Null while they have not answered, or while the idea has none.
export type Answered = { outcome: "approved" | "declined"; experiment: ExperimentId; max_cents: number; spend_ceiling_cents: number };
export async function answered(c: Db, idea: IdeaId): Promise<Answered | null> {
	const r = await c.query(
		`select a.outcome, a.experiment, a.max_cents::float8 as max_cents, (x.registration ->> 'spend_ceiling_cents')::int as spend_ceiling_cents from test_approval a join experiment x on x.id = a.experiment
		where x.id = ${LATEST_TEST("$1::text")}`,
		[idea],
	);
	return r.rows[0] ?? null;
}

// What came of a test so far, from the records alone. A paid order is one payer whose first sale fell in the window
// and stands: the processor's payer is a keyed hash of the billing email, so one person counts once however often they
// pay, and somebody who bought before the test began is not one the test brought. The spend is what the purchases that
// name the test cost.
export type Results = {
	started_at: Instant | null;
	ends_at: Instant | null;
	paid_orders: number;
	spend_cents: number;
	// The end of the last read of the processor's sales, which a grade needs to be past the window.
	sales_read_at: Instant | null;
	// Every purchase the venture made since the window began, so a reader sees one that brought customers and names no test.
	purchases: { request: string; vendor: string; amount_cents: number; for_test: boolean; made_at: Instant }[];
};
const iso = (d: Date | null): Instant | null => (d === null ? null : (d.toISOString() as Instant));
export async function resultsOf(c: Db, entity: LegalEntityId | string, experiment: string): Promise<Results | null> {
	const x = (
		await c.query(
			`select i.business, s.started, s.started + make_interval(days => (x.registration ->> 'window_days')::int) as ends, ${SALES_READ("$2")} as read
			from experiment x join idea i on i.id = x.idea cross join lateral (select ${STARTED("x", "i")} as started) s where x.id = $1 and i.entity = $2`,
			[experiment, entity],
		)
	).rows[0];
	if (!x) return null;
	const base = { started_at: iso(x.started), ends_at: iso(x.ends), sales_read_at: iso(x.read) };
	if (!x.started) return { ...base, paid_orders: 0, spend_cents: 0, purchases: [] };
	const orders = await c.query(
		`select count(*)::int as n from (select payer, min(occurred_at) as first, bool_or(occurred_at < $3 and ${STANDS("s")}) as stands from processor_event s
		where s.business = $1 and s.type = 'charge.succeeded' and s.payer is not null group by payer) p where p.first >= $2 and p.first < $3 and p.stands`,
		[x.business, x.started, x.ends],
	);
	const purchases = (
		await c.query(
			`select q.id as request, q.action ->> 'vendor' as vendor, (q.action ->> 'amount_cents')::int as amount_cents, q.action ->> 'experiment' is not distinct from $2 as for_test, t.at as made_at
			from action_request q join event t on t.type = 'action.transitioned' and t.payload ->> 'to' = 'succeeded' and t.payload ->> 'action_request' = q.id
			where q.action ->> 'kind' = 'purchase' and q.action ->> 'business' = $1 and t.at >= $3 order by t.at, q.id`,
			[x.business, experiment, x.started],
		)
	).rows.map((p) => ({ ...p, made_at: iso(p.made_at)! })) as Results["purchases"];
	return { ...base, paid_orders: orders.rows[0].n, spend_cents: purchases.reduce((n, p) => n + (p.for_test ? p.amount_cents : 0), 0), purchases };
}
