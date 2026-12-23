// Ledger tests against Postgres 16. Each run creates its own database, migrates it with
// packages/db/migrate.ts, and drops it. The URL's user must be a superuser:
//   DATABASE_URL=postgresql://postgres@localhost:5432/postgres node --test packages/control/ledger/ledger.test.ts
// The ledger runs as office_control, the role that writes it in production.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "../../db/db-test.ts";
import type { Cents } from "@theoffice/core/cents.ts";
import { type ActionRequestId, type BusinessId, type DecisionId, type JournalEntryId, type LegalEntityId, newId, type ReservationId, type RoleId, type SubscriptionId } from "@theoffice/core/ids.ts";
import type { EventKey, Instant, SuspenseKey, VendorKey } from "@theoffice/core/treasury/keys.ts";
import pg from "pg";
import { DEFAULT_URL, migrate } from "../../db/migrate.ts";
import { close } from "../treasury/fixture.ts";
import { openTreasury, treasury, within } from "../treasury/treasury.ts";
import { type AccountCode, CHART } from "./chart.ts";
import { BANKS, LIVE_BANKS, statementImport } from "./upload.ts";
import { closePeriod, closePeriodIn, correctEntry, type Ctx, clearSuspense, type Draft, importStatement, openSuspense, postEntry, recordFinancing, Refused } from "./ledger.ts";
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
// office_control's pool, for the treasury calls a test makes beside the import.
let control: pg.Pool;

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
	await migrate(urlAs());
	su = await connect("");
	control = new pg.Pool({ connectionString: urlAs("office_control") });
});
after(async () => {
	await Promise.all([...clients.map((c) => c.end()), close(control)]);
	await onAdmin(`drop database if exists ${name} with (force)`);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Hold the chain heads while the imports start, so each reads the database before any of them posts.
async function race<T>(imports: () => Promise<T>[]): Promise<T[]> {
	await su.query("begin");
	await su.query("select from chain_head for update");
	const racing = Promise.all(imports());
	await sleep(300);
	await su.query("rollback");
	return racing;
}
const DEADLINE = "2026-11-12T07:00:00Z" as Instant;
// When the bank exported the test statements.
const AS_OF = "2026-11-10T12:00:00.000Z" as Instant;
// When the bank exported a statement whose lines run to 20 November.
const LATE_AS_OF = "2026-11-21T12:00:00.000Z" as Instant;
const LAUNCH_POLICY = readFileSync(new URL("../../../spec/treasury/policy.launch.json", import.meta.url), "utf8");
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
	await su.query("insert into policy_version values ($1, $2, 1, $3, 'sig')", [b.policy, b.entity, LAUNCH_POLICY]);
	await su.query("insert into role values ($1, null, 'controller'), ($2, $4, 'gm'), ($3, null, 'independent_reviewer')", [b.controller, b.gm, b.reviewer, b.business]);
	await su.query("insert into task_type values ($1, $1, 'manual')", [taskType]);
	await su.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now())", [b.task, b.business, taskType, b.gm]);
	await openTreasury(control, b.entity);
	const ctx: Ctx = { entity: b.entity, policyVersion: b.policy, role: b.controller };
	return { ...b, ctx, owner: { owner: b.controller, deadline: DEADLINE } };
}
type Books = Awaited<ReturnType<typeof books>>;

// I24 (L99): the owner's upload on the console's Statement page, which control's statement.import runs.
test("I24 (L99): the owner's statement upload imports as the Controller, records statement.imported with the owner's session, and answers each line and each skipped row, and a second upload records nothing new", async () => {
	const b = await books();
	const owner = newId("role") as RoleId;
	await su.query("insert into role values ($1, null, 'owner')", [owner]);
	const port = statementImport({ pool: control, entity: b.entity, banks: BANKS, controller: b.controller as RoleId, owner, policyVersion: async () => b.policy });
	const session = { id: "sess-statement-a", oid: "owner-oid-a", signed_in_at: "2026-11-10T00:00:00Z" as Instant };
	const csv = "Date,Description,Amount,Status\n2026-11-03,PAPER SUPPLY CO,-4.50,Posted\n2026-11-04,PENDING HOLD,-1.00,Pending\n2026-11-05,UNKNOWN CREDIT,2.00,Posted\n";
	const first = await port.import(session, { bank: "synthetic", csv });
	assert.ok(first.ok, JSON.stringify(first));
	assert.deepEqual(first.lines.map((l) => [l.row, l.amount_cents, l.outcome]), [[2, -450, "suspense"], [4, 200, "suspense"]]);
	assert.deepEqual(first.skipped, [{ row: 3, reason: "not cleared: Pending" }]);
	// An event's actor is the role, then `@` and the database user that wrote it.
	const roleOf = (actor: string) => actor.split("@")[0];
	const ledgerActors = (await su.query("select distinct actor from event where entity = $1 and type in ('suspense.opened', 'journal.posted')", [b.entity])).rows.map((r) => roleOf(r.actor));
	assert.deepEqual(ledgerActors, [b.controller], "every ledger record of the upload names the Controller");
	const record = async () => (await su.query("select actor, payload from event where entity = $1 and type = 'statement.imported' order by seq", [b.entity])).rows;
	const [one] = await record();
	assert.deepEqual([roleOf(one.actor), one.payload.session, one.payload.bank, one.payload.lines, one.payload.matched, one.payload.suspense, one.payload.duplicates, one.payload.skipped], [owner, session, "synthetic", 2, 0, 2, 0, 1]);
	// A second upload of the same lines records nothing new in the books: each line is a duplicate. Only the feed's sync
	// moves to the later export.
	const synced = () => count("select count(*) as n from event where entity = $1 and type = 'feed.synced'", b.entity);
	const kept = async () => [await entries(b.entity), await count("select count(*) as n from statement_line where entity = $1", b.entity), await count("select count(*) as n from event where entity = $1 and type not in ('statement.imported', 'feed.synced')", b.entity)];
	const before = await kept();
	const syncs = await synced();
	const again = await port.import(session, { bank: "synthetic", csv });
	assert.deepEqual(again.ok && again.lines.map((l) => [l.row, l.outcome]), [[2, "duplicate"], [4, "duplicate"]]);
	assert.deepEqual([...(await kept()), await synced()], [...before, syncs + 1]);
	assert.deepEqual((await record()).map((r) => [r.payload.suspense, r.payload.duplicates]), [[2, 0], [0, 2]]);
	// A file the import cannot take is refused whole, with each reason, and records nothing.
	assert.deepEqual(await port.import(session, { bank: "other-bank", csv }), { ok: false, reason: "unknown_bank", errors: [{ row: null, reason: 'no bank is mapped as "other-bank"; the mapped banks are synthetic' }] });
	// Production takes no upload of the made-up test bank.
	const live = statementImport({ pool: control, entity: b.entity, banks: LIVE_BANKS, controller: b.controller as RoleId, owner, policyVersion: async () => b.policy });
	assert.deepEqual(await live.import(session, { bank: "synthetic", csv }), { ok: false, reason: "unknown_bank", errors: [{ row: null, reason: 'no bank is mapped as "synthetic"; the mapped banks are none' }] });
	const big = `Date,Description,Amount,Status\n${"2026-11-03,PAPER SUPPLY CO,-1.00,Posted\n".repeat(7_000)}`;
	assert.ok(Buffer.byteLength(big) > 256 * 1024);
	assert.deepEqual(await port.import(session, { bank: "synthetic", csv: big }), { ok: false, reason: "too_large", errors: [{ row: null, reason: "the file is larger than 256 KB" }] });
	assert.deepEqual(await port.import(session, { bank: "synthetic", csv: "Date,Description,Amount,Status\n11/03/2026,PAPER SUPPLY CO,-1.00,Posted\n" }), { ok: false, reason: "unreadable", errors: [{ row: 2, reason: '"11/03/2026" is not a YYYY-MM-DD date' }] });
	const late = await port.import(session, { bank: "synthetic", csv: "Date,Description,Amount,Status\n2099-01-04,PAPER SUPPLY CO,-1.00,Posted\n" });
	assert.equal(!late.ok && late.reason, "refused");
	assert.deepEqual([...(await kept()), (await record()).length], [...before, 2]);
});

// A purchase that PR-05's settle would leave behind: a request naming its ledger account and the
// merchant its bank line carries, the vendor's receipt on the day it paid, and a settled
// reservation. Seeded directly, as superuser.
async function settledPurchase(b: Books, amount: number, { account = "5400", merchant = "Example Tools", on = "2026-11-04" } = {}): Promise<ReservationId> {
	const [req, cap, rcp, res] = [newId("action_request"), newId("capability"), newId("receipt"), newId("reservation")];
	await su.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [req, b.task, b.gm, "a".repeat(64), { kind: "purchase", account, merchant }]);
	await su.query("insert into capability (id, action_request, nonce, expires_at, payload, signature) values ($1, $2, $1, now() + interval '10 minutes', '{}', 'fixture')", [cap, req]);
	await su.query("insert into receipt (id, action_request, capability, result, recorded_at) values ($1, $2, $3, '{}', $4)", [rcp, req, cap, `${on}T12:00:00Z`]);
	await su.query(
		"insert into reservation (id, action_request, amount_cents, state, settled_cents, business, vendor, category, approver, ceilings, requested_at) values ($1, $2, $3, 'settled', $3, $4, $5, 'tools', 'gm', '{}', $6)",
		[res, req, amount, b.business, merchant, `${on}T12:00:00Z`],
	);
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
// Each treasury input type the import records, with how many times, and the treasury's cleared cash.
const inputs = async (entity: string) =>
	Object.fromEntries(
		(await su.query<{ type: string; n: number }>(
			`select type, count(*)::int as n from event where entity = $1 and type in ('feed.synced', 'deposit.cleared', 'debit.unmatched', 'suspense.opened', 'suspense.cleared', 'treasury.rejected') group by type order by type collate "C"`,
			[entity],
		)).rows.map((r) => [r.type, r.n]),
	);
