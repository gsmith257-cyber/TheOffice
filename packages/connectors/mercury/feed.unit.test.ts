// The bank feed's read of Mercury (docs/spec/05-treasury.md#bank-feed): only reads leave, only settled transactions
// come back, and the answer's balance is of the same moment as its lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BankTransaction } from "../../core/connector/bank.ts";
import { direct } from "../../executor/infra/send.ts";
import { NoResponse, requestFor } from "../../executor/connector.ts";
import { FakeMercury } from "./fake.ts";
import { centsOf, MERCURY_HOST, MERCURY_SANDBOX_HOST, MercuryError, mercuryFeed, mercuryManifest, mercuryTransport } from "./feed.ts";

const TOKEN = "secret-token:mercury_sandbox_fixture";
const NOW = Date.parse("2026-12-21T18:00:00Z");
const M = mercuryManifest("development");
const world = () => {
	const bank = new FakeMercury(TOKEN);
	const read = mercuryFeed({ send: direct(M, bank, { credential: () => TOKEN, stopped: () => false }), now: () => NOW });
	return { bank, read };
};

test("the feed answers each settled transaction once as cents, with the balance they add up to, and leaves out what has not posted", async () => {
	const { bank, read } = world();
	bank.add("t1", 500_00, "2026-12-01T15:00:00Z", "Example Owner", { bankDescription: "ACH IN EXAMPLE OWNER" });
	bank.add("t2", -19_99, "2026-12-02T15:00:00.500Z", "Example Tools");
	bank.add("t3", -7_00, null, "Pending Vendor");
	bank.add("t4", -3_00, null, "Refused Vendor", { status: "failed" });
	bank.add("t5", 0, "2026-12-03T00:00:00Z", "Card check");
	// Posted, then reversed: it moved the balance, and its return is a transaction of its own.
	bank.add("t6", -10_00, "2026-12-04T00:00:00Z", "Returned Vendor", { status: "reversed" });
	bank.add("t7", 10_00, "2026-12-06T00:00:00Z", "Returned Vendor");
	const r = await read();
	assert.equal(r.balance_cents, 480_01);
	const want: BankTransaction[] = [
		{ id: "t1", posted_at: "2026-12-01T15:00:00.000Z" as never, amount_cents: 500_00, description: "Example Owner ACH IN EXAMPLE OWNER" },
		{ id: "t2", posted_at: "2026-12-02T15:00:00.500Z" as never, amount_cents: -19_99, description: "Example Tools" },
		{ id: "t6", posted_at: "2026-12-04T00:00:00.000Z" as never, amount_cents: -10_00, description: "Returned Vendor" },
		{ id: "t7", posted_at: "2026-12-06T00:00:00.000Z" as never, amount_cents: 10_00, description: "Returned Vendor" },
	];
	assert.deepEqual(r.transactions, want, "no account number, counterparty id or card is among them");
	assert.equal(r.transactions.reduce((n, t) => n + t.amount_cents, 0), r.balance_cents);
	assert.deepEqual([...new Set(bank.received.map((x) => `${x.method} ${x.host}`))], [`GET ${MERCURY_SANDBOX_HOST}`], "every request is a read");
	const q = bank.received[1]!.query;
	assert.deepEqual([q.start, q.end, q.offset], ["2026-01-04", "2026-12-22", "0"], "the whole history, with a day more at each end for any zone's date");
});

test("the feed reads every page, and an account with a second page misses no line", async () => {
	const { bank, read } = world();
	for (let i = 0; i < 1203; i++) bank.add(`t${i}`, 1_00 + i, "2026-12-01T00:00:00Z", "Payer");
	const r = await read();
	assert.equal(r.transactions.length, 1203);
	assert.deepEqual(bank.received.filter((x) => x.path.endsWith("/transactions")).map((x) => x.query.offset), ["0", "1000"]);
});

