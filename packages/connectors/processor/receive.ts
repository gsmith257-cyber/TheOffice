// The executor's side of the processor: it holds the webhook secret, so it verifies each delivery, reads a payout's
// items from the processor, and stores typed rows in processor_event as office_executor. control posts them to the
// ledger (packages/control/ledger/processor.ts). Every call goes through the executor's `call`, which commits its
// provider.called row and checks the owner stop first, and builds it with requestFor. A list's pages continue through
// nextPage, so no URL from Stripe is ever sent as it came.
import { type ConnectorId, newId } from "@theoffice/core/ids.ts";
import type { Call } from "@theoffice/executor/connector.ts";
import type { Answer } from "@theoffice/executor/executor.ts";
import type pg from "pg";
import { CHARGE, checkoutCall, type Offer, PARSED, PROVIDER_ID, pages, TooManyPages } from "./stripe.ts";
import { type ProcessorEvent, parseEvent, verify } from "./webhook.ts";

// One balance transaction a payout paid out: a sale with its fee, a refund with the charge it refunded, or anything
// else, which leaves the payout unexplained until the Controller looks at it.
export type Item = { source: string; type: "sale" | "refund" | "other"; amount_cents: number; fee_cents: number; charge?: string };

export type Receiver = {
	pool: pg.Pool;
	connector: ConnectorId;
	// The webhook endpoint's secret, from the business's vault scope. It stays in memory.
	webhookSecret: string;
	// The entity's payer key, from its vault scope: a sale's payer is the HMAC of its billing email under it (webhook.ts).
	// The executor always gives one (L165); without it, sales store no payer. It stays in memory.
	payerKey?: Buffer;
	// The executor's `call` on this connector.
	call(call: Call): Promise<Answer>;
	environment: "development" | "production";
	// Seconds since the epoch.
	now(): number;
	// The most pages one list may take, so a provider that never ends a list cannot keep the executor reading.
	maxPages?: number;
};

const SALE = new Set(["charge", "payment"]);
const REFUND = new Set(["refund", "payment_refund"]);

// A call the executor refused or whose answer was lost. Nothing is stored, and the delivery answers 503, so Stripe
// delivers it again: after the owner resumes, when the stop refused it.
export class Unsent extends Error {}

async function send(r: Receiver, call: Call): Promise<unknown> {
	const a = await r.call(call);
	if (!a.ok) throw new Unsent(a.reason);
	return a.answer;
}

// Every page of a list operation, each passed to `each` as it arrives.
export const list = (r: Receiver, first: Call, each?: (rows: Record<string, unknown>[]) => Promise<void>): Promise<Record<string, unknown>[]> =>
	pages(PARSED, first, (call) => send(r, call), r.maxPages, each);

// A payout's items: every balance transaction it paid out except the payout itself. A refund's balance transaction
// names the refund, so its charge is read from the refund, and a refund Stripe does not confirm is unexplained.
async function itemsOf(r: Receiver, payout: string): Promise<Item[]> {
	const rows = await list(r, { operation: "balance_transactions", params: {}, query: { payout }, body: null, key: null });
	const items = rows
		.filter((t) => t.type !== "payout")
		.map((t): Item => {
			const [amount, fee] = [Number(t.amount), Number(t.fee)];
			const typed = Number.isSafeInteger(amount) && Number.isSafeInteger(fee) && typeof t.source === "string" && PROVIDER_ID.test(t.source);
			const type = !typed ? "other" : SALE.has(String(t.type)) && amount > 0 ? "sale" : REFUND.has(String(t.type)) && amount < 0 ? "refund" : "other";
			return { source: typed ? String(t.source) : "unknown", type, amount_cents: typed ? Math.abs(amount) : 0, fee_cents: typed ? fee : 0 };
		});
	for (const i of items) {
		if (i.type !== "refund") continue;
		const re = (await send(r, { operation: "refund_of", params: { refund: i.source }, query: {}, body: null, key: null })) as Record<string, unknown> | null;
		if (re?.object === "refund" && re.id === i.source && re.amount === i.amount_cents && typeof re.charge === "string" && CHARGE.test(re.charge)) i.charge = re.charge;
		else i.type = "other";
	}
	return items;
}

export type Received = { status: 200 | 400 | 503; stored: boolean; reason?: string };
// The reason of a payout whose items ran past `maxPages`.
const ITEMS_CUT = "items_truncated";