const cleared = async (entity: LegalEntityId) => (await treasury(control, entity).snapshot(AS_OF)).state.cleared;
// An owner-approved $10 tools purchase under a new action request of b's business. The request's row
// goes in first, and the returned call reserves it through treasury.
async function purchase(b: Books, key: string) {
	const req = newId("action_request") as ActionRequestId;
	await su.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, '{}', 'approved')", [req, b.task, b.gm, randomBytes(32).toString("hex")]);
	const terms = { period: "once" as const, unit_cents: 1000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
	return () => treasury(control, b.entity).reserve({
		key: `${b.entity}/${key}`,
		reservation: newId("reservation") as ReservationId,
		actionRequest: req,
		business: b.business,
		vendor: "example-vendor" as VendorKey,
		category: "tools",
		ceilings: [],
		approver: "owner",
		at: "2026-11-10T13:00:00.000Z" as Instant,
		terms,
	});
}
const entries = (entity: string) => count("select count(*) as n from journal_entry where entity = $1", entity);
const events = (entity: string) => count("select count(*) as n from event where entity = $1", entity);
// Statements in one transaction on db, rolled back if any fails.
async function attempt(db: pg.Client, statements: [string, unknown[]][]) {
	await db.query("begin");
	try {
		for (const [sql, params] of statements) await db.query(sql, params);
		await db.query("commit");
	} catch (e) {
		await db.query("rollback");
		throw e;
	}
}
// The review the authority path records for a correction: the preparer's `ledger.correction`
// request naming the entry and its replacement, and a decision on it. Seeded directly, as superuser.
async function approve(b: Books, original: JournalEntryId, replacement: Draft, { outcome = "approved", approver = b.reviewer, requester = b.controller } = {}) {
	const [req, dec, digest] = [newId("action_request"), newId("decision"), "c".repeat(64)];
	await su.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [req, b.task, requester, digest, { kind: "ledger.correction", entry: original, replacement }]);
	await su.query("insert into decision (id, action_request, requester, digest, approver, outcome, expires_at, policy_version) values ($1, $2, $3, $4, $5, $6, $7, $8)", [dec, req, requester, digest, approver, outcome, outcome === "approved" ? new Date(Date.now() + 86_400_000) : null, b.policy]);
	return dec as DecisionId;
}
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
	const financing = await recordFinancing(db, b.ctx, "equity", 50000 as Cents, "Owner deposit", "2026-11-02" as IsoDate);
	const res = await settledPurchase(b, 4200);
	const lines = fixture();
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 2, suspense: 1, duplicates: 0 });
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
	assert.deepEqual(trail.rows.map((r) => r.type), ["financing.recorded", "deposit.cleared", "journal.posted", "journal.posted", "suspense.opened", "journal.posted", "feed.synced"]);
	const posted = await su.query(
		`select e.payload -> 'postings' as payload, (select json_agg(json_build_object('account', p.account, 'business', p.business, 'amount', p.amount_cents) order by p.line) from posting p where p.entry = j.id) as rows
		from journal_entry j join event e on e.id = j.source_event where j.entity = $1`,
		[b.entity],
	);
	assert.equal(posted.rowCount, 3);
	for (const r of posted.rows) assert.deepEqual(r.payload, r.rows);
});

