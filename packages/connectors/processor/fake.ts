// A fake Stripe in test mode, for the processor's tests and for proving live.ts without a sandbox key. It answers the
// manifest's operations as Stripe's API reference describes them, keeps charges, refunds, payouts and balance
// transactions, and signs webhook deliveries with the endpoint secret. It honors idempotency keys on a POST, as Stripe
// does for 24 hours.
import { randomBytes } from "node:crypto";
import { NoResponse, type Request, type Transport, urlOf } from "@theoffice/executor/connector.ts";
import { signature } from "./webhook.ts";

// What the checkout put in the charge besides its order: the offer's digest, the customer id and the billing email.
export type Bought = { offer?: string; customer?: string; email?: string };
type Charge = { id: string; amount: number; refunded: number; country: string; order: string | null; created: number; bought: Bought };
type Refund = { id: string; object: "refund"; amount: number; charge: string; currency: "usd"; status: "succeeded"; metadata: Record<string, string>; created: number };
type Txn = { id: string; object: "balance_transaction"; type: string; amount: number; fee: number; net: number; source: string; payout: string | null; created?: number };

export const fee = (amount: number) => Math.round(amount * 0.029) + 30;

export class FakeStripe implements Transport {
	readonly received: Request[] = [];
	readonly charges: Charge[] = [];
	readonly refunds: Refund[] = [];
	readonly txns: Txn[] = [];
	// Each subscription's status, pause_collection (its behavior, and when collection resumes on its own), items, and
	// when it cancels.
	readonly subscriptions = new Map<string, { status: string; paused: string | null; resumes_at?: number | null; items?: { price: string; quantity: number }[]; cancel_at?: number | null }>();
	// Answers the fake loses: each POST or GET whose path matches is dropped once, after it took effect.
	readonly lose: RegExp[] = [];
	// Subscriptions whose pause Stripe refuses with an error.
	readonly refusing = new Set<string>();
	readonly invoices = new Map<string, string>();
	// Every event Stripe created, newest first, as its events list answers them.
	readonly events: { id: string; type: string; created: number }[] = [];
	// Payouts Stripe has not yet reconciled: their balance transactions list answers only part of what they paid out.
	readonly reconciling = new Set<string>();
	private readonly payouts = new Map<string, Record<string, unknown>>();
	private readonly byKey = new Map<string, unknown>();
	private n = 0;
	// Ids differ between fakes, as Stripe's do between accounts, so two businesses never share a charge id.
	private readonly tag = randomBytes(4).toString("hex");
	// Items per page of a list, which a test lowers to make lists span pages.
	pageSize = 100;
	readonly secret: string;
	private readonly clock: () => number;

	constructor(secret: string, clock: () => number) {
		this.secret = secret;
		this.clock = clock;
	}

	private id(prefix: string): string {
		return `${prefix}_fake${this.tag}${String(++this.n).padStart(8, "0")}`;
	}
	private seconds(): number {
		return Math.floor(this.clock() / 1000);
	}

	// A webhook delivery as Stripe sends it: the raw body and its Stripe-Signature header.
	delivery(type: string, object: Record<string, unknown>, id = this.id("evt")): { header: string; body: string } {
		const t = this.seconds();
		const event = { id, object: "event", type, created: t, livemode: false, data: { object } };
		if (!this.events.some((e) => e.id === id)) this.events.unshift(event);
		const body = JSON.stringify(event);
		return { header: `t=${t},v1=${signature(this.secret, t, body)}`, body };
	}

	// A customer pays at checkout: the charge, its balance transaction, and the charge.succeeded delivery. The charge
	// keeps the order the checkout put in its metadata. A charge made in Stripe's dashboard has none: pass null.
	pay(amount: number, country = "US", order: string | null = `ord_${this.n + 1}`, bought: Bought = {}) {
		const c: Charge = { id: this.id("ch"), amount, refunded: 0, country, order, created: this.seconds(), bought };
		this.charges.push(c);
		this.txns.push({ id: this.id("txn"), object: "balance_transaction", type: "charge", amount, fee: fee(amount), net: amount - fee(amount), source: c.id, payout: null, created: c.created });
		return { charge: c.id, ...this.delivery("charge.succeeded", this.chargeObject(c)) };
	}