// One delivery. A bad or stale signature, a live-mode event in development and a malformed body answer 400, and an
// event type the ledger does not need answers 200 with nothing stored. A payout is stored once Stripe has reconciled
// it, with its items, from payout.paid or payout.reconciliation_completed, whichever says so first; before that its
// delivery stores nothing. A payout whose items run past `maxPages` is not stored either, since a partial item list
// is never stored: it records backfill.truncated, once per event and payout, and answers 200, since Stripe's retries
// would only read the same pages again. The payout stays out, so its bank line matches no payout and goes to suspense,
// where the Controller explains it from the cut. A backfill stores it only if its items fit that backfill's
// `maxPages`, such as a larger one, while its event is still in Stripe's events list. A second
// delivery of a stored event or payout stores nothing. A call the executor refused answers 503. The row's entity and
// business come from the connector's own row, never from the delivery.
export async function receive(r: Receiver, header: string, body: string): Promise<Received> {
	const v = verify(r.webhookSecret, header, body, r.now(), r.environment, r.payerKey);
	if (!v.ok) return v.reason === "ignored" || v.reason === "not_usd" ? { status: 200, stored: false, reason: v.reason } : { status: 400, stored: false, reason: v.reason };
	return store(r, v.event);
}

// The event types the ledger needs, which backfill reads from Stripe's events list, payouts first.
const BACKFILLED = ["payout.paid", "payout.reconciliation_completed", "charge.succeeded", "charge.refunded", "charge.dispute.created"] as const;
// How far back Stripe's events list reaches (docs.stripe.com/api/events/list, read 5 December 2026).
export const EVENTS_DAYS = 30;

export type Backfilled = { stored: number; refused: string | null; truncated: string[]; items: string[] };

// The events of the types the ledger needs that Stripe created at or after `since`, in seconds, read from Stripe's
// events list with its `created[gte]` filter through the executor's `call`, each with its provider.called row, and
// stored page by page as their webhooks would have been. Stripe retries a webhook for up to three days, so after a
// longer stop nothing else brings these back. A webhook that arrived already, or arrives late, stores nothing twice:
// both key on Stripe's event id, and a payout on its own id. Each type is read on its own and to the end of its list,
// in whatever order Stripe lists it. Every page holds only events since `since`, so a type with more pages than
// `maxPages` has more events since then than one read takes: it keeps what was read, is named in `truncated`, and
// records backfill.truncated naming the list, a gap since `since`. A payout whose items run past `maxPages` is named
// in `items`, as its delivery records it; the rest of its type is kept. A call the executor refuses stops the
// backfill, which a later run repeats.
export async function backfill(r: Receiver, since = r.now() - EVENTS_DAYS * 86_400): Promise<Backfilled> {
	const out: Backfilled = { stored: 0, refused: null, truncated: [], items: [] };
	const storeAll = async (events: Record<string, unknown>[]) => {
		for (const e of events) {
			const v = parseEvent(e, r.environment, r.payerKey);
			if (!v.ok) continue;
			const got = await store(r, v.event);
			if (got.stored) out.stored++;
			else if (got.reason === ITEMS_CUT && "payout" in v.event) out.items.push(v.event.payout);
		}
	};
	for (const type of BACKFILLED) {
		try {
			await list(r, { operation: "events", params: {}, query: { type, "created[gte]": String(Math.ceil(since)) }, body: null, key: null }, storeAll);
		} catch (err) {
			if (err instanceof Unsent) return { ...out, refused: err.message };
			if (!(err instanceof TooManyPages)) throw err;
			out.truncated.push(type);
			await truncated(r, { list: "events", type, since: new Date(since * 1000).toISOString(), pages: err.pages });
		}
	}
	return out;
}

// backfill.truncated, for the owner and the Controller, under the entity's latest policy. A payout's items cut names
// its event and payout, and is recorded once for them, however often a delivery or a backfill meets it again: the
// check and the append run under the chain heads, so deliveries and backfills at the same moment take turns.
async function truncated(r: Receiver, payload: { list: string } & Record<string, unknown>, once: { event: string; payout: string } | null = null): Promise<void> {
	const cut = { connector: r.connector, ...payload };
	await underChainHeads(r, (c) =>
		c.query(
			`select append_event($1, 'backfill.truncated', b.entity, b.id, (select id from policy_version where entity = b.entity order by version desc limit 1), $3)
			from connector k join business b on b.id = k.business where k.id = $2
			and ($4::jsonb is null or not exists (select from event e where e.type = 'backfill.truncated' and e.entity = b.entity and e.payload @> $4))`,
			[newId("event"), r.connector, cut, once && { connector: r.connector, list: cut.list, ...once }],
		),
	);
}

