// The executor's side of the processor: it holds the webhook secret and the API key, so it verifies each delivery,
// reads a payout's items from the processor, and stores typed rows in processor_event as office_executor. control
// posts them to the ledger (packages/control/ledger/processor.ts). Every read is a manifest operation through
// requestFor, and its pages continue through nextPage, so no URL from Stripe is ever sent as it came.
import type { Manifest } from "@theoffice/core/connector/manifest.ts";
import type { ConnectorId } from "@theoffice/core/ids.ts";
import { type Call, requestFor, type Transport } from "@theoffice/executor/connector.ts";
import type pg from "pg";
import { checkoutCall, nextPage, type Offer } from "./stripe.ts";
import { type ProcessorEvent, verify } from "./webhook.ts";

// One balance transaction a payout paid out: a sale with its fee, a refund, or anything else, which leaves the payout
// unexplained until the Controller looks at it.
export type Item = { source: string; type: "sale" | "refund" | "other"; amount_cents: number; fee_cents: number };

export type Receiver = {
	pool: pg.Pool;
	connector: ConnectorId;
	manifest: Manifest;
	// The API key and the webhook endpoint's secret, from the business's vault scope. They stay in memory.
	credential: string;
	webhookSecret: string;
	transport: Transport;
	environment: "development" | "production";
	// Seconds since the epoch.
	now(): number;
	// The most pages one list may take, so a provider that never ends a list cannot keep the executor reading.
	maxPages?: number;
};

const SOURCE = /^[a-z]{2,4}_[A-Za-z0-9]{1,64}$/;
const SALE = new Set(["charge", "payment"]);
const REFUND = new Set(["refund", "payment_refund"]);

// Every page of a list operation.
export async function list(r: Receiver, first: Call): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	let call: Call | null = first;
	for (let page = 0; call; page++) {
		if (page === (r.maxPages ?? 50)) throw new Error(`stripe: ${first.operation} has more than ${page} pages`);
		const answer = await r.transport.send(requestFor(r.manifest, call, r.credential));
		const data = (answer as { data?: unknown }).data;
		if (!Array.isArray(data)) throw new Error(`stripe: ${first.operation} did not answer with a list`);
		out.push(...(data as Record<string, unknown>[]));
		call = nextPage(r.manifest, call, answer);
	}
	return out;
}

// A payout's items: every balance transaction it paid out except the payout itself.
async function itemsOf(r: Receiver, payout: string): Promise<Item[]> {
	const rows = await list(r, { operation: "balance_transactions", params: {}, query: { payout }, body: null, key: null });
	return rows
		.filter((t) => t.type !== "payout")
		.map((t) => {
			const [amount, fee] = [Number(t.amount), Number(t.fee)];
			const typed = Number.isSafeInteger(amount) && Number.isSafeInteger(fee) && typeof t.source === "string" && SOURCE.test(t.source);
			const type = !typed ? "other" : SALE.has(String(t.type)) && amount > 0 ? "sale" : REFUND.has(String(t.type)) && amount < 0 ? "refund" : "other";
			return { source: typed ? String(t.source) : "unknown", type, amount_cents: typed ? Math.abs(amount) : 0, fee_cents: typed ? fee : 0 };
		});
}

export type Received = { status: 200 | 400; stored: boolean; reason?: string };

// One delivery. A bad or stale signature, a live-mode event in development and a malformed body answer 400, and an
// event type the ledger does not need answers 200 with nothing stored. A second delivery of a stored event stores
// nothing. The row's entity and business come from the connector's own row, never from the delivery.
export async function receive(r: Receiver, header: string, body: string): Promise<Received> {
	const v = verify(r.webhookSecret, header, body, r.now(), r.environment);
	if (!v.ok) return v.reason === "ignored" ? { status: 200, stored: false, reason: v.reason } : { status: 400, stored: false, reason: v.reason };
	const e: ProcessorEvent = v.event;
	const items = e.type === "payout.paid" ? await itemsOf(r, e.payout) : null;
	const c = await r.pool.connect();
	try {
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		const stored = await c.query(
			`insert into processor_event (connector, id, entity, business, type, charge, payout, amount_cents, country, order_ref, occurred_at, arrival_on, items)
			select k.id, $2, b.entity, b.id, $3, $4, $5, $6, $7, $8, $9, $10, $11 from connector k join business b on b.id = k.business where k.id = $1
			on conflict (connector, id) do nothing`,
			[
				r.connector,
				e.id,
				e.type,
				e.type === "payout.paid" ? null : e.charge,
				e.type === "payout.paid" ? e.payout : null,
				e.type === "charge.refunded" ? e.refunded_cents : e.amount_cents,
				e.type === "charge.succeeded" ? e.country : null,
				e.type === "charge.succeeded" ? e.order : null,
				e.at,
				e.type === "payout.paid" ? e.arrival_on : null,
				items === null ? null : JSON.stringify(items),
			],
		);
		await c.query("commit");
		return { status: 200, stored: stored.rowCount === 1 };
	} catch (err) {
		await c.query("rollback");
		throw err;
	} finally {
		c.release();
	}
}

// Hosted checkout for one order: the session's page on Stripe, where the customer pays. Nothing is stored until the
// sale's webhook arrives. Launch-gate passes (G-49, PR-14) decide whether an offer may open one.
export async function openCheckout(r: Receiver, o: Offer): Promise<string> {
	const answer = (await r.transport.send(requestFor(r.manifest, checkoutCall(o, `checkout/${o.order}`), r.credential))) as { url?: unknown };
	if (typeof answer.url !== "string" || !answer.url.startsWith("https://checkout.stripe.com/")) throw new Error("stripe: the checkout session has no Stripe-hosted page");
	return answer.url;
}
