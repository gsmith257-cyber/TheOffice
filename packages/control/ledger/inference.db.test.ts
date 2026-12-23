// Runs an API key pays for, in treasury and in the books (docs/spec/05-treasury.md#paid-inference), against Postgres.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/ledger/inference.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "../../db/db-test.ts";
import type { Cents } from "../../core/cents.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { EventKey, Instant, SuspenseKey } from "../../core/treasury/keys.ts";
import type { Policy } from "../../core/treasury/policy.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { bookInference, holdInference } from "./inference.ts";
import { clearSuspense, importStatement, openSuspense } from "./ledger.ts";
import type { IsoDate, LineKey, StatementLine } from "./statement.ts";

let s: Scratch;
before(async () => {
	s = await scratch("inference");
});
after(async () => {
	await s.drop();
});

const NOW = "2026-12-10T12:00:00.000Z" as Instant;
const TZ = "America/Denver";
const DOLLAR = 1_000_000;
const LAUNCH = vectors.policy as Policy;

// An entity with $1,000 cleared, a reserve of $200 and the month's cap in dollars. Each test has its own plan accounts, so
// an earlier test's keys are gone.
async function world(cap: number, keys: Record<string, "claude-code" | "codex"> = { "key-a": "claude-code" }) {
	await s.admin.query("truncate plan_usage; delete from plan_account");
	const [entity, controller, business, gm, type] = [newId("legal_entity") as LegalEntityId, newId("role") as RoleId, newId("business") as BusinessId, newId("role"), newId("task_type")];
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	let version = 0;
	const sign = async (dollars: number) => {
		const id = newId("policy_version");
		await s.admin.query("insert into policy_version values ($1, $2, $3, $4, 'fixture')", [id, entity, ++version, { ...LAUNCH, reserve: { ...LAUNCH.reserve, floor_cents: 200_00, share_bps: 0 }, paid_inference_overage_cents_per_month: dollars * 100 }]);
		return id;
	};
	const policy = await sign(cap);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture venture', 'operating')", [business, entity]);
	await s.admin.query("insert into role values ($1, null, 'controller'), ($2, $3, 'gm')", [controller, gm, business]);
	await s.admin.query("insert into task_type values ($1, $1, 'L1')", [type]);
	await openTreasury(s.control, entity);
	const t = treasury(s.control, entity);
	const deposit = async (dollars: number) => assert.equal((await t.post({ type: "deposit.cleared", id: newId("event") as unknown as EventKey, amount: dollars * 100, at: NOW })).kind, "applied");
	await deposit(1000);
	let order = 0;
	for (const [id, tool] of Object.entries(keys)) await s.admin.query("insert into plan_account (id, tool, route_order, billing) values ($1, $2, $3, 'api_key')", [id, tool, ++order]);
	// A run on a key: its ceiling, and its cost once it has ended.
	const run = async (x: { ceiling: number; cost?: number; at?: string; company?: boolean }) => {
		const [id, task, at] = [newId("agent_run"), newId("task"), x.at ?? NOW];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [task, x.company ? null : business, type, x.company ? controller : gm, at]);
		await s.admin.query("insert into agent_run (id, task, role, entity, started_at, finished_at) values ($1, $2, $3, $4, $5, $6)", [id, task, x.company ? controller : gm, entity, at, x.cost === undefined ? null : at]);
		await s.admin.query("insert into plan_usage (run, account, priority, estimate_bps, used_bps, ceiling_micros, cost_micros, reserved_at) values ($1, $2, 'P1', 10, $3, $4, $5, $6)", [
			id, Object.keys(keys)[0], x.cost === undefined ? null : 1, Math.round(x.ceiling * DOLLAR), x.cost === undefined ? null : Math.round(x.cost * DOLLAR), at,
		]);
		return {
			end: async (cost: number) => {
				await s.admin.query("update agent_run set finished_at = $2 where id = $1", [id, at]);
				await s.admin.query("update plan_usage set used_bps = 1, cost_micros = $2 where run = $1", [id, Math.round(cost * DOLLAR)]);
			},
		};
	};
	const rows = async (sql: string) => (await s.admin.query(sql, [entity])).rows;
	const ctx = { entity, policyVersion: policy, role: controller };
	const db = async <T>(f: (c: Parameters<typeof importStatement>[0]) => Promise<T>): Promise<T> => {
		const c = await s.control.connect();
		try {
			return await f(c);
		} finally {
			c.release();
		}
	};
	return {
		entity,
		business,
		sign,
		deposit,
		run,
		db,
		ctx,
		hold: (at: string = NOW) => holdInference(s.control, entity, at as Instant),
		book: (day: string) => db((c) => bookInference(c, ctx, day as IsoDate, TZ)),
		bank: (description: string, dollars: number, on = "2026-12-10") => {
			const line: StatementLine = { key: createHash("sha256").update(`${description}${dollars}${on}`).digest("hex") as LineKey, postedOn: on as IsoDate, amount: Math.round(-dollars * 100) as Cents, description };
			return db((c) => importStatement(c, ctx, [line], `${on}T23:00:00.000Z` as Instant, { owner: controller, deadline: NOW }));
		},
		suspense: () => db((c) => openSuspense(c, entity)),
		clear: (item: SuspenseKey, account: "2400" | "5400") => db((c) => clearSuspense(c, ctx, item, account, "2026-12-11" as IsoDate)),
		held: async () => (await rows("select amount_cents::int as n from obligation where entity = $1 and kind = 'inference' and closed_at is null")).map((r) => r.n / 100),
		budget: async () => (await rows("select month, cap_cents::int / 100.0 as cap, signed_cents::int / 100 as signed from inference_budget where entity = $1")).map((r) => [r.month, Number(r.cap), r.signed])[0],
		cleared: async () => (await rows("select cleared_cents::int as n from treasury where entity = $1"))[0].n / 100,
		balance: async (account: string) => Number((await s.admin.query("select coalesce(sum(p.amount_cents), 0) as n from posting p join journal_entry j on j.id = p.entry where j.entity = $1 and p.account = $2", [entity, account])).rows[0].n) / 100,
		entries: () => rows("select to_char(j.effective_on, 'YYYY-MM-DD') as on, p.account, p.business, p.amount_cents::int as n from journal_entry j join posting p on p.entry = j.id where j.entity = $1 order by j.id, p.line"),
		events: async () => Number((await rows("select count(*) as n from event where entity = $1"))[0].n),
	};
}