// One transaction under the chain heads, which every writer of the trail takes in turn.
async function underChainHeads<T>(r: Receiver, body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await r.pool.connect();
	try {
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		const out = await body(c);
		await c.query("commit");
		return out;
	} catch (err) {
		await c.query("rollback");
		throw err;
	} finally {
		c.release();
	}
}

// One typed event, stored once.
async function store(r: Receiver, e: ProcessorEvent): Promise<Received> {
	const payout = "payout" in e ? e : null;
	if (payout && !payout.reconciled) return { status: 200, stored: false, reason: "not_reconciled" };
	if (payout && (await r.pool.query("select from processor_event where connector = $1 and payout = $2", [r.connector, payout.payout])).rowCount) return { status: 200, stored: false };
	let items: Item[] | null = null;
	try {
		if (payout) items = await itemsOf(r, payout.payout);
	} catch (err) {
		if (err instanceof Unsent) return { status: 503, stored: false, reason: err.message };
		if (!(err instanceof TooManyPages) || !payout) throw err;
		const once = { event: e.id, payout: payout.payout };
		await truncated(r, { list: "balance_transactions", type: e.type, ...once, pages: err.pages }, once);
		return { status: 200, stored: false, reason: ITEMS_CUT };
	}
	const sale = e.type === "charge.succeeded" ? e : null;
	const stored = await underChainHeads(r, (c) =>
		c.query(
			`insert into processor_event (connector, id, entity, business, type, charge, payout, amount_cents, country, order_ref, occurred_at, arrival_on, items, offer, customer, payer)
			select k.id, $2, b.entity, b.id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14 from connector k join business b on b.id = k.business where k.id = $1
			on conflict do nothing`,
			[
				r.connector,
				e.id,
				e.type,
				"charge" in e ? e.charge : null,
				payout ? payout.payout : null,
				e.type === "charge.refunded" ? e.refunded_cents : e.amount_cents,
				sale ? sale.country : null,
				sale ? sale.order : null,
				e.at,
				payout ? payout.arrival_on : null,
				items === null ? null : JSON.stringify(items),
				sale ? sale.offer : null,
				sale ? sale.customer : null,
				sale ? sale.payer : null,
			],
		),
	);
	return { status: 200, stored: stored.rowCount === 1 };
}

// A checkout the venture's state refuses, by name: a venture winding down or closed takes no new sale (G-43), so
// its close never waits on a checkout opened after the wind-down began.
export class CheckoutRefused extends Error {
	readonly reason: "venture_winding_down" | "venture_closed";
	constructor(reason: CheckoutRefused["reason"]) {
		super(`stripe: no checkout opens for a venture that is ${reason === "venture_closed" ? "closed" : "winding down"}`);
		this.reason = reason;
	}
}
const CLOSING: Readonly<Record<string, CheckoutRefused["reason"]>> = { winding_down: "venture_winding_down", commercially_closed: "venture_closed", financially_closed: "venture_closed" };

// Hosted checkout for one order: the session's page on Stripe, where the customer pays. Nothing is stored until the
// sale's webhook arrives. Launch-gate passes (G-49, PR-14) decide whether an offer may open one.
export async function openCheckout(r: Receiver, o: Offer): Promise<string> {
	const state = (await r.pool.query("select b.state from connector c join business b on b.id = c.business where c.id = $1", [r.connector])).rows[0]?.state;
	const refused = Object.hasOwn(CLOSING, state) ? CLOSING[state] : undefined;
	if (refused) throw new CheckoutRefused(refused);
	const answer = (await send(r, checkoutCall(o, `checkout/${o.order}`))) as { url?: unknown };
	if (typeof answer.url !== "string" || !answer.url.startsWith("https://checkout.stripe.com/")) throw new Error("stripe: the checkout session has no Stripe-hosted page");
	return answer.url;
}