	private chargeObject(c: Charge) {
		const { email, ...named } = c.bought;
		return { id: c.id, object: "charge", amount: c.amount, amount_refunded: c.refunded, currency: "usd", paid: true, billing_details: { address: { country: c.country }, ...(email ? { email } : {}) }, metadata: c.order === null ? {} : { order: c.order, ...named } };
	}

	// The customer's bank disputes the charge: Stripe's charge.dispute.created delivery, with the disputed amount.
	dispute(charge: string, amount: number) {
		if (!this.charges.some((x) => x.id === charge)) throw new Error(`no charge ${charge}`);
		return this.delivery("charge.dispute.created", { id: this.id("du"), object: "dispute", amount, charge, currency: "usd", reason: "fraudulent", status: "needs_response" });
	}

	private sourceObject(id: string): unknown {
		const c = this.charges.find((x) => x.id === id);
		return c ? this.chargeObject(c) : (this.refunds.find((x) => x.id === id) ?? this.payouts.get(id) ?? id);
	}

	refundedDelivery(charge: string) {
		const c = this.charges.find((x) => x.id === charge);
		if (!c) throw new Error(`no charge ${charge}`);
		return this.delivery("charge.refunded", this.chargeObject(c));
	}

	// An automatic payout of everything not yet paid out, arriving `days` later. Stripe reconciles an automatic payout
	// on its own time: until then its balance transactions are incomplete, and payout.reconciliation_completed says when
	// they are not.
	payout(days = 2, reconciled = true) {
		const open = this.txns.filter((t) => t.payout === null && t.type !== "payout");
		const amount = open.reduce((s, t) => s + t.net, 0);
		const id = this.id("po");
		for (const t of open) t.payout = id;
		this.txns.push({ id: this.id("txn"), object: "balance_transaction", type: "payout", amount: -amount, fee: 0, net: -amount, source: id, payout: id, created: this.seconds() });
		const arrival = Math.floor(this.clock() / 86_400_000 + days) * 86_400;
		const object = { id, object: "payout", amount, currency: "usd", arrival_date: arrival, status: "paid", automatic: true, reconciliation_status: reconciled ? "completed" : "in_progress" };
		this.payouts.set(id, object);
		if (!reconciled) this.reconciling.add(id);
		return { payout: id, amount, ...this.delivery("payout.paid", object) };
	}

	// Stripe finishes reconciling a payout.
	reconcile(payout: string) {
		this.reconciling.delete(payout);
		return this.delivery("payout.reconciliation_completed", { ...this.payouts.get(payout), reconciliation_status: "completed" });
	}

