// Ledger tests against Postgres 16. Each run creates its own database, migrates it with
// packages/db/migrate.ts, and drops it. The URL's user must be a superuser:
//   DATABASE_URL=postgresql://postgres@localhost:5432/postgres node --test packages/control/ledger/ledger.test.ts
// The ledger runs as office_control, the role that writes it in production.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Cents } from "@theoffice/core/cents.ts";
import { type BusinessId, type JournalEntryId, newId, type ReservationId, type RoleId } from "@theoffice/core/ids.ts";
import type { Instant, SuspenseKey } from "@theoffice/core/treasury/keys.ts";
import pg from "pg";
import { DEFAULT_URL, migrate } from "../../db/migrate.ts";
import { type AccountCode, CHART } from "./chart.ts";
import { closePeriod, correctEntry, type Ctx, clearSuspense, type Draft, importStatement, openSuspense, postEntry, recordFinancing, Refused } from "./ledger.ts";
import { type IsoDate, parseStatement, type StatementLine } from "./statement.ts";

const admin = process.env.DATABASE_URL ?? DEFAULT_URL;
const name = `ledger_test_${process.pid}`;
const urlAs = (user?: string) => Object.assign(new URL(admin), { pathname: `/${name}` }, user ? { username: user, password: "" } : {}).toString();
const clients: pg.Client[] = [];
const connect = async (user = "office_control") => {
	const c = new pg.Client({ connectionString: urlAs(user) });
	await c.connect();
	clients.push(c);
	return c;
};
let su: pg.Client;

async function onAdmin(sql: string) {
	const c = new pg.Client({ connectionString: admin });
	await c.connect();
	try {
		await c.query(sql);
	} finally {
		await c.end();
	}
}

before(async () => {
	await onAdmin(`create database ${name}`);
	migrate(urlAs());
	su = await connect("");
});
after(async () => {
	await Promise.all(clients.map((c) => c.end()));
	await onAdmin(`drop database if exists ${name} with (force)`);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const DEADLINE = "2026-11-12T07:00:00Z" as Instant;
const statement = (csv: string): StatementLine[] => {
	const r = parseStatement(`Date,Description,Amount,Status\n${csv}`, "synthetic");
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	return r.value.lines;
};
const fixture = () => statement(readFileSync(new URL("fixtures/synthetic-statement.csv", import.meta.url), "utf8").split("\n").slice(1).join("\n"));
const draft = (effectiveOn: string, debit: AccountCode, amount: number, credit: AccountCode = "1000"): Draft => ({
	effectiveOn: effectiveOn as IsoDate,
	memo: "test",
	legs: [
		{ account: debit, business: null, amount: amount as Cents },
		{ account: credit, business: null, amount: -amount as Cents },
	],
});

// A fresh entity with its own business, roles and task, so tests share the database but not books.
async function books() {
	const b = {
		entity: newId("legal_entity"),
		business: newId("business") as BusinessId,
		policy: newId("policy_version"),
		controller: newId("role"),
		gm: newId("role"),
		reviewer: newId("role"),
		task: newId("task"),
	};
	const taskType = newId("task_type");
	await su.query("insert into entity values ($1, 'Example LLC')", [b.entity]);
	await su.query("insert into business (id, entity, name) values ($1, $2, 'Example venture')", [b.business, b.entity]);
	await su.query("insert into policy_version values ($1, $2, 1, '{}', 'sig')", [b.policy, b.entity]);
	await su.query("insert into role values ($1, null, 'controller'), ($2, $4, 'gm'), ($3, null, 'reviewer')", [b.controller, b.gm, b.reviewer, b.business]);
	await su.query("insert into task_type values ($1, $1, 'manual')", [taskType]);
	await su.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now())", [b.task, b.business, taskType, b.gm]);
	const ctx: Ctx = { entity: b.entity, policyVersion: b.policy, role: b.controller };
	return { ...b, ctx, owner: { owner: b.controller, deadline: DEADLINE } };
}
type Books = Awaited<ReturnType<typeof books>>;

// A purchase that PR-05's settle would leave behind: a request naming its ledger account, the
// vendor's receipt, and a settled reservation. Seeded directly, as superuser.
async function settledPurchase(b: Books, amount: number, account = "5400"): Promise<ReservationId> {
	const [req, cap, rcp, res] = [newId("action_request"), newId("capability"), newId("receipt"), newId("reservation")];
	await su.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [req, b.task, b.gm, "a".repeat(64), { kind: "purchase", account }]);
	await su.query("insert into capability (id, action_request, nonce, expires_at) values ($1, $2, $1, now() + interval '1 day')", [cap, req]);
	await su.query("insert into receipt (id, action_request, capability, result) values ($1, $2, $3, '{}')", [rcp, req, cap]);
	await su.query("insert into reservation (id, action_request, amount_cents, state, settled_cents) values ($1, $2, $3, 'settled', $3)", [res, req, amount]);
	return res;
}