test("a balance that moves while the pages are read starts the read again, and one that keeps moving is refused", async () => {
	const { bank, read } = world();
	bank.add("t1", 5_00, "2026-12-01T00:00:00Z", "Payer");
	const send = bank.send.bind(bank);
	let moves = 1;
	bank.send = async (r) => {
		const a = await send(r);
		if (r.path.endsWith("/transactions") && moves-- > 0) bank.add(`late${moves}`, 1_00, "2026-12-21T17:59:00Z", "Payer");
		return a;
	};
	const r = await read();
	assert.deepEqual([r.transactions.length, r.balance_cents], [2, 6_00]);
	moves = 99;
	await assert.rejects(read(), /a balance that moved during each of 3 reads/);
});

test("the feed refuses an account it cannot be sure of: none, or a second checking account, where a savings account is not one", async () => {
	const { bank, read } = world();
	const saving = { id: "0b9e4c1a-0000-4000-8000-00000000b002", type: "mercury", status: "active", kind: "savings", createdAt: "2026-02-01T00:00:00Z", currentBalance: 900 };
	bank.others = [saving, { ...saving, kind: "checking", status: "archived" }];
	assert.equal((await read()).balance_cents, 0);
	bank.others = [{ ...saving, kind: "checking" }];
	await assert.rejects(read(), /2 active checking accounts/);
});

test("an answer that is not Mercury's shape is refused, with nothing of it in the message", async () => {
	for (const [field, value, why] of [["amount", 1.005, /not whole cents/], ["amount", "12.00", /not whole cents/], ["postedAt", "soon", /a postedAt that is no time/], ["id", "", /without its id/]] as const) {
		const { bank, read } = world();
		bank.add("t1", 5_00, "2026-12-01T00:00:00Z", "Secret Payer", { [field]: value });
		await assert.rejects(read(), (e: Error) => why.test(e.message) && !e.message.includes("Secret Payer"), `${field} ${String(value)}`);
	}
	const { bank, read } = world();
	bank.add("t1", 5_00, "2026-12-01T00:00:00Z", "Payer");
	bank.add("t1", 5_00, "2026-12-01T00:00:00Z", "Payer");
	await assert.rejects(read(), /one transaction twice/);
	assert.deepEqual([centsOf(0.29), centsOf(-1234567.89), centsOf(-0)], [29, -123456789, 0]);
});

test("G-57: the manifest builds nothing but the two reads, on the sandbox in development and the live host in production", () => {
	assert.deepEqual([mercuryManifest("production").endpoints, M.endpoints], [[MERCURY_HOST], [MERCURY_SANDBOX_HOST]]);
	assert.deepEqual(Object.values(mercuryManifest("production").operations).map((o) => `${o.effect} ${o.method}`), ["read GET", "read GET"]);
	for (const operation of ["send_money", "transactions.create", "cards.create"]) assert.throws(() => requestFor(M, { operation, params: { account: "a" }, query: {}, body: { amount: 1 }, key: "k" }, TOKEN), /is not an operation of the manifest/);
});

test("the transport sends the token as a bearer and once, and an error names the status and path, never the token or Mercury's text", async () => {
	const sent: { url: string; authorization: string | null }[] = [];
	const answer = (status: number, body: string) =>
		mercuryTransport((async (url: string, init: RequestInit) => {
			sent.push({ url, authorization: new Headers(init.headers).get("authorization") });
			return new Response(body, { status });
		}) as unknown as typeof fetch);
	const r = requestFor(M, { operation: "accounts.list", params: {}, query: {}, body: null, key: null }, TOKEN);
	assert.deepEqual(await answer(200, '{"accounts":[]}').send(r), { accounts: [] });
	assert.deepEqual(sent, [{ url: `https://${MERCURY_SANDBOX_HOST}/api/v1/accounts?limit=1000`, authorization: `Bearer ${TOKEN}` }]);
	await assert.rejects(answer(401, `{"errors":{"message":"${TOKEN} is revoked"}}`).send(r), (e: Error) => e instanceof MercuryError && e.status === 401 && e.message === "mercury: 401 to GET /api/v1/accounts");
	assert.equal(sent.length, 2, "an error is not sent again");
	await assert.rejects(mercuryTransport((async () => Promise.reject(new Error(`no route for ${TOKEN}`))) as never).send(r), (e: Error) => e instanceof NoResponse && !e.message.includes(TOKEN));
});