	private list(data: { id: string }[], query: Record<string, string>) {
		const after = query.starting_after;
		const start = after ? data.findIndex((d) => d.id === after) + 1 : 0;
		const page = data.slice(start, start + this.pageSize);
		return { object: "list", url: "/v1/ignored-by-the-adapter", has_more: start + this.pageSize < data.length, data: page };
	}

	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		const url = new URL(urlOf(r));
		if (r.method === "POST" && r.key && this.byKey.has(r.key)) return this.byKey.get(r.key);
		const answer = this.answer(r, url);
		if (r.method === "POST" && r.key) this.byKey.set(r.key, answer);
		const lost = this.lose.findIndex((x) => x.test(`${r.method} ${url.pathname}`));
		if (lost >= 0) {
			this.lose.splice(lost, 1);
			throw new NoResponse(`the fake Stripe lost the answer to ${r.method} ${url.pathname}`);
		}
		return answer;
	}

	private answer(r: Request, url: URL): unknown {
		const q = Object.fromEntries(url.searchParams);
		const b = (r.body ?? {}) as Record<string, unknown>;
		const route = `${r.method} ${url.pathname}`;
		if (route === "POST /v1/refunds") {
			const c = this.charges.find((x) => x.id === b.charge);
			const amount = Number(b.amount);
			if (!c || !Number.isSafeInteger(amount) || amount <= 0 || c.refunded + amount > c.amount) return { error: { type: "invalid_request_error", code: "charge_already_refunded" } };
			c.refunded += amount;
			const refund: Refund = { id: this.id("re"), object: "refund", amount, charge: c.id, currency: "usd", status: "succeeded", metadata: (b.metadata ?? {}) as Record<string, string>, created: this.seconds() };
			this.refunds.unshift(refund);
			this.txns.push({ id: this.id("txn"), object: "balance_transaction", type: "refund", amount: -amount, fee: 0, net: -amount, source: refund.id, payout: null, created: refund.created });
			return refund;
		}
		if (route === "GET /v1/refunds") return this.list(this.refunds.slice(0, Number(q.limit)), {});
		if (route === "GET /v1/balance_transactions") {
			// `created[gte]` lists those created at or after a time in seconds (docs.stripe.com/api/balance_transactions/list,
			// read 17 December 2026). A transaction a test adds without a time counts as created at the epoch.
			const paid = (q.payout ? this.txns.filter((t) => t.payout === q.payout) : this.txns).filter((t) => (t.created ?? 0) >= Number(q["created[gte]"] ?? 0));
			const listed = q.payout && this.reconciling.has(q.payout) ? paid.slice(0, 1) : paid;
			// `expand[]=data.source` puts each transaction's source object in place of its id (docs.stripe.com/api/expanding_objects,
			// read 17 December 2026).
			return this.list(q["expand[]"] === "data.source" ? listed.map((t) => ({ ...t, source: this.sourceObject(t.source) })) : listed, q);
		}
		const one = /^GET \/v1\/refunds\/([^/]+)$/.exec(route);
		if (one) return this.refunds.find((x) => x.id === one[1]) ?? { error: { type: "invalid_request_error", code: "resource_missing" } };
		if (route === "GET /v1/events") return this.list(this.events.filter((e) => (!q.type || e.type === q.type) && e.created >= Number(q["created[gte]"] ?? 0)), q);
		if (route === "GET /v1/payouts") return this.list([...this.payouts.values()] as { id: string }[], q);
		if (route === "POST /v1/checkout/sessions") {
			const id = this.id("cs_test");
			return { id, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/${id}`, payment_method_types: b.payment_method_types };
		}
		// Stripe lists a subscription whose collection is paused under its own status, with its pause_collection. With no
		// status it lists every subscription that is not canceled.
		if (route === "GET /v1/subscriptions")
			return this.list(
				[...this.subscriptions]
					.filter(([, s]) => (q.status ? s.status === q.status : s.status !== "canceled"))
					.map(([id, s]) => ({
						id,
						object: "subscription",
						status: s.status,
						items: { object: "list", data: (s.items ?? []).map((i) => ({ id: `si_${i.price}`, object: "subscription_item", price: { id: i.price }, quantity: i.quantity })), has_more: false },
						cancel_at: s.cancel_at ?? null,
						pause_collection: s.paused ? { behavior: s.paused, resumes_at: s.resumes_at ?? null } : null,
					})),
				q,
			);
		if (route === "GET /v1/invoices") return this.list([...this.invoices].filter(([, s]) => s === q.status).map(([id]) => ({ id })), q);
		const pause = /^POST \/v1\/subscriptions\/([^/]+)$/.exec(route);
		if (pause?.[1] && this.refusing.has(pause[1])) return { error: { type: "invalid_request_error", code: "resource_missing" } };
		// An update sets pause_collection's keys it names and keeps the rest; an empty value unsets one, and an empty
		// pause_collection resumes collection. An incomplete subscription "can only have metadata and default_source
		// updated" (Stripe's Subscription object reference).
		const sub = pause?.[1] ? this.subscriptions.get(pause[1]) : undefined;
		if (pause?.[1] && sub) {
			if (sub.status === "incomplete") return { error: { type: "invalid_request_error", message: "an incomplete subscription takes only metadata and default_source" } };
			const pc = b.pause_collection as Record<string, unknown> | "";
			if (pc === "") Object.assign(sub, { paused: null, resumes_at: null });
			else {
				sub.paused = String(pc.behavior);
				if ("resumes_at" in pc) sub.resumes_at = pc.resumes_at === "" ? null : Number(pc.resumes_at);
			}
			return { id: pause[1], object: "subscription", status: sub.status, pause_collection: sub.paused ? { behavior: sub.paused, resumes_at: sub.resumes_at ?? null } : null };
		}
		const voided = /^POST \/v1\/invoices\/([^/]+)\/void$/.exec(route);
		if (voided?.[1] && this.invoices.get(voided[1]) === "open") {
			this.invoices.set(voided[1], "void");
			return { id: voided[1], object: "invoice", status: "void" };
		}
		throw new Error(`the fake Stripe has no route ${route}`);
	}
}