const balances = async (entity: string) =>
	Object.fromEntries(
		(await su.query<{ account: string; total: number }>(
			`select p.account, sum(p.amount_cents)::int as total from posting p join journal_entry j on j.id = p.entry where j.entity = $1 group by p.account order by p.account collate "C"`,
			[entity],
		)).rows.map((r) => [r.account, r.total]),
	);
const count = async (sql: string, entity: string) => Number((await su.query(sql, [entity])).rows[0].n);
const entries = (entity: string) => count("select count(*) as n from journal_entry where entity = $1", entity);
const events = (entity: string) => count("select count(*) as n from event where entity = $1", entity);
const postings = async (entry: JournalEntryId) =>
	(await su.query<{ account: string; amount: number }>("select account, amount_cents::int as amount from posting where entry = $1 order by line", [entry])).rows.map((r) => [r.account, r.amount]);

test("the account table holds the launch chart of accounts, and a posting to any other account fails", async () => {
	const rows = (await su.query<{ code: string; name: string }>(`select code, name from account order by code collate "C"`)).rows;
	assert.deepEqual(rows.map((r) => [r.code, r.name]), Object.entries(CHART));
	const b = await books();
	await assert.rejects(postEntry(await connect(), b.ctx, draft("2026-11-03", "9999" as AccountCode, 100)), { code: "23503" });
});

test("Result: importing the fixture statement posts the opening deposit as owner financing, matches a settled reservation, and leaves an unknown debit in suspense with an owner and a deadline", async () => {
	const b = await books();
	const db = await connect();
	const financing = await recordFinancing(db, b.ctx, "equity", 50000 as Cents);
	const res = await settledPurchase(b, 4200);
	const lines = fixture();
	assert.deepEqual(await importStatement(db, b.ctx, lines, b.owner), { matched: 2, suspense: 1, duplicates: 0 });
	assert.deepEqual(await balances(b.entity), { "1000": 44600, "1900": 1200, "3000": -50000, "5400": 4200 });
	const imported = await su.query(`select key, reservation, financing from statement_line where entity = $1 order by posted_on`, [b.entity]);
	assert.deepEqual(imported.rows, [
		{ key: lines[0]?.key, reservation: null, financing },
		{ key: lines[1]?.key, reservation: res, financing: null },
		{ key: lines[2]?.key, reservation: null, financing: null },
	]);
	assert.deepEqual(await openSuspense(db, b.entity), [{ item: lines[2]?.key, amount: 1200, owner: b.controller, deadline: DEADLINE }]);
	const purchase = await su.query(`select p.business from posting p join statement_line s on s.entry = p.entry where s.reservation = $1 and p.account = '5400'`, [res]);
	assert.deepEqual(purchase.rows, [{ business: b.business }]);
	const trail = await su.query<{ type: string; chain: string }>("select type, chain from event where entity = $1 order by seq", [b.entity]);
	assert.deepEqual(trail.rows.map((r) => r.chain), trail.rows.map(() => "accounting"));
	assert.deepEqual(trail.rows.map((r) => r.type), ["financing.recorded", "journal.posted", "journal.posted", "suspense.opened", "journal.posted"]);
});

test("Unit: importing the same statement twice posts once, also when the two imports race", async () => {
	const b = await books();
	const db = await connect();
	await recordFinancing(db, b.ctx, "equity", 50000 as Cents);
	await settledPurchase(b, 4200);
	await importStatement(db, b.ctx, fixture(), b.owner);
	const [n, e] = [await entries(b.entity), await events(b.entity)];
	assert.deepEqual(await importStatement(db, b.ctx, fixture(), b.owner), { matched: 0, suspense: 0, duplicates: 3 });
	assert.deepEqual([await entries(b.entity), await events(b.entity)], [n, e]);

	// Unmatched lines only, so the line key alone stops the second import.
	const c = await books();
	const [one, two] = [await connect(), await connect()];
	const unknown = statement("2026-11-09,UNKNOWN VENDOR 0142,-12.00,Posted\n2026-11-09,UNKNOWN VENDOR 0142,-12.00,Posted\n");
	const results = await Promise.all([importStatement(one, c.ctx, unknown, c.owner), importStatement(two, c.ctx, unknown, c.owner)]);
	assert.deepEqual(results.map((r) => r.duplicates).sort(), [0, 2]);
	assert.equal(await entries(c.entity), 2);
	assert.equal((await openSuspense(one, c.entity)).length, 2);
});