test("a payout of the financing's amount does not take it, and the deposit that carries the financing's reference does", async () => {
	const b = await books();
	const db = await connect();
	const financing = await recordFinancing(db, b.ctx, "equity", 50000 as Cents, "Owner deposit", "2026-11-02" as IsoDate);
	const lines = statement("2026-11-02,STRIPE PAYOUT,500.00,Posted\n2026-11-03,OWNER DEPOSIT,500.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 1, duplicates: 0 });
	const imported = await su.query("select key, financing from statement_line where entity = $1 order by posted_on", [b.entity]);
	assert.deepEqual(imported.rows, [{ key: lines[0]?.key, financing: null }, { key: lines[1]?.key, financing }]);
	assert.deepEqual((await openSuspense(db, b.entity)).map((i) => i.item), [lines[0]?.key]);
	assert.deepEqual(await balances(b.entity), { "1000": 100000, "1900": -50000, "3000": -50000 });
});

test("a debit of a settled purchase's amount that names another merchant, or posts outside the window, does not take the reservation", async () => {
	const b = await books();
	const db = await connect();
	const res = await settledPurchase(b, 4200);
	const stray = statement("2026-11-05,OTHER VENDOR,-42.00,Posted\n2026-11-20,EXAMPLE TOOLS INC,-42.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, stray, LATE_AS_OF, b.owner), { matched: 0, suspense: 2, duplicates: 0 });
	assert.deepEqual(await importStatement(db, b.ctx, statement("2026-11-06,EXAMPLE TOOLS INC,-42.00,Posted\n"), AS_OF, b.owner), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual((await su.query("select reservation from statement_line where entity = $1 and reservation is not null", [b.entity])).rows, [{ reservation: res }]);
});

test("a reference too short to identify a deposit is refused, and a merchant inside another word of the description does not take the reservation", async () => {
	const b = await books();
	const db = await connect();
	await assert.rejects(recordFinancing(db, b.ctx, "loan", 50000 as Cents, "Jo", "2026-11-02" as IsoDate), Refused);
	assert.equal(await events(b.entity), 0);
	const res = await settledPurchase(b, 4200, { merchant: "AWS" });
	assert.deepEqual(await importStatement(db, b.ctx, statement("2026-11-05,PAWS GROOMING SALON,-42.00,Posted\n"), AS_OF, b.owner), { matched: 0, suspense: 1, duplicates: 0 });
	assert.deepEqual(await importStatement(db, b.ctx, statement("2026-11-05,AWS EMEA,-42.00,Posted\n"), AS_OF, b.owner), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual((await su.query("select description from statement_line where entity = $1 and reservation = $2", [b.entity, res])).rows, [{ description: "AWS EMEA" }]);
});

test("two lines in one statement for one settled purchase: the first matches it, and the second goes to suspense", async () => {
	const b = await books();
	await settledPurchase(b, 4200);
	const lines = statement("2026-11-05,EXAMPLE TOOLS INC,-42.00,Posted\n2026-11-06,EXAMPLE TOOLS INC,-42.00,Posted\n");
	assert.deepEqual(await importStatement(await connect(), b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 1, duplicates: 0 });
});

test("an unmatched credit posts Dr 1000 against Cr 1900 Suspense, and clearing it moves it to the account the Controller names", async () => {
	const b = await books();
	const db = await connect();
	const [line] = statement("2026-11-04,UNKNOWN CREDIT,3.00,Posted\n");
	assert.ok(line);
	assert.deepEqual(await importStatement(db, b.ctx, [line], AS_OF, b.owner), { matched: 0, suspense: 1, duplicates: 0 });
	assert.deepEqual(await balances(b.entity), { "1000": 300, "1900": -300 });
	await clearSuspense(db, b.ctx, line.key as string as SuspenseKey, "1100", "2026-11-05" as IsoDate);
	assert.deepEqual(await balances(b.entity), { "1000": 300, "1100": -300, "1900": 0 });
});

test("Unit: importing the same statement twice posts once, also when the two imports race", async () => {
	const b = await books();
	const db = await connect();
	await recordFinancing(db, b.ctx, "equity", 50000 as Cents, "Owner deposit", "2026-11-02" as IsoDate);
	await settledPurchase(b, 4200);
	await importStatement(db, b.ctx, fixture(), AS_OF, b.owner);
	const [n, e] = [await entries(b.entity), await events(b.entity)];
	assert.deepEqual(await importStatement(db, b.ctx, fixture(), AS_OF, b.owner), { matched: 0, suspense: 0, duplicates: 3 });
	assert.deepEqual([await entries(b.entity), await events(b.entity)], [n, e]);
	assert.deepEqual(await inputs(b.entity), { "deposit.cleared": 1, "feed.synced": 1, "suspense.opened": 1 });
	assert.equal(await count("select count(*) as n from treasury_key where entity = $1", b.entity), 3);
	// The line's key stops a second row even where no treasury key would.
	const other = await postEntry(db, b.ctx, draft("2026-11-05", "5400", 4200));
	const again = db.query("insert into statement_line (entity, key, posted_on, amount_cents, description, entry) select entity, key, posted_on, amount_cents, description, $2 from statement_line where entity = $1 and reservation is not null", [b.entity, other]);
	await assert.rejects(again, { code: "23505", constraint: "statement_line_pkey" });
	// And the reservation's own key stops a second line for it, whatever that line's key.
	const twice = db.query("insert into statement_line (entity, key, posted_on, amount_cents, description, entry, reservation) select entity, $3, posted_on, amount_cents, description, $2, reservation from statement_line where entity = $1 and reservation is not null", [b.entity, other, "f".repeat(64)]);
	await assert.rejects(twice, { code: "23505", constraint: "statement_line_reservation_key" });

	// Unmatched lines only, so the line key and the treasury keys stop the second import.
	const c = await books();
	const [one, two] = [await connect(), await connect()];
	const unknown = statement("2026-11-09,UNKNOWN VENDOR 0142,-12.00,Posted\n2026-11-09,UNKNOWN VENDOR 0142,-12.00,Posted\n");
	const results = await race(() => [importStatement(one, c.ctx, unknown, AS_OF, c.owner), importStatement(two, c.ctx, unknown, AS_OF, c.owner)]);
	assert.deepEqual([results.reduce((n, r) => n + r.suspense, 0), results.reduce((n, r) => n + r.duplicates, 0)], [2, 2]);
	assert.equal(await entries(c.entity), 2);
	assert.equal((await openSuspense(one, c.entity)).length, 2);
	assert.deepEqual(await inputs(c.entity), { "feed.synced": 1, "suspense.opened": 2 });
});

test("two lines that race for one settled reservation: one matches it, and the other goes to suspense", async () => {
	const b = await books();
	const res = await settledPurchase(b, 4200);
	const [one, two] = [await connect(), await connect()];
	const results = await race(() => [
		importStatement(one, b.ctx, statement("2026-11-05,EXAMPLE TOOLS INC,-42.00,Posted\n"), AS_OF, b.owner),
		importStatement(two, b.ctx, statement("2026-11-06,EXAMPLE TOOLS INC REF 2,-42.00,Posted\n"), AS_OF, b.owner),
	]);
	assert.deepEqual(results.map((r) => r.matched).sort(), [0, 1]);
	assert.deepEqual((await su.query("select reservation from statement_line where entity = $1 and reservation is not null", [b.entity])).rows, [{ reservation: res }]);
});

test("two deposits that race for one financing record: one matches it, and the other goes to suspense", async () => {
	const b = await books();
	const financing = await recordFinancing(await connect(), b.ctx, "equity", 50000 as Cents, "Owner deposit", "2026-11-02" as IsoDate);
	const [one, two] = [await connect(), await connect()];
	const results = await race(() => [
		importStatement(one, b.ctx, statement("2026-11-02,OWNER DEPOSIT,500.00,Posted\n"), AS_OF, b.owner),
		importStatement(two, b.ctx, statement("2026-11-03,OWNER DEPOSIT 2,500.00,Posted\n"), AS_OF, b.owner),
	]);
	assert.deepEqual(results.map((r) => r.matched).sort(), [0, 1]);
	assert.deepEqual((await su.query("select financing from statement_line where entity = $1 and financing is not null", [b.entity])).rows, [{ financing }]);
});

test("Unit: a posting into a closed period fails, and so does adding a posting to a posted entry", async () => {
	const b = await books();
	const db = await connect();
	const october = await postEntry(db, b.ctx, draft("2026-10-20", "5400", 100));
	await closePeriod(db, b.ctx, "2026-10");
	await assert.rejects(postEntry(db, b.ctx, draft("2026-10-31", "5400", 100)), { code: "55000", message: /period 2026-10 is closed/ });
	await assert.rejects(closePeriod(db, b.ctx, "2026-10"), { code: "23505" });
	await postEntry(db, b.ctx, draft("2026-11-01", "5400", 100));
	const late = db.query("insert into posting values ($1, 3, '5400', null, 1), ($1, 4, '1000', null, -1)", [october]);
	await assert.rejects(late, { code: "55000", message: /is posted and immutable/ });
	assert.deepEqual(await balances(b.entity), { "1000": -200, "5400": 200 });
});

test("closePeriodIn closes a month inside the caller's transaction, so the caller's rollback leaves it open", async () => {
	const b = await books();
	const db = await connect();
	await db.query("begin");
	await closePeriodIn(db, b.ctx, "2026-10");
	await db.query("rollback");
	assert.deepEqual((await su.query("select period from closed_period where entity = $1", [b.entity])).rows, [], "the rollback undoes the close");
	await db.query("begin");
	const event = await closePeriodIn(db, b.ctx, "2026-10");
	await db.query("commit");
	assert.deepEqual((await su.query("select period, event from closed_period where entity = $1", [b.entity])).rows, [{ period: "2026-10", event }]);
});

test("G-10: a line dated in a closed period goes to suspense on the first open day, and the lines after it still post", async () => {
	const b = await books();
	const db = await connect();
	await settledPurchase(b, 4200, { on: "2026-10-30" });
	await closePeriod(db, b.ctx, "2026-09");
	await closePeriod(db, b.ctx, "2026-10");
	const lines = statement("2026-09-30,BANK FEE,-1.00,Posted\n2026-10-31,LATE FEE,-3.00,Posted\n2026-10-31,EXAMPLE TOOLS INC,-42.00,Posted\n2026-11-02,UNKNOWN,-7.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 4, duplicates: 0 });
	assert.deepEqual((await openSuspense(db, b.entity)).map((i) => i.item), lines.map((l) => l.key));
	const dated = await su.query(
		"select s.posted_on::text as posted, j.effective_on::text as effective from statement_line s join journal_entry j on j.id = s.entry where s.entity = $1 order by s.amount_cents",
		[b.entity],
	);
	assert.deepEqual(dated.rows.map((r) => [r.posted, r.effective]), [["2026-10-31", "2026-11-01"], ["2026-11-02", "2026-11-02"], ["2026-10-31", "2026-11-01"], ["2026-09-30", "2026-11-01"]]);
	await assert.rejects(postEntry(db, b.ctx, draft("2026-10-31", "5400", 100)), { code: "55000", message: /period 2026-10 is closed/ });
});

test("a line dated in a closed December goes to suspense on the first of January of the next year", async () => {
	const b = await books();
	const db = await connect();
	await closePeriod(db, b.ctx, "2025-12");
	assert.deepEqual(await importStatement(db, b.ctx, statement("2025-12-31,BANK FEE,-1.00,Posted\n"), AS_OF, b.owner), { matched: 0, suspense: 1, duplicates: 0 });
	const dated = await su.query("select j.effective_on::text as effective from statement_line s join journal_entry j on j.id = s.entry where s.entity = $1", [b.entity]);
	assert.deepEqual(dated.rows, [{ effective: "2026-01-01" }]);
});

test("a line whose period closes while it waits for the lock goes to suspense on the next open day", async () => {
	const b = await books();
	const [closer, importer] = [await connect(), await connect()];
	// Hold the chain heads, so the close queues first and the import reads November as open behind it.
	await su.query("begin");
	await su.query("select from chain_head for update");
	const closing = closePeriod(closer, b.ctx, "2026-11");
	await sleep(200);
	const importing = importStatement(importer, b.ctx, statement("2026-11-20,UNKNOWN,-5.00,Posted\n"), LATE_AS_OF, b.owner);
	await sleep(200);
	await su.query("rollback");
	await closing;
	assert.deepEqual(await importing, { matched: 0, suspense: 1, duplicates: 0 });
	const dated = await su.query("select j.effective_on::text as effective from statement_line s join journal_entry j on j.id = s.entry where s.entity = $1", [b.entity]);
	assert.deepEqual(dated.rows, [{ effective: "2026-12-01" }]);
});

test("a closed period rejects an entry dated inside it that names another period", async () => {
	const b = await books();
	const db = await connect();
	await closePeriod(db, b.ctx, "2026-10");
	const [event, entry] = [newId("event"), newId("journal_entry")];
	const backdated = attempt(db, [
		["select append_event($1, 'journal.posted', $2, null, $3, '{}'::jsonb, $4)", [event, b.entity, b.policy, b.controller]],
		["insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo) values ($1, $2, '2026-10-31', '2026-11', $3, $4, 'backdated')", [entry, b.entity, event, b.policy]],
		["insert into posting values ($1, 1, '5400', null, 100), ($1, 2, '1000', null, -100)", [entry]],
	]);
	await assert.rejects(backdated, { code: "23514" });
	assert.equal(await entries(b.entity), 0);
});

test("an entry written inside a savepoint takes its own postings, and no transaction adds postings to an entry that another committed after it began", async () => {
	const b = await books();
	const db = await connect();
	const [event, entry] = [newId("event"), newId("journal_entry")];
	await attempt(db, [
		["savepoint inner_entry", []],
		["select append_event($1, 'journal.posted', $2, null, $3, '{}'::jsonb, $4)", [event, b.entity, b.policy, b.controller]],
		["insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo) values ($1, $2, '2026-11-03', '2026-11', $3, $4, 'in a savepoint')", [entry, b.entity, event, b.policy]],
		["insert into posting values ($1, 1, '5400', null, 100), ($1, 2, '1000', null, -100)", [entry]],
		["release savepoint inner_entry", []],
	]);
	assert.deepEqual(await postings(entry), [["5400", 100], ["1000", -100]]);

	const early = await connect();
	await early.query("begin");
	await early.query("select pg_current_xact_id()");
	const later = await postEntry(db, b.ctx, draft("2026-11-04", "5400", 100));
	await assert.rejects(early.query("insert into posting values ($1, 3, '5400', null, 1), ($1, 4, '1000', null, -1)", [later]), { code: "55000", message: /posted and immutable/ });
	await early.query("rollback");
	assert.deepEqual(await postings(later), [["5400", 100], ["1000", -100]]);
});

test("Unit: a correction is a reversal plus a new entry, under an approved decision by another role that names both", async () => {
	const b = await books();
	const db = await connect();
	const wrong = await postEntry(db, b.ctx, draft("2026-11-03", "5300", 1000));
	const right = draft("2026-11-04", "5400", 1000);
	// No decision, a rejection, an approval of another replacement, and an approval of another role's request.
	const unapproved = [
		newId("decision") as DecisionId,
		await approve(b, wrong, right, { outcome: "rejected" }),
		await approve(b, wrong, draft("2026-11-04", "5400", 999)),
		await approve(b, wrong, right, { requester: b.gm }),
	];
	for (const decision of unapproved) await assert.rejects(correctEntry(db, b.ctx, wrong, right, decision), Refused);
	await assert.rejects(approve(b, wrong, right, { approver: b.controller }), { code: "23514", constraint: "approver_is_not_requester" });
	assert.equal(await entries(b.entity), 1);
	const decision = await approve(b, wrong, right);
	const { reversal, replacement } = await correctEntry(db, b.ctx, wrong, right, decision);
	const reviewed = await su.query("select e.payload ->> 'reviewer' as reviewer, e.payload ->> 'decision' as decision from journal_entry j join event e on e.id = j.source_event where j.id = any($1)", [[reversal, replacement]]);
	assert.deepEqual(reviewed.rows, [{ reviewer: b.reviewer, decision }, { reviewer: b.reviewer, decision }]);
	assert.deepEqual(await postings(wrong), [["5300", 1000], ["1000", -1000]]);
	assert.deepEqual(await postings(reversal), [["5300", -1000], ["1000", 1000]]);
	assert.deepEqual(await postings(replacement), [["5400", 1000], ["1000", -1000]]);
	assert.deepEqual((await su.query("select reverses from journal_entry where id = $1", [reversal])).rows, [{ reverses: wrong }]);
	assert.deepEqual(await balances(b.entity), { "1000": -1000, "5300": 0, "5400": 1000 });
	await assert.rejects(correctEntry(db, b.ctx, wrong, right, decision), { code: "23505" });
	await assert.rejects(db.query("update posting set amount_cents = 1 where entry = $1", [wrong]), { code: "42501" });
	await assert.rejects(db.query("delete from journal_entry where id = $1", [wrong]), { code: "42501" });
});

test("only an eligible role approves a correction, and the database refuses a reversal without its approval", async () => {
	const b = await books();
	const db = await connect();
	const wrong = await postEntry(db, b.ctx, draft("2026-11-03", "5300", 1000));
	const right = draft("2026-11-04", "5400", 1000);
	await assert.rejects(approve(b, wrong, right, { approver: b.gm }), { code: "23514", constraint: "eligible_approver" });
	// control refuses an ineligible approval on its own too: seed one with the database's triggers off.
	await su.query("set session_replication_role = replica");
	const ineligible = await approve(b, wrong, right, { approver: b.gm }).finally(() => su.query("set session_replication_role = origin"));
	await assert.rejects(correctEntry(db, b.ctx, wrong, right, ineligible), Refused);
	const expired = await approve(b, wrong, right);
	await su.query("update decision set expires_at = now() - interval '1 second' where id = $1", [expired]);
	await assert.rejects(correctEntry(db, b.ctx, wrong, right, expired), Refused);
	// control skipping its own check: a reversing entry whose event names no decision or an expired one, a valid
	// decision used on another entry, or one posted by a role other than its requester.
	const other = await postEntry(db, b.ctx, draft("2026-11-03", "5300", 500));
	const valid = await approve(b, wrong, right);
	const sneak = (decision: string | null, reverses: JournalEntryId, poster: string) =>
		db.query(
			`with e as (select (append_event($1, 'journal.posted', $2, null, $3, jsonb_build_object('decision', $5::text), $4)).id)
			insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo, reverses) select $6, $2, '2026-11-04', '2026-11', e.id, $3, 'sneaky', $7 from e`,
			[newId("event"), b.entity, b.policy, poster, decision, newId("journal_entry"), reverses],
		);
	for (const [decision, reverses, poster] of [[null, wrong, b.controller], [expired, wrong, b.controller], [valid, other, b.controller], [valid, wrong, b.gm]] as const) {
		await db.query("begin");
		await assert.rejects(sneak(decision, reverses, poster), { code: "23514", constraint: "reviewed_correction" }, `${decision} ${reverses} ${poster}`).finally(() => db.query("rollback"));
	}
	await db.query("begin");
	await sneak(valid, wrong, b.controller).finally(() => db.query("rollback"));
	assert.equal(await entries(b.entity), 2);
});

test("a correction cannot reverse another entity's entry", async () => {
	const [b, c] = [await books(), await books()];
	const db = await connect();
	const theirs = await postEntry(db, b.ctx, draft("2026-11-03", "5300", 1000));
	const right = draft("2026-11-04", "5400", 1000);
	await assert.rejects(correctEntry(db, c.ctx, theirs, right, await approve(c, theirs, right)), Refused);
	assert.equal(await entries(c.entity), 0);
	assert.equal((await su.query("select from journal_entry where reverses = $1", [theirs])).rowCount, 0);
	assert.deepEqual(await postings(theirs), [["5300", 1000], ["1000", -1000]]);
});

test("a settled reservation whose task names no business matches its own entity's line through reservation.business, and no other entity's", async () => {
	const [b, c] = [await books(), await books()];
	const db = await connect();
	const loose = newId("task");
	await su.query("insert into task (id, business, task_type, owner_role, deadline) select $1, null, task_type, owner_role, deadline from task where id = $2", [loose, b.task]);
	const ours = await settledPurchase({ ...b, task: loose }, 4300, { merchant: "Example Hosting" });
	const [line] = statement("2026-11-05,EXAMPLE HOSTING,-43.00,Posted\n");
	assert.ok(line);
	assert.deepEqual(await importStatement(db, c.ctx, [line], AS_OF, c.owner), { matched: 0, suspense: 1, duplicates: 0 });
	assert.deepEqual(await importStatement(db, b.ctx, [line], AS_OF, b.owner), { matched: 1, suspense: 0, duplicates: 0 });
	const taken = await su.query("select entity, reservation from statement_line where reservation is not null and entity in ($1, $2)", [b.entity, c.entity]);
	assert.deepEqual(taken.rows, [{ entity: b.entity, reservation: ours }]);
	const purchase = await su.query("select p.business from posting p join statement_line s on s.entry = p.entry where s.reservation = $1 and p.account = '5400'", [ours]);
	assert.deepEqual(purchase.rows, [{ business: b.business }]);
	assert.deepEqual(await openSuspense(db, b.entity), []);
});

test("PR-09b B4: a company hosting bank line goes to suspense, and the Controller clears it by naming the reservation it covers, which only its own entity's Controller can", async () => {
	const [b, c] = [await books(), await books()];
	const db = await connect();
	await funded(b);
	const company = newId("task");
	await su.query("insert into task (id, business, task_type, owner_role, deadline) select $1, null, task_type, owner_role, deadline from task where id = $2", [company, b.task]);
	// An infra change takes no capability and the executor writes no receipt for it: Azure bills per subscription
	// invoice, not per plan, and no invoice import exists yet.
	const actionRequest = newId("action_request") as ActionRequestId;
	await su.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'ready')", [actionRequest, company, b.gm, randomBytes(32).toString("hex"), { kind: "infra.change", account: "5400", merchant: "Microsoft Azure" }]);
	const reservation = newId("reservation") as ReservationId;
	const o = await treasury(control, b.entity).reserve({ ...ordered, key: `${b.entity}/${reservation}`, reservation, actionRequest, business: null, vendor: "azure" as VendorKey, terms: { ...terms(1300), period: "once" } });
	assert.deepEqual(o, { kind: "applied" });
	assert.deepEqual((await su.query("select business, entity from reservation where id = $1", [reservation])).rows, [{ business: null, entity: b.entity }]);
	const [line] = statement("2026-11-05,MICROSOFT AZURE,-13.00,Posted\n");
	assert.ok(line);
	assert.deepEqual(await importStatement(db, c.ctx, [line], AS_OF, c.owner), { matched: 0, suspense: 1, duplicates: 0 });
	assert.deepEqual(await importStatement(db, b.ctx, [line], AS_OF, b.owner), { matched: 0, suspense: 1, duplicates: 0 });
	const item = line.key as string as SuspenseKey;
	await assert.rejects(clearSuspense(db, c.ctx, item, "5400", "2026-11-06" as IsoDate, reservation), { message: /has no reservation/ });
	await clearSuspense(db, b.ctx, item, "5400", "2026-11-06" as IsoDate, reservation);
	assert.deepEqual(await settlements(b.entity), [{ id: item, reservation, amount: 1300 }]);
	assert.equal(await count("select count(*) as n from receipt where action_request = $1", actionRequest), 0);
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
		const result = await settle(b, res, 4200, async () => importStatement(await connect(), b.ctx, lines, AS_OF, b.owner));
		assert.deepEqual(result, { matched: 1, suspense: 0, duplicates: 0 });
		assert.deepEqual((await su.query("select reservation from statement_line where entity = $1", [b.entity])).rows, [{ reservation: res }]);
	}
});

test("a reservation that changes between the import's read and its lock is matched again from the new state", async () => {
	const b = await books();
	const res = await settledPurchase(b, 4200);
	const lines = statement("2026-11-05,EXAMPLE TOOLS INC,-42.00,Posted\n");
	const result = await settle(b, res, 4300, async () => importStatement(await connect(), b.ctx, lines, AS_OF, b.owner));
	assert.deepEqual(result, { matched: 0, suspense: 1, duplicates: 0 });
	assert.deepEqual((await su.query("select reservation from statement_line where entity = $1", [b.entity])).rows, [{ reservation: null }]);
});

test("G-75: an unmatched $12 card charge opens a suspense item for the Controller, and a charge that matches a settled commitment posts", async () => {
	const b = await books();
	const db = await connect();
	await settledPurchase(b, 2500, { merchant: "Example Hosting", on: "2026-11-06" });
	const lines = statement("2026-11-07,EXAMPLE HOSTING,-25.00,Posted\n2026-11-08,EXAMPLE SAAS,-12.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 1, duplicates: 0 });
	assert.deepEqual(await openSuspense(db, b.entity), [{ item: lines[1]?.key, amount: 1200, owner: b.controller, deadline: DEADLINE }]);
	const opened = await su.query("select payload from event where entity = $1 and type = 'suspense.opened'", [b.entity]);
	assert.deepEqual(Object.keys(opened.rows[0].payload).sort(), ["amount", "at", "deadline", "id", "item", "owner"]);
});

test("G-10: only the item's owner, the Controller, clears a suspense item, and the payment executor cannot", async () => {
	const b = await books();
	const db = await connect();
	const [line] = statement("2026-11-08,EXAMPLE SAAS,-12.00,Posted\n");
	assert.ok(line);
	await importStatement(db, b.ctx, [line], AS_OF, b.owner);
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
	assert.deepEqual(cleared.rows, [{ payload: { id: `${item}/suspense.cleared`, item, at: "2026-11-12T00:00:00.000Z" } }]);
	await assert.rejects(clearSuspense(db, b.ctx, item, "5400", "2026-11-12" as IsoDate), { message: /is not open/ });
});

test("Treasury: the fixture's deposit raises cleared cash through deposit.cleared, the import syncs the feed, and its unknown debit lowers cleared cash through debit.unmatched when the Controller clears it", async () => {
	const b = await books();
	const db = await connect();
	await recordFinancing(db, b.ctx, "equity", 50000 as Cents, "Owner deposit", "2026-11-02" as IsoDate);
	await settledPurchase(b, 4200);
	const lines = fixture();
	await importStatement(db, b.ctx, lines, AS_OF, b.owner);
	const { state } = await treasury(control, b.entity).snapshot(AS_OF);
	assert.deepEqual([state.cleared, state.feedAsOf], [50000, AS_OF]);
	await clearSuspense(db, b.ctx, lines[2]?.key as string as SuspenseKey, "5400", "2026-11-10" as IsoDate);
	assert.equal(await cleared(b.entity), 50000 - 1200);
	const recorded = await su.query<{ type: string; id: string; amount: string }>(
		"select type, payload ->> 'id' as id, payload ->> 'amount' as amount from event where entity = $1 and type in ('deposit.cleared', 'debit.unmatched') order by seq",
		[b.entity],
	);
	assert.deepEqual(recorded.rows, [
		{ type: "deposit.cleared", id: lines[0]?.key, amount: "50000" },
		{ type: "debit.unmatched", id: lines[2]?.key, amount: "1200" },
	]);
});

test("Treasury: a debit records no cash input at import when it matches a settled reservation, when it is ambiguous and when its period is closed", async () => {
	const b = await books();
	const db = await connect();
	await settledPurchase(b, 4200, { on: "2026-10-30" });
	await closePeriod(db, b.ctx, "2026-10");
	await settledPurchase(b, 2500, { merchant: "Example Hosting" });
	await settledPurchase(b, 2500, { merchant: "Example Hosting" });
	await settledPurchase(b, 900, { merchant: "Example Mail" });
	const lines = statement("2026-10-31,EXAMPLE TOOLS INC,-42.00,Posted\n2026-11-05,EXAMPLE HOSTING,-25.00,Posted\n2026-11-05,EXAMPLE MAIL,-9.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 2, duplicates: 0 });
	assert.equal(await cleared(b.entity), 0);
	assert.deepEqual(await inputs(b.entity), { "feed.synced": 1, "suspense.opened": 2 });
});

test("G-10: an unmatched debit blocks new reservations and rechecks with open_suspense until the Controller clears it, and both pass after the clear", async () => {
	const b = await books();
	const db = await connect();
	await recordFinancing(db, b.ctx, "equity", 50000 as Cents, "Owner deposit", "2026-11-02" as IsoDate);
	assert.deepEqual(await importStatement(db, b.ctx, statement("2026-11-02,OWNER DEPOSIT,500.00,Posted\n"), AS_OF, b.owner), { matched: 1, suspense: 0, duplicates: 0 });
	const signed = await purchase(b, "signed");
	assert.deepEqual(await signed(), { kind: "applied" });
	const res = (await su.query("select id from reservation where business = $1", [b.business])).rows[0].id as ReservationId;
	const [unknown] = statement("2026-11-09,UNKNOWN VENDOR 0142,-12.00,Posted\n");
	assert.ok(unknown);
	assert.deepEqual(await importStatement(db, b.ctx, [unknown], AS_OF, b.owner), { matched: 0, suspense: 1, duplicates: 0 });
	const t = treasury(control, b.entity);
	const at = "2026-11-10T13:00:00.000Z" as Instant;
	assert.deepEqual([await (await purchase(b, "blocked"))(), await t.recheck(res, at)], [{ kind: "rejected", reason: "open_suspense" }, "open_suspense"]);
	await clearSuspense(db, b.ctx, unknown.key as string as SuspenseKey, "5400", "2026-11-10" as IsoDate);
	assert.deepEqual([await (await purchase(b, "after-clear"))(), await t.recheck(res, at)], [{ kind: "applied" }, "ok"]);
	assert.equal(await cleared(b.entity), 50000 - 1200);
});

test("Lock order: in 20 runs, an import and a treasury reservation that reach the held chain heads in either order get no 40P01", async () => {
	for (let run = 0; run < 20; run++) {
		const b = await books();
		const t = treasury(control, b.entity);
		for (const e of [
			{ type: "feed.synced", id: "feed" as EventKey, at: AS_OF },
			{ type: "deposit.cleared", id: "deposit" as EventKey, amount: 50000, at: AS_OF },
		] as const)
			assert.deepEqual(await t.post(e), { kind: "applied" });
		const db = await connect();
		const reserving = await purchase(b, "race");
		const importing = () => importStatement(db, b.ctx, statement("2026-11-09,UNKNOWN VENDOR 0142,-12.00,Posted\n"), AS_OF, b.owner);
		// The first caller queues on the heads, then the second takes whatever it takes before them.
		const treasuryFirst = run % 2 === 0;
		await su.query("begin");
		await su.query("select from chain_head for update");
		const first = treasuryFirst ? reserving() : importing();
		await sleep(100);
		const second = treasuryFirst ? importing() : reserving();
		await sleep(100);
		await su.query("rollback");
		const [reserved, imported] = treasuryFirst ? await Promise.all([first, second]) : (await Promise.all([second, first]));
		assert.deepEqual(imported, { matched: 0, suspense: 1, duplicates: 0 });
		assert.deepEqual(reserved, treasuryFirst ? { kind: "applied" } : { kind: "rejected", reason: "open_suspense" });
	}
});

// Fresh $500 of cleared cash and a fresh feed, recorded through treasury before any statement.
async function funded(b: Books) {
	const t = treasury(control, b.entity);
	const at = "2026-11-03T12:00:00.000Z" as Instant;
	assert.deepEqual(await t.post({ type: "feed.synced", id: `${b.entity}/feed` as EventKey, at }), { kind: "applied" });
	assert.deepEqual(await t.post({ type: "deposit.cleared", id: `${b.entity}/deposit` as EventKey, amount: 50000, at }), { kind: "applied" });
}
// A request that names its ledger account and merchant, and the vendor's receipt for it on the day it paid.
async function request(b: Books, merchant: string, on: string): Promise<ActionRequestId> {
	const [req, cap, rcp] = [newId("action_request") as ActionRequestId, newId("capability"), newId("receipt")];
	await su.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [req, b.task, b.gm, randomBytes(32).toString("hex"), { kind: "purchase", account: "5400", merchant }]);
	await su.query("insert into capability (id, action_request, nonce, expires_at, payload, signature) values ($1, $2, $1, now() + interval '10 minutes', '{}', 'fixture')", [cap, req]);
	await su.query("insert into receipt (id, action_request, capability, result, recorded_at) values ($1, $2, $3, '{}', $4)", [rcp, req, cap, `${on}T12:00:00Z`]);
	return req;
}
const terms = (unit_cents: number) => ({ unit_cents, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 });
const ordered = { ceilings: [], approver: "owner" as const, category: "tools" as const, at: "2026-11-03T13:00:00.000Z" as Instant };
// A one-off purchase reserved through treasury and paid on `on`, still open until its bank line settles it.
async function reservedPurchase(b: Books, amount: number, { merchant = "Example Tools", on = "2026-11-04" } = {}): Promise<ReservationId> {
	const reservation = newId("reservation") as ReservationId;
	const actionRequest = await request(b, merchant, on);
	const o = await treasury(control, b.entity).reserve({ ...ordered, key: `${b.entity}/${reservation}`, reservation, actionRequest, business: b.business, vendor: merchant as VendorKey, terms: { ...terms(amount), period: "once" } });
	assert.deepEqual(o, { kind: "applied" });
	return reservation;
}
const settlements = async (entity: string) =>
	(await su.query("select payload ->> 'id' as id, payload ->> 'reservation' as reservation, (payload ->> 'amount')::int as amount from event where entity = $1 and type = 'reservation.settled' order by seq", [entity])).rows;

test("Treasury: a bank line for an open reservation settles it once, with the line's key as the settlement's id, and lowers cleared cash once", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const res = await reservedPurchase(b, 1000);
	const lines = statement("2026-11-05,EXAMPLE TOOLS INC,-10.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 0, duplicates: 1 });
	assert.deepEqual(await settlements(b.entity), [{ id: lines[0]?.key, reservation: res, amount: 1000 }]);
	assert.deepEqual((await su.query("select reservation from statement_line where entity = $1", [b.entity])).rows, [{ reservation: res }]);
	assert.deepEqual([await cleared(b.entity), await openSuspense(db, b.entity)], [50000 - 1000, []]);
});

test("L163: a charge for a purchase the owner makes by hand settles it, before the owner's answer or after it, and a withdrawn one's goes to suspense", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	// One the owner is asked for on 3 November, and answers on `answered`, if at all.
	const byHand = async (merchant: string, amount: number, end: { answered?: string; withdrawn?: true } = {}) => {
		const [reservation, actionRequest, ox] = [newId("reservation") as ReservationId, newId("action_request") as ActionRequestId, newId("owner_exception")];
		await su.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [actionRequest, b.task, b.gm, randomBytes(32).toString("hex"), { kind: "purchase", account: "5400", merchant }]);
		assert.deepEqual(await treasury(control, b.entity).reserve({ ...ordered, key: `${b.entity}/${reservation}`, reservation, actionRequest, business: b.business, vendor: merchant as VendorKey, terms: { ...terms(amount), period: "once" } }), { kind: "applied" });
		await su.query("insert into owner_exception (id, business, deadline, act, cleared_at) values ($1, $2, '2026-11-10', 'Buy it', $3)", [ox, b.business, end.withdrawn || end.answered ? "2026-11-09T12:00:00Z" : null]);
		const event = async (type: string, payload: object, at: string) => {
			const id = newId("event");
			await control.query("select append_event($1, $2, $3, $4, $5, $6)", [id, type, b.entity, b.business, b.ctx.policyVersion, payload]);
			await su.query("set session_replication_role = replica");
			await su.query("update event set at = $2 where id = $1", [id, at]).finally(() => su.query("set session_replication_role = origin"));
		};
		await event("owner.exception_opened", { owner_exception: ox, action_request: actionRequest, by_hand: actionRequest }, "2026-11-03T12:00:00Z");
		if (end.answered) await event("action.transitioned", { action_request: actionRequest, from: "ready", to: "succeeded", trigger: "owner_did" }, end.answered);
		return reservation;
	};
	const open = await byHand("Early Tools", 1000);
	const answered = await byHand("Later Tools", 1100, { answered: "2026-11-09T12:00:00Z" });
	await byHand("Withdrawn Tools", 1200, { withdrawn: true });
	const lines = statement("2026-11-05,EARLY TOOLS,-10.00,Posted\n2026-11-05,LATER TOOLS,-11.00,Posted\n2026-11-05,WITHDRAWN TOOLS,-12.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 2, suspense: 1, duplicates: 0 });
	assert.deepEqual((await settlements(b.entity)).map((x) => x.reservation).sort(), [open, answered].sort());
	assert.deepEqual((await openSuspense(db, b.entity)).map((x) => Math.abs(x.amount)), [1200]);
});

test("Treasury: a subscription's posted charge settles its first open month through the monthly path, keyed by the bank line", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const subscription = newId("subscription") as SubscriptionId;
	const actionRequest = await request(b, "Example Hosting", "2026-11-04");
	const started = await treasury(control, b.entity).subscribe({ ...ordered, key: `${b.entity}/subscribe`, subscription, owner: b.gm as RoleId, actionRequest, business: b.business, vendor: "example-hosting" as VendorKey, terms: { ...terms(1000), period: "month" } });
	assert.deepEqual(started, { kind: "applied" });
	const lines = statement("2026-11-04,EXAMPLE HOSTING,-10.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 0, duplicates: 0 });
	const months = (await su.query("select id, month, state from reservation where subscription = $1 order by month", [subscription])).rows;
	assert.deepEqual(months.map((m) => [m.month, m.state]), [[1, "settled"], [2, "open"], [3, "open"], [4, "open"]]);
	assert.deepEqual((await su.query("select payload ->> 'id' as id from event where entity = $1 and type = 'subscription.renewed'", [b.entity])).rows, [{ id: lines[0]?.key }]);
	assert.deepEqual((await su.query("select reservation from statement_line where entity = $1", [b.entity])).rows, [{ reservation: months[0].id }]);
	assert.equal(await cleared(b.entity), 50000 - 1000);
});

// A subscription's forward months, and the treasury inputs treasury rejected, by id.
const months = async (subscription: SubscriptionId) => (await su.query("select month, state from reservation where subscription = $1 order by month", [subscription])).rows.map((m) => `${m.month}:${m.state}`);
const rejections = async (entity: string) =>
	(await su.query("select payload ->> 'id' as id, payload ->> 'input' as input, payload ->> 'reason' as reason from event where entity = $1 and type = 'treasury.rejected' order by seq", [entity])).rows;

test("Treasury: a charge whose forward month treasury rejects records treasury.rejected, and the month is reserved once, when the import's feed sync or the Controller's clearing clears the blocker", async () => {
	for (const blocker of ["open_suspense", "stale_feed"] as const) {
		const b = await books();
		const db = await connect();
		await funded(b);
		const subscription = newId("subscription") as SubscriptionId;
		// A stale feed: the charge posts a week after the last sync. Open suspense: an unknown debit comes first.
		const day = blocker === "stale_feed" ? "2026-11-10" : "2026-11-04";
		const actionRequest = await request(b, "Example Hosting", day);
		assert.deepEqual(await treasury(control, b.entity).subscribe({ ...ordered, key: `${b.entity}/subscribe`, subscription, owner: b.gm as RoleId, actionRequest, business: b.business, vendor: "example-hosting" as VendorKey, terms: { ...terms(1000), period: "month" } }), { kind: "applied" });
		const lines = statement(`${blocker === "open_suspense" ? `${day},UNKNOWN VENDOR 0142,-12.00,Posted\n` : ""}${day},EXAMPLE HOSTING,-10.00,Posted\n`);
		const charge = lines.at(-1)?.key;
		const unknown = blocker === "open_suspense" ? (lines[0]?.key as string as SuspenseKey) : null;
		const imported = await importStatement(db, b.ctx, lines, AS_OF, b.owner);
		assert.deepEqual(imported, { matched: 1, suspense: unknown ? 1 : 0, duplicates: 0 });
		const rejectedForward = { id: `${charge}/4`, input: "reservation.requested", reason: blocker };
		if (unknown) {
			// The feed sync tries again and is still blocked, so it records its own rejection.
			assert.deepEqual(await rejections(b.entity), [rejectedForward, { id: `feed.synced/${AS_OF}/${subscription}/4`, input: "reservation.requested", reason: "open_suspense" }]);
			assert.deepEqual(await months(subscription), ["1:settled", "2:open", "3:open"]);
			await clearSuspense(db, b.ctx, unknown, "5400", "2026-11-10" as IsoDate);
		} else assert.deepEqual(await rejections(b.entity), [rejectedForward]);
		assert.deepEqual(await months(subscription), ["1:settled", "2:open", "3:open", "4:open"]);
		const recorded = await events(b.entity);
		assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 0, duplicates: lines.length });
		if (unknown) await assert.rejects(clearSuspense(db, b.ctx, unknown, "5400", "2026-11-10" as IsoDate), { message: /is not open/ });
		assert.deepEqual([await months(subscription), await events(b.entity)], [["1:settled", "2:open", "3:open", "4:open"], recorded]);
		const { state } = await treasury(control, b.entity).snapshot(AS_OF);
		assert.deepEqual([state.envelopes.tools, state.cleared], [2000, 50000 - 1000 - (unknown ? 1200 : 0)]);
	}
});

test("Treasury: an older export imported after a newer one leaves the feed time where it was, so spending stays open", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	await settledPurchase(b, 1000);
	const lines = statement("2026-11-05,EXAMPLE TOOLS INC,-10.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 0, duplicates: 0 });
	const recorded = await events(b.entity);
	// The same period, exported earlier that week, imported late as a backfill.
	assert.deepEqual(await importStatement(db, b.ctx, lines, "2026-11-05T18:00:00.000Z" as Instant, b.owner), { matched: 0, suspense: 0, duplicates: 1 });
	assert.deepEqual([(await treasury(control, b.entity).snapshot(AS_OF)).state.feedAsOf, await events(b.entity)], [AS_OF, recorded]);
	assert.deepEqual(await (await purchase(b, "after-backfill"))(), { kind: "applied" });
});

test("Treasury: an older export imported after a newer one retries no renewal, so no month or rejection is dated at the old export time", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const subscription = newId("subscription") as SubscriptionId;
	const actionRequest = await request(b, "Example Hosting", "2026-11-04");
	assert.deepEqual(await treasury(control, b.entity).subscribe({ ...ordered, key: `${b.entity}/subscribe`, subscription, owner: b.gm as RoleId, actionRequest, business: b.business, vendor: "example-hosting" as VendorKey, terms: { ...terms(1000), period: "month" } }), { kind: "applied" });
	// An unknown debit keeps suspense open, so month 4 stays unreserved after the newer import.
	const lines = statement("2026-11-04,UNKNOWN VENDOR 0142,-12.00,Posted\n2026-11-04,EXAMPLE HOSTING,-10.00,Posted\n");
	await importStatement(db, b.ctx, lines, AS_OF, b.owner);
	const before = [await months(subscription), await rejections(b.entity), await events(b.entity)];
	assert.deepEqual(before[0], ["1:settled", "2:open", "3:open"]);
	const older = "2026-11-05T18:00:00.000Z" as Instant;
	assert.deepEqual(await importStatement(db, b.ctx, lines, older, b.owner), { matched: 0, suspense: 0, duplicates: 2 });
	assert.deepEqual([await months(subscription), await rejections(b.entity), await events(b.entity)], before);
	assert.equal(await count(`select count(*) as n from event where entity = $1 and payload ->> 'id' like 'feed.synced/${older}%'`, b.entity), 0);
	// The clearing retries it, under its own key.
	await clearSuspense(db, b.ctx, lines[0]?.key as string as SuspenseKey, "5400", "2026-11-10" as IsoDate);
	assert.deepEqual(await months(subscription), ["1:settled", "2:open", "3:open", "4:open"]);
});