test("treasury holds the month's cap once an account is an API key, and what runs cost moves nothing it holds", async () => {
	const w = await world(100, {});
	await w.hold();
	assert.deepEqual([await w.held(), await w.budget()], [[], undefined], "with plan logins alone there is nothing to hold");
	const k = await world(100);
	await k.hold();
	assert.deepEqual([await k.held(), await k.budget()], [[100], ["2026-12", 100, 100]]);
	const before = await k.events();
	const going = await k.run({ ceiling: 3 });
	await k.run({ ceiling: 3, cost: 0.123456 });
	await k.hold();
	await going.end(1.000001);
	await k.hold();
	await k.book("2026-12-10");
	await k.hold();
	assert.deepEqual([await k.held(), await k.events() - before], [[100], 1], "only the booking is an event");
	assert.deepEqual(await k.budget(), ["2026-12", 100, 100]);
});

test("each day books what each business's runs cost by the end of it, in the books' time zone, once, and rounding never adds up", async () => {
	const w = await world(100);
	for (let i = 0; i < 3; i++) await w.run({ ceiling: 1, cost: 0.004, at: "2026-12-08T18:00:00Z" });
	await w.run({ ceiling: 1, cost: 0.5, company: true, at: "2026-12-08T18:00:00Z" });
	// 11 pm on 8 December in Denver, and an hour later.
	await w.run({ ceiling: 1, cost: 0.25, at: "2026-12-09T06:00:00Z" });
	await w.run({ ceiling: 1, cost: 2, at: "2026-12-09T07:00:00Z" });
	await w.book("2026-12-08");
	await w.book("2026-12-08");
	const on = "2026-12-08";
	assert.deepEqual(await w.entries(), [
		{ on, account: "5300", business: null, n: 50 },
		{ on, account: "2400", business: null, n: -50 },
		{ on, account: "5300", business: w.business, n: 26 },
		{ on, account: "2400", business: w.business, n: -26 },
	]);
	await w.run({ ceiling: 1, cost: 0.004, at: "2026-12-09T18:00:00Z" });
	await w.book("2026-12-09");
	assert.equal(await w.balance("5300"), 2.77, "$0.50, and $0.016 and $2.25 as $2.27");
	assert.equal(await w.balance("2400"), -2.77);
});