test("two lines that race for one settled reservation: one matches it, and the other goes to suspense", async () => {
	const b = await books();
	const res = await settledPurchase(b, 4200);
	const [one, two] = [await connect(), await connect()];
	const results = await Promise.all([
		importStatement(one, b.ctx, statement("2026-11-05,EXAMPLE TOOLS INC,-42.00,Posted\n"), b.owner),
		importStatement(two, b.ctx, statement("2026-11-06,EXAMPLE TOOLS INC REF 2,-42.00,Posted\n"), b.owner),
	]);
	assert.deepEqual(results.map((r) => r.matched).sort(), [0, 1]);
	assert.deepEqual((await su.query("select reservation from statement_line where entity = $1 and reservation is not null", [b.entity])).rows, [{ reservation: res }]);
});

test("Unit: a posting into a closed period fails, and so does adding a posting to a posted entry", async () => {
	const b = await books();
	const db = await connect();
	const october = await postEntry(db, b.ctx, draft("2026-10-20", "5400", 100));
	await closePeriod(db, b.ctx, "2026-10");
	await assert.rejects(postEntry(db, b.ctx, draft("2026-10-31", "5400", 100)), { code: "55000", message: /period 2026-10 is closed/ });
	await assert.rejects(importStatement(db, b.ctx, statement("2026-10-15,LATE CHARGE,-1.00,Posted\n"), b.owner), { code: "55000", message: /period 2026-10 is closed/ });
	await assert.rejects(closePeriod(db, b.ctx, "2026-10"), { code: "23505" });
	await postEntry(db, b.ctx, draft("2026-11-01", "5400", 100));
	const late = db.query("insert into posting values ($1, 3, '5400', null, 1), ($1, 4, '1000', null, -1)", [october]);
	await assert.rejects(late, { code: "55000", message: /is posted and immutable/ });
	assert.deepEqual(await balances(b.entity), { "1000": -200, "5400": 200 });
});

test("Unit: a correction is a reversal plus a new entry, reviewed by another role", async () => {
	const b = await books();
	const db = await connect();
	const wrong = await postEntry(db, b.ctx, draft("2026-11-03", "5300", 1000));
	const right = draft("2026-11-04", "5400", 1000);
	await assert.rejects(correctEntry(db, b.ctx, wrong, right, b.controller), Refused);
	const { reversal, replacement } = await correctEntry(db, b.ctx, wrong, right, b.reviewer);
	assert.deepEqual(await postings(wrong), [["5300", 1000], ["1000", -1000]]);
	assert.deepEqual(await postings(reversal), [["5300", -1000], ["1000", 1000]]);
	assert.deepEqual(await postings(replacement), [["5400", 1000], ["1000", -1000]]);
	assert.deepEqual((await su.query("select reverses from journal_entry where id = $1", [reversal])).rows, [{ reverses: wrong }]);
	assert.deepEqual(await balances(b.entity), { "1000": -1000, "5300": 0, "5400": 1000 });
	await assert.rejects(correctEntry(db, b.ctx, wrong, right, b.reviewer), { code: "23505" });
	await assert.rejects(db.query("update posting set amount_cents = 1 where entry = $1", [wrong]), { code: "42501" });
	await assert.rejects(db.query("delete from journal_entry where id = $1", [wrong]), { code: "42501" });
});

// The settlement-shaped transaction PR-05's settle will run: append_event, then the reservation
// row, then its journal entry. The import takes the same rows the other way round: it posts the
// line's journal entry, then holds the reservation it matched.
async function settle(b: Books, res: ReservationId, settledCents: number, during: () => Promise<unknown>) {
	const s = await connect();
	await s.query("begin");
	const evt = newId("event");
	await s.query("select append_event($1, 'reservation.settled', $2, null, $3, $4::jsonb, $5)", [evt, b.entity, b.policy, JSON.stringify({ reservation: res }), b.controller]);
	const importing = during();
	await sleep(300);
	await s.query("update reservation set settled_cents = $2 where id = $1", [res, settledCents]);
	const entry = newId("journal_entry");
	await s.query("insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo) values ($1, $2, '2026-11-05', '2026-11', $3, $4, 'settled')", [entry, b.entity, evt, b.policy]);
	await s.query("insert into posting values ($1, 1, '2000', null, $2), ($1, 2, '1000', null, $3)", [entry, settledCents, -settledCents]);
	await s.query("commit");
	return importing;
}