test("Treasury: a subscription whose open months were all released gets no new month when a blocker clears", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const subscription = newId("subscription") as SubscriptionId;
	const actionRequest = await request(b, "Example Hosting", "2026-11-04");
	assert.deepEqual(await treasury(control, b.entity).subscribe({ ...ordered, key: `${b.entity}/subscribe`, subscription, owner: b.gm as RoleId, actionRequest, business: b.business, vendor: "example-hosting" as VendorKey, terms: { ...terms(1000), period: "month" } }), { kind: "applied" });
	const lines = statement("2026-11-04,UNKNOWN VENDOR 0142,-12.00,Posted\n2026-11-04,EXAMPLE HOSTING,-10.00,Posted\n");
	await importStatement(db, b.ctx, lines, AS_OF, b.owner);
	assert.deepEqual(await months(subscription), ["1:settled", "2:open", "3:open"]);
	const t = treasury(control, b.entity);
	for (const { id } of (await su.query("select id from reservation where subscription = $1 and state = 'open'", [subscription])).rows)
		assert.deepEqual(await t.release({ key: `cancel/${id}`, reservation: id, at: AS_OF }), { kind: "applied" });
	await clearSuspense(db, b.ctx, lines[0]?.key as string as SuspenseKey, "5400", "2026-11-10" as IsoDate);
	assert.deepEqual(await months(subscription), ["1:settled", "2:released", "3:released"]);
});

