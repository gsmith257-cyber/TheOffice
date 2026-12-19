// Build plan PR-10, Live: the full test-mode flow against Stripe's sandbox, on a scratch database. A sale through
// hosted checkout, a partial refund to the original charge through authority and the executor, the payout, and the
// payout's bank line, which must match its sales chain and leave processor clearing at zero.
//
//   node packages/connectors/processor/live.ts --fake     the same flow against the fake Stripe, no key needed
//   node packages/connectors/processor/live.ts            against the sandbox; the operator runs it, builders never
//
// Against the sandbox it reads, from the environment only:
//   STRIPE_TEST_KEY        a test-mode restricted or secret key (rk_test_ or sk_test_); a live key is refused
//   STRIPE_WEBHOOK_SECRET  the whsec_ secret `stripe listen --forward-to localhost:$PORT/webhook` prints
//   DATABASE_URL           a Postgres 16 superuser on a throwaway cluster; the script makes and drops its own database
//   PORT                   the webhook port, 4242 by default
//   WAIT_HOURS             how long to wait for each provider event, 120 by default, since test payouts follow the
//                          account's payout schedule
// The sandbox has no bank, so the bank line is the one the payout's amount and arrival date imply, and the script says
// so when it imports it.
//
// The payout carries every balance transaction no earlier payout carried, and this run's database knows only its own
// sale and refund, so the script first checks that every earlier balance transaction of the sandbox was paid out. If
// one was not, it stops at once and says how many: wait for the sandbox's next automatic payout, or use a new sandbox,
// then run it again. --fake-earlier proves that check against the fake.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { Instant } from "@theoffice/core/treasury/keys.ts";
import type { Clock, Transport } from "@theoffice/executor/connector.ts";
import pg from "pg";
import { importStatement } from "../../control/ledger/ledger.ts";
import { postProcessorEvents } from "../../control/ledger/processor.ts";
import type { IsoDate, LineKey } from "../../control/ledger/statement.ts";
import { close, scratch } from "../../control/treasury/fixture.ts";
import { FakeStripe } from "./fake.ts";
import { list, openCheckout } from "./receive.ts";
import { PARSED } from "./stripe.ts";
import { stripeTransport } from "./transport.ts";
import { processorWorld } from "./world.ts";

const fake = process.argv.includes("--fake");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString() as Instant;
const say = (line: string) => console.log(`live: ${line}`);
// A failure once the scratch database exists unwinds through the run's finally, which drops it.
class Fail extends Error {}
function fail(why: string): never {
	throw new Fail(why);
}
// Before the scratch database exists there is nothing to drop.
function exit(why: string): never {
	console.error(`live: FAIL ${why}`);
	process.exit(1);
}

const key = fake ? ["rk", "test", "fake"].join("_") : (process.env.STRIPE_TEST_KEY ?? "");
const secret = fake ? "whsec_fake" : (process.env.STRIPE_WEBHOOK_SECRET ?? "");
if (!/^(sk|rk)_test_/.test(key)) exit("STRIPE_TEST_KEY must be a test-mode key, rk_test_ or sk_test_");
if (!secret.startsWith("whsec_")) exit("STRIPE_WEBHOOK_SECRET must be the whsec_ secret that `stripe listen` prints");
const port = Number(process.env.PORT ?? 4242);
const waitMs = Number(process.env.WAIT_HOURS ?? 120) * 3_600_000;

const stripe = fake ? new FakeStripe(secret, () => Date.now()) : null;
const transport: Transport = stripe ?? stripeTransport();
const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const now = Date.now();
const s = await scratch(`live_${randomBytes(3).toString("hex")}`);
const u = new URL(s.url);
u.username = "office_executor";
const execPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
const w = await processorWorld({ s, execPool, transport, credential: key, webhookSecret: secret, now: () => Math.floor(Date.now() / 1000), clock, at: iso(now), fundedAt: iso(now - DAY), expires: iso(now + 7 * DAY) });
const offerOf = () => ({ refund_window_days: 30, delivered_at: null });

// Webhooks: the fake hands them over; against the sandbox, `stripe listen` forwards them here.
const server = createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", async () => {
		const out = await w.deliver({ header: String(req.headers["stripe-signature"] ?? ""), body: Buffer.concat(chunks).toString("utf8") }).catch((e: Error) => ({ status: 500 as const, stored: false, reason: e.message }));
		say(`webhook ${out.status}${out.stored ? " stored" : ""}${out.reason ? ` ${out.reason}` : ""}`);
		res.writeHead(out.status).end();
	});
});
if (!fake) await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));