test("a bank line with the provider's name pays what the company owes it, up to what treasury holds, and treasury goes on holding the rest", async () => {
	const w = await world(100);
	await w.run({ ceiling: 50, cost: 40, at: "2026-12-05T18:00:00Z" });
	await w.hold();
	await w.book("2026-12-09");
	assert.equal((await w.bank("ANTHROPIC, PBC 5550100", 30)).matched, 1);
	assert.deepEqual([await w.held(), await w.cleared(), await w.balance("2400"), await w.balance("1000")], [[70], 970, -10, -30]);
	const before = await w.events();
	await w.hold();
	assert.equal(await w.events(), before, "the minute after finds what the payment left");
	// Credits bought ahead: the books show what the provider holds for the company, and treasury holds less.
	assert.equal((await w.bank("ANTHROPIC", 50)).matched, 1);
	await w.hold();
	assert.deepEqual([await w.held(), await w.balance("2400")], [[20], 40]);
	// A line for more than treasury holds, and one from a provider no account of the company's is with, are the Controller's.
	assert.equal((await w.bank("ANTHROPIC", 25)).suspense, 1);
	assert.equal((await w.bank("OPENAI", 5)).suspense, 1);
	const [more, other] = await w.suspense();
	await w.clear(more!.item, "2400");
	await w.clear(other!.item, "5400");
	await w.hold();
	assert.deepEqual([await w.held(), await w.balance("2400"), await w.cleared()], [[], 65, 890], "the cap is prepaid, so there is nothing left to hold");
	assert.deepEqual(await w.budget(), ["2026-12", 100, 100]);
	// With a key of each provider, either one's line pays from what treasury holds.
	const both = await world(100, { "key-a": "claude-code", "key-b": "codex" });
	await both.hold();
	for (const name of ["OPENAI *API", "ANTHROPIC, PBC"]) assert.equal((await both.bank(name, 5)).matched, 1, name);
	assert.deepEqual(await both.held(), [90]);
});

test("a new month holds its own cap on top of what the last one still owes, and a run its runner lost stops counting", async () => {
	const w = await world(100);
	await w.run({ ceiling: 5, cost: 4, at: "2026-11-20T00:00:00Z" });
	await w.run({ ceiling: 5, at: "2026-11-20T00:00:00Z" });
	await w.hold("2026-11-20T12:00:00Z");
	assert.deepEqual([await w.held(), await w.budget()], [[100], ["2026-11", 100, 100]]);
	await w.hold("2026-12-01T00:00:00Z");
	assert.deepEqual([await w.held(), await w.budget()], [[104], ["2026-12", 100, 100]]);
	// A run that crosses into the month still goes on, so its ceiling is held beside the month's cap.
	const across = await w.run({ ceiling: 5, at: "2026-11-30T23:50:00Z" });
	await w.hold("2026-12-01T00:01:00Z");
	assert.deepEqual(await w.held(), [109]);
	await across.end(1);
	await w.hold("2026-12-01T00:05:00Z");
	assert.deepEqual(await w.held(), [105]);
});

test("treasury holds only as much of the cap as free cash covers, never less than what runs already cost, and more once there is more cash", async () => {
	// $1,000 cleared less a reserve of $200.
	const w = await world(1500);
	await w.run({ ceiling: 50, cost: 50 });
	const going = await w.run({ ceiling: 20 });
	await w.hold();
	assert.deepEqual([await w.held(), await w.budget()], [[800], ["2026-12", 800, 1500]]);
	const before = await w.events();
	await going.end(5);
	await w.hold();
	assert.deepEqual([await w.held(), await w.budget(), await w.events()], [[800], ["2026-12", 800, 1500], before], "a run's end moves nothing");
	await w.deposit(300);
	await w.hold();
	assert.deepEqual([await w.held(), await w.budget()], [[1100], ["2026-12", 1100, 1500]]);
	// The owner lowers the cap below what the month's runs cost: that stays owed, and no run may start.
	await w.sign(10);
	await w.hold();
	assert.deepEqual([await w.held(), await w.budget()], [[55], ["2026-12", 10, 10]]);
	await w.sign(0);
	await w.hold();
	assert.deepEqual([await w.held(), await w.budget()], [[55], ["2026-12", 0, 0]]);
});

test("two passes at once hold the cap once, and a payment that races one is matched again", async () => {
	const w = await world(100);
	await Promise.all([w.hold(), w.hold(), w.hold()]);
	assert.deepEqual(await w.held(), [100]);
	await w.sign(200);
	const [, paid] = await Promise.all([w.hold(), w.bank("ANTHROPIC", 30)]);
	assert.equal(paid.matched, 1);
	await w.hold();
	assert.deepEqual([await w.held(), await w.cleared()], [[170], 970]);
});