test("Treasury: a debit the Controller names as a settled reservation's charge records no cash input, one named as an open reservation's charge settles it with the line's key, and no later line takes either reservation", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const done = await reservedPurchase(b, 1000, { merchant: "Amazon Web Services" });
	assert.deepEqual(await treasury(control, b.entity).settle({ key: "receipt-1", reservation: done, amount: 1000, at: "2026-11-04T12:00:00.000Z" as Instant }), { kind: "applied" });
	const open = await reservedPurchase(b, 700, { merchant: "Example Mail" });
	const lines = statement("2026-11-05,AWS EMEA,-10.00,Posted\n2026-11-05,EXMPL MAIL,-7.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 2, duplicates: 0 });
	assert.equal(await cleared(b.entity), 50000 - 1000);
	const [aws, mail] = lines.map((l) => l.key as string as SuspenseKey);
	assert.ok(aws && mail);
	await clearSuspense(db, b.ctx, aws, "5400", "2026-11-06" as IsoDate, done);
	await clearSuspense(db, b.ctx, mail, "5400", "2026-11-06" as IsoDate, open);
	assert.equal(await cleared(b.entity), 50000 - 1000 - 700);
	assert.deepEqual(await settlements(b.entity), [{ id: "receipt-1", reservation: done, amount: 1000 }, { id: mail, reservation: open, amount: 700 }]);
	assert.equal(await count("select count(*) as n from event where entity = $1 and type = 'debit.unmatched'", b.entity), 0);
	const later = statement("2026-11-06,AMAZON WEB SERVICES,-10.00,Posted\n2026-11-06,EXAMPLE MAIL,-7.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, later, AS_OF, b.owner), { matched: 0, suspense: 2, duplicates: 0 });
	await assert.rejects(clearSuspense(db, b.ctx, later[0]?.key as string as SuspenseKey, "5400", "2026-11-07" as IsoDate, done), { reason: "reservation_already_matched" });
	assert.equal(await cleared(b.entity), 50000 - 1000 - 700);
});

test("Treasury: the Controller names a settled reservation whose bank line differs, and only the difference is a cash input: a higher line lowers cleared cash by it, and a lower line raises it", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const t = treasury(control, b.entity);
	const fee = await reservedPurchase(b, 1000, { merchant: "Amazon Web Services" });
	const fx = await reservedPurchase(b, 2000, { merchant: "Example Hosting" });
	for (const [res, amount] of [[fee, 1000], [fx, 2000]] as const) assert.deepEqual(await t.settle({ key: `receipt/${res}`, reservation: res, amount, at: "2026-11-04T12:00:00.000Z" as Instant }), { kind: "applied" });
	// The bank adds a 50-cent fee to one, and charges 100 cents less at its exchange rate for the other.
	const lines = statement("2026-11-05,AWS EMEA,-10.50,Posted\n2026-11-05,EXAMPLE HOSTING,-19.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 2, duplicates: 0 });
	assert.equal(await cleared(b.entity), 50000 - 3000);
	const [high, low] = lines.map((l) => l.key as string as SuspenseKey);
	assert.ok(high && low);
	await clearSuspense(db, b.ctx, high, "5400", "2026-11-06" as IsoDate, fee);
	await clearSuspense(db, b.ctx, low, "5400", "2026-11-06" as IsoDate, fx);
	assert.equal(await cleared(b.entity), 50000 - 1050 - 1900, "cleared cash fell by what left the bank");
	const diffs = await su.query("select type, payload ->> 'id' as id, (payload ->> 'amount')::int as amount from event where entity = $1 and type in ('debit.unmatched', 'deposit.cleared') and payload ->> 'id' <> $2 order by seq", [b.entity, `${b.entity}/deposit`]);
	assert.deepEqual(diffs.rows, [{ type: "debit.unmatched", id: high, amount: 50 }, { type: "deposit.cleared", id: low, amount: 100 }]);
	assert.deepEqual(await settlements(b.entity), [{ id: `receipt/${fee}`, reservation: fee, amount: 1000 }, { id: `receipt/${fx}`, reservation: fx, amount: 2000 }], "no settlement changes");
	// Each reservation took its line: a later line naming either is refused.
	const later = statement("2026-11-06,AWS EMEA,-10.50,Posted\n");
	await importStatement(db, b.ctx, later, AS_OF, b.owner);
	await assert.rejects(clearSuspense(db, b.ctx, later[0]?.key as string as SuspenseKey, "5400", "2026-11-07" as IsoDate, fee), { reason: "reservation_already_matched" });
	assert.equal(await cleared(b.entity), 50000 - 1050 - 1900);
});

test("Treasury: naming a reservation another bank line already took is refused as already matched, whether an import matched it or a clearing named it at the same moment", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const t = treasury(control, b.entity);
	const matched = await reservedPurchase(b, 1000, { merchant: "Amazon Web Services" });
	const named = await reservedPurchase(b, 2000, { merchant: "Example Hosting" });
	for (const [res, amount] of [[matched, 1000], [named, 2000]] as const) assert.deepEqual(await t.settle({ key: `receipt/${res}`, reservation: res, amount, at: "2026-11-04T12:00:00.000Z" as Instant }), { kind: "applied" });
	const lines = statement("2026-11-05,AMAZON WEB SERVICES,-10.00,Posted\n2026-11-05,AWS EMEA,-10.00,Posted\n2026-11-05,EXAMPLE HOSTING,-20.50,Posted\n2026-11-05,EXAMPLE HOSTING FEE,-20.20,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 1, suspense: 3, duplicates: 0 });
	const [, second, x, y] = lines.map((l) => l.key as string as SuspenseKey);
	assert.ok(second && x && y);
	await assert.rejects(clearSuspense(db, b.ctx, second, "5400", "2026-11-06" as IsoDate, matched), { reason: "reservation_already_matched", message: /already matched/ });
	const out = await Promise.allSettled([x, y].map(async (item) => clearSuspense(await connect(), b.ctx, item, "5400", "2026-11-06" as IsoDate, named)));
	assert.deepEqual(
		out.map((o) => (o.status === "fulfilled" ? "cleared" : (o.reason as Refused).reason)).sort(),
		["cleared", "reservation_already_matched"],
	);
	assert.equal(await cleared(b.entity), 50000 - 1000 - 2000 - (out[0]?.status === "fulfilled" ? 50 : 20));
});

test("Treasury: an unmatched credit the Controller clears to a liability leaves cleared cash unchanged, and one cleared to revenue or owner financing raises it", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const lines = statement("2026-11-05,MISDIRECTED WIRE,1000.00,Posted\n2026-11-05,CUSTOMER PAYMENT,20.00,Posted\n2026-11-05,OWNER TOP UP,30.00,Posted\n2026-11-05,PREPAID PLAN,40.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 4, duplicates: 0 });
	const [wire, sale, top, prepaid] = lines.map((l) => l.key as string as SuspenseKey);
	assert.ok(wire && sale && top && prepaid);
	assert.equal(await cleared(b.entity), 50000);
	// The first and the last liability in the chart: accounts payable and deferred revenue.
	await clearSuspense(db, b.ctx, wire, "2000", "2026-11-06" as IsoDate);
	await clearSuspense(db, b.ctx, prepaid, "2300", "2026-11-06" as IsoDate);
	assert.equal(await cleared(b.entity), 50000);
	await clearSuspense(db, b.ctx, sale, "4000", "2026-11-06" as IsoDate);
	assert.equal(await cleared(b.entity), 52000);
	await clearSuspense(db, b.ctx, top, "3000", "2026-11-06" as IsoDate);
	assert.equal(await cleared(b.entity), 55000);
});

test("a clearing that names another entity's reservation, open or settled, is refused and records nothing", async () => {
	const [b, c] = [await books(), await books()];
	const db = await connect();
	await funded(b);
	await funded(c);
	const open = await reservedPurchase(c, 1000, { merchant: "Example Mail" });
	const done = await reservedPurchase(c, 2000, { merchant: "Example Hosting" });
	assert.deepEqual(await treasury(control, c.entity).settle({ key: "receipt-c", reservation: done, amount: 2000, at: "2026-11-04T12:00:00.000Z" as Instant }), { kind: "applied" });
	const lines = statement("2026-11-05,MAIL THING,-10.00,Posted\n2026-11-05,HOST THING,-20.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 2, duplicates: 0 });
	const before = [await events(b.entity), await events(c.entity), await cleared(b.entity), await cleared(c.entity)];
	for (const [line, theirs] of [[lines[0], open], [lines[1], done]] as const)
		await assert.rejects(clearSuspense(db, b.ctx, line?.key as string as SuspenseKey, "5400", "2026-11-07" as IsoDate, theirs), { message: /has no reservation/ });
	assert.deepEqual([await events(b.entity), await events(c.entity), await cleared(b.entity), await cleared(c.entity)], before);
	assert.equal((await openSuspense(db, b.entity)).length, 2);
});

test("a clearing is refused, and records nothing, when it names a reservation for a credit or clears a line to cash or suspense", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const done = await reservedPurchase(b, 2000, { merchant: "Example Hosting" });
	assert.deepEqual(await treasury(control, b.entity).settle({ key: "receipt-b", reservation: done, amount: 2000, at: "2026-11-04T12:00:00.000Z" as Instant }), { kind: "applied" });
	const lines = statement("2026-11-05,HOSTING REFUND,20.00,Posted\n2026-11-05,UNKNOWN DEBIT,-10.00,Posted\n");
	assert.deepEqual(await importStatement(db, b.ctx, lines, AS_OF, b.owner), { matched: 0, suspense: 2, duplicates: 0 });
	const [refund, debit] = lines.map((l) => l.key as string as SuspenseKey);
	assert.ok(refund && debit);
	const before = [await events(b.entity), await cleared(b.entity)];
	await assert.rejects(clearSuspense(db, b.ctx, refund, "5400", "2026-11-07" as IsoDate, done), { message: /is a credit/ });
	for (const item of [refund, debit])
		for (const account of ["1000", "1900"] as const) await assert.rejects(clearSuspense(db, b.ctx, item, account, "2026-11-07" as IsoDate), { reason: "cash_or_suspense_account" });
	assert.deepEqual([await events(b.entity), await cleared(b.entity), (await openSuspense(db, b.entity)).length], [...before, 2]);
});

test("G-10: a treasury review waits until suspense is empty, so an unexplained debit never sets the limit basis", async () => {
	const b = await books();
	const db = await connect();
	await funded(b);
	const t = treasury(control, b.entity);
	const [line] = statement("2026-11-05,UNKNOWN WIRE OUT,-300.00,Posted\n");
	assert.ok(line);
	await importStatement(db, b.ctx, [line], AS_OF, b.owner);
	const at = "2026-11-10T12:30:00.000Z" as Instant;
	assert.deepEqual(await t.review({ key: `${b.entity}/review-open`, at }), { kind: "rejected", reason: "open_suspense" });
	await clearSuspense(db, b.ctx, line.key as string as SuspenseKey, "5400", "2026-11-10" as IsoDate);
	assert.deepEqual(await t.review({ key: `${b.entity}/review-cleared`, at }), { kind: "applied" });
	// B is $200 and R its $100 floor, so the basis is $100, and a GM approves at most $5 of a $15 purchase.
	const req = newId("action_request") as ActionRequestId;
	await su.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, '{}', 'approved')", [req, b.task, b.gm, randomBytes(32).toString("hex")]);
	const gm = await t.reserve({ key: `${b.entity}/gm`, reservation: newId("reservation") as ReservationId, actionRequest: req, business: b.business, vendor: "example-vendor" as VendorKey, category: "pilot", ceilings: [], approver: "gm", at, terms: { ...terms(1500), period: "once" } });
	assert.deepEqual([gm, (await t.snapshot(at)).state.limitBasis], [{ kind: "rejected", reason: "exceeds_approver_limit" }, 10000]);
});