async function waitFor(what: string, where: string): Promise<Record<string, unknown>> {
	const until = Date.now() + waitMs;
	for (;;) {
		const r = await s.admin.query(`select *, to_char(arrival_on, 'YYYY-MM-DD') as arrival_day from processor_event where connector = $1 and ${where} order by received_at desc limit 1`, [w.connector]);
		if (r.rows[0]) return r.rows[0];
		if (Date.now() > until) fail(`no ${what} within ${waitMs / 3_600_000} hours`);
		await clock.sleep(2000);
	}
}

// The balance transactions of the sandbox that no payout has carried yet, each read through the executor.
async function unpaid(): Promise<number> {
	const rows = (operation: string, query: Record<string, string> = {}) =>
		list(w.receiver, { operation, params: {}, query, body: null, key: null }).catch((e: Error) => fail(`the executor refused ${operation}: ${e.message}`));
	const carried = new Set<string>();
	for (const p of await rows("payouts")) for (const t of await rows("balance_transactions", { payout: String(p.id) })) carried.add(String(t.id));
	return (await rows("balance_transactions")).filter((t) => t.type !== "payout" && !carried.has(String(t.id))).length;
}

try {
	if (stripe && process.argv.includes("--fake-earlier")) stripe.pay(100);
	const earlier = await unpaid();
	if (earlier) fail(`the sandbox holds ${earlier} balance transactions no payout has carried yet, and this run's payout would carry them: wait for its next automatic payout, or use a new sandbox, then run again`);
	const url = await openCheckout(w.receiver, { order: `ord_live${randomBytes(4).toString("hex")}`, name: "PR-10 sandbox sale", amount_cents: 4900, success_url: "https://example.com/paid", cancel_url: "https://example.com/cancelled" });
	say(`checkout ${url}`);
	if (stripe) await w.deliver(stripe.pay(4900, "US"));
	else say("pay it with card 4242 4242 4242 4242 and a US billing address");
	const sale = await waitFor("charge.succeeded", "type = 'charge.succeeded'");
	await postProcessorEvents(w.db, w.ctx, offerOf, PARSED.disputes!.window_days);
	say(`sale ${sale.charge} ${sale.amount_cents} cents posted, holdbacks ${JSON.stringify((await w.obligations()).map((o) => [o.kind, o.amount]))}`);

	const req = await w.refundRequest(String(sale.charge), 1000);
	if (!req.ok) fail(`refund request refused: ${req.reason}`);
	const out = await w.ex.execute(req.value.cap);
	if (!out.ok || out.value.state !== "succeeded") fail(`refund did not succeed: ${JSON.stringify(out)}`);
	say(`refund of 1000 cents to ${sale.charge} succeeded, recorded as ${out.value.transaction}`);
	if (stripe) await w.deliver(stripe.refundedDelivery(String(sale.charge)));
	await waitFor("charge.refunded", `type = 'charge.refunded' and charge = '${String(sale.charge)}'`);

	if (stripe) await w.deliver(stripe.payout(0));
	else say("waiting for the test account's automatic payout");
	const payout = await waitFor("a reconciled payout", "payout is not null");
	await postProcessorEvents(w.db, w.ctx, offerOf, PARSED.disputes!.window_days);
	// The arrival date as Stripe gave it, read as text, so the machine's time zone never moves it.
	const day = String(payout.arrival_day) as IsoDate;
	const arrival = Date.parse(`${day}T00:00:00Z`);
	if (arrival > Date.now()) await clock.sleep(arrival - Date.now() + 60_000);
	const amount = Number(payout.amount_cents);
	say(`payout ${payout.payout} ${amount} cents arriving ${day}; the sandbox has no bank, so the line is the one the payout implies`);
	const line = { key: randomBytes(32).toString("hex") as LineKey, postedOn: day, amount: amount as never, description: "STRIPE TRANSFER" };
	const imported = await importStatement(w.db, w.ctx, [line], iso(Date.now()), { owner: w.role.controller, deadline: iso(Date.now() + 7 * DAY) });
	const b = await w.balances();
	say(`bank import ${JSON.stringify(imported)}, balances ${JSON.stringify(b)}`);
	if (imported.matched !== 1) fail("the payout's bank line did not match its sales chain");
	if ((b["1100"] ?? 0) !== 0) fail(`processor clearing holds ${b["1100"]} cents after the payout`);
	if (b["4000"] !== -Number(sale.amount_cents) || b["4900"] !== 1000) fail("revenue or refunds do not match the sale and the refund");
	say("PASS: the sale, the refund and the payout reconcile, and processor clearing is zero");
} catch (e) {
	if (!(e instanceof Fail)) throw e;
	console.error(`live: FAIL ${e.message}`);
	process.exitCode = 1;
} finally {
	server.close();
	w.db.release();
	await close(execPool);
	await s.drop();
}