test("Lock order: an import and a settlement that take their rows in opposite orders queue on the chain heads and never get 40P01", async () => {
	for (let run = 0; run < 3; run++) {
		const b = await books();
		const res = await settledPurchase(b, 4200);
		const lines = statement("2026-11-05,EXAMPLE TOOLS INC,-42.00,Posted\n");
		const result = await settle(b, res, 4200, async () => importStatement(await connect(), b.ctx, lines, b.owner));
		assert.deepEqual(result, { matched: 1, suspense: 0, duplicates: 0 });
		assert.deepEqual((await su.query("select reservation from statement_line where entity = $1", [b.entity])).rows, [{ reservation: res }]);
	}
});

test("a reservation that changes between the import's read and its lock is matched again from the new state", async () => {
	const b = await books();
	const res = await settledPurchase(b, 4200);
	const lines = statement("2026-11-05,EXAMPLE TOOLS INC,-42.00,Posted\n");
	const result = await settle(b, res, 4300, async () => importStatement(await connect(), b.ctx, lines, b.owner));
	assert.deepEqual(result, { matched: 0, suspense: 1, duplicates: 0 });
	assert.deepEqual((await su.query("select reservation from statement_line where entity = $1", [b.entity])).rows, [{ reservation: null }]);
});

test("G-75: an unmatched $12 card charge opens a suspense item for the Controller, and a charge that matches a settled commitment posts", async () => {
	const b = await books();
	const db = await connect();
	await settledPurchase(b, 2500);
	const lines = statement("2026-11-07,EXAMPLE HOSTING,-25.00,Posted\n2026-11-08,EXAMPLE SAAS,-12.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, b.owner), { matched: 1, suspense: 1, duplicates: 0 });
	assert.deepEqual(await openSuspense(db, b.entity), [{ item: lines[1]?.key, amount: 1200, owner: b.controller, deadline: DEADLINE }]);
	const opened = await su.query("select payload from event where entity = $1 and type = 'suspense.opened'", [b.entity]);
	assert.deepEqual(Object.keys(opened.rows[0].payload).sort(), ["amount", "deadline", "item", "owner"]);
});

test("G-10: only the item's owner, the Controller, clears a suspense item, and the payment executor cannot", async () => {
	const b = await books();
	const db = await connect();
	const [line] = statement("2026-11-08,EXAMPLE SAAS,-12.00,Posted\n");
	assert.ok(line);
	await importStatement(db, b.ctx, [line], b.owner);
	const item = line.key as string as SuspenseKey;
	const executor = await connect("office_executor");
	const asExecutor = executor.query("select append_event($1, 'suspense.cleared', $2, null, $3, $4::jsonb, $5)", [newId("event"), b.entity, b.policy, JSON.stringify({ item }), b.gm]);
	await assert.rejects(asExecutor, { code: "42501" });
	await assert.rejects(executor.query("insert into statement_line (entity, key, posted_on, amount_cents, description, entry) values ($1, $2, '2026-11-08', 1, 'x', 'jnl_x')", [b.entity, "0".repeat(64)]), { code: "42501" });
	await assert.rejects(clearSuspense(db, { ...b.ctx, role: b.gm as RoleId }, item, "5400", "2026-11-12" as IsoDate), { message: /belongs to .*cannot clear it/ });
	assert.equal((await openSuspense(db, b.entity)).length, 1);
	await clearSuspense(db, b.ctx, item, "5400", "2026-11-12" as IsoDate);
	assert.deepEqual(await openSuspense(db, b.entity), []);
	assert.deepEqual(await balances(b.entity), { "1000": -1200, "1900": 0, "5400": 1200 });
	const cleared = await su.query("select payload from event where entity = $1 and type = 'suspense.cleared'", [b.entity]);
	assert.deepEqual(cleared.rows, [{ payload: { item } }]);
	await assert.rejects(clearSuspense(db, b.ctx, item, "5400", "2026-11-12" as IsoDate), { message: /is not open/ });
});