test("G-10: every event the import and the clearing record names the Controller as its actor", async () => {
	const b = await books();
	const db = await connect();
	const [line] = statement("2026-11-08,EXAMPLE SAAS,-12.00,Posted\n");
	assert.ok(line);
	await importStatement(db, b.ctx, [line], AS_OF, b.owner);
	await clearSuspense(db, b.ctx, line.key as string as SuspenseKey, "5400", "2026-11-12" as IsoDate);
	const trail = await su.query<{ type: string; actor: string }>("select type, actor from event where entity = $1 order by seq", [b.entity]);
	assert.deepEqual(trail.rows.map((r) => r.type), ["suspense.opened", "journal.posted", "feed.synced", "suspense.cleared", "debit.unmatched", "journal.posted"]);
	assert.deepEqual(new Set(trail.rows.map((r) => r.actor)), new Set([`${b.controller}@office_control`]));
});

test("an import whose export time is after the database clock, or before its last line, is refused and records nothing", async () => {
	const b = await books();
	const db = await connect();
	const lines = statement("2026-11-05,UNKNOWN,-5.00,Posted\n");
	const tomorrow = new Date(Date.now() + 86_400_000).toISOString() as Instant;
	await assert.rejects(importStatement(db, b.ctx, lines, tomorrow, b.owner), Refused);
	await assert.rejects(importStatement(db, b.ctx, lines, "2026-11-04T23:59:59.000Z" as Instant, b.owner), Refused);
	assert.equal(await events(b.entity), 0);
	assert.deepEqual(await importStatement(db, b.ctx, lines, "2026-11-05T00:00:00.000Z" as Instant, b.owner), { matched: 0, suspense: 1, duplicates: 0 });
});

test("Lock order: a treasury input that rolls back to its savepoint leaves the chain heads held until the caller's transaction ends", async () => {
	const b = await books();
	const db = await connect();
	const feed = { type: "feed.synced", id: `${b.entity}/feed` as EventKey, at: AS_OF } as const;
	assert.deepEqual(await treasury(control, b.entity).post(feed), { kind: "applied" });
	await db.query("begin");
	try {
		assert.equal((await within(db, b.entity, b.controller as RoleId).post(feed)).outcome.kind, "duplicate");
		await assert.rejects(su.query("select from chain_head for update nowait"), { code: "55P03" });
	} finally {
		await db.query("rollback");
	}
});

test("Lock order: a renewal with nothing to reserve still holds the chain heads until the caller's transaction ends", async () => {
	const b = await books();
	const db = await connect();
	await db.query("begin");
	try {
		await within(db, b.entity, b.controller as RoleId).renew(`${b.entity}/renew`, AS_OF);
		await assert.rejects(su.query("select from chain_head for update nowait"), { code: "55P03" });
	} finally {
		await db.query("rollback");
	}
});
