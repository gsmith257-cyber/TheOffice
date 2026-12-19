// The Stripe adapter (build plan PR-10): the calls each action maps to, and how to read Stripe's answers. Every call
// is a manifest operation that the executor builds with requestFor, so no URL from Stripe is ever sent as it came.
import { readFileSync } from "node:fs";
import type { Action, StoredRestore } from "@theoffice/core/authority/action.ts";
import { canonical } from "@theoffice/core/authority/digest.ts";
import { type Manifest, parseManifest } from "@theoffice/core/connector/manifest.ts";
import type { CustomerId } from "@theoffice/core/ids.ts";
import { type Adapter, type Call, callFromLink, Disallowed, type Effect, type FeedEffect, type Step } from "@theoffice/executor/connector.ts";

export const MANIFEST: Record<string, unknown> = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
export const HOST = "api.stripe.com";
const parsed = parseManifest(MANIFEST);
if (!parsed.ok) throw new Error(`stripe: manifest.json: ${parsed.errors.join("; ")}`);
export const PARSED: Manifest = parsed.value;

// A refund carries exactly these fields. Anything else could name a destination (Stripe's `origin`,
// `instructions_email`, a customer balance) and is refused before the call.
const REFUND_FIELDS = ["kind", "entity", "business", "charge", "amount_cents", "expires_at", "original_charge", "currency"].sort().join();
export const CHARGE = /^(ch|py)_[A-Za-z0-9]{1,64}$/;
export const PROVIDER_ID = /^[a-z]{2,4}_[A-Za-z0-9]{1,64}$/;
// An order as the hosted checkout puts it in a charge's metadata.
export const ORDER = /^[A-Za-z0-9_-]{1,64}$/;

// The subscription statuses that still charge a customer and take a pause (Stripe's Subscription object reference and
// its Pause payment collection page, read 5 December 2026). An incomplete subscription takes no update but metadata
// and default_source, and its one charge, its open first invoice, is voided with the open invoices when the owner
// chose to. An unpaid one closes each new invoice at once, a paused one generates none, and canceled and
// incomplete_expired have ended: none of them charges.
const CHARGES = new Set(["trialing", "active", "past_due"]);

// The metadata key that carries the capability's idempotency key, so a lookup finds the refund it made.
export const KEY_FIELD = "office_key";

// G-57: a refund goes only to the charge control resolved from the processor's own records. The draft's charge and
// the resolved charge must agree, and the request names nothing else.
function refundCall(a: Extract<Action, { kind: "refund" }>, key: string): Call {
	if (Object.keys(a).sort().join() !== REFUND_FIELDS) throw new Disallowed(`stripe: a refund names exactly its original charge and amount, not ${Object.keys(a).sort().join(", ")}`);
	if (a.charge !== a.original_charge || !CHARGE.test(a.original_charge)) throw new Disallowed(`stripe: a refund goes only to its original charge, not ${a.charge}`);
	if (a.currency !== "USD" || !Number.isSafeInteger(a.amount_cents) || a.amount_cents <= 0) throw new Disallowed("stripe: a refund is a positive amount of US cents");
	return { operation: "refund", params: {}, query: {}, body: { charge: a.original_charge, amount: a.amount_cents, metadata: { [KEY_FIELD]: key } }, key };
}

// The effect kind of each balance transaction type the effects feed lists (Stripe's balance transaction `type`, read
// 17 December 2026 at docs.stripe.com/api/balance_transactions/list). A card sale is `charge`, and a sale by another
// payment method `payment`; their refunds are `refund` and `payment_refund`.
export const FEED_KINDS: Readonly<Record<string, "charge" | "refund" | "payout">> = { charge: "charge", payment: "charge", refund: "refund", payment_refund: "refund", payout: "payout" };

// A window edge in seconds since the epoch, or Disallowed for a time that does not parse.
const seconds = (t: string): number => {
	const ms = Date.parse(t);
	if (Number.isNaN(ms)) throw new Disallowed(`stripe: ${JSON.stringify(t)} is not a time`);
	return ms / 1000;
};

type Listed = { object?: unknown; data?: unknown; has_more?: unknown };
const rows = (answer: unknown): Record<string, unknown>[] => {
	const l = answer as Listed;
	return l?.object === "list" && Array.isArray(l.data) ? (l.data as Record<string, unknown>[]) : [];
};

// The one place a list continues. A Stripe list answers `has_more` and no next-page link, and its `url` is never read.
// The continuation is the same call from the last item's id on, written as a link on the operation's own host and
// parsed by callFromLink, so it passes the checks every provider's next-page link passes before requestFor builds it.
export function nextPage(m: Manifest, call: Call, answer: unknown): Call | null {
	const last = rows(answer).at(-1)?.id;
	if ((answer as Listed)?.has_more !== true || typeof last !== "string" || !PROVIDER_ID.test(last)) return null;
	const query = Object.entries({ ...call.query, starting_after: last }).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
	return callFromLink(m, call.operation, call.params, `https://${HOST}/?${query.join("&")}`);
}

// A list with more pages than one read may take.
export class TooManyPages extends Error {
	readonly pages: number;
	constructor(operation: string, pages: number) {
		super(`stripe: ${operation} has more than ${pages} pages`);
		this.pages = pages;
	}
}

// Every row of a list, page by page through nextPage, with `read` sending each call, and each page passed to `each` as
// it arrives. A list longer than `maxPages` is refused, so a provider that never ends a list cannot keep the executor
// reading.
export async function pages(
	m: Manifest,
	first: Call,
	read: (call: Call) => Promise<unknown>,
	maxPages = 50,
	each?: (rows: Record<string, unknown>[]) => Promise<void>,
): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	let call: Call | null = first;
	for (let page = 0; call; page++) {
		if (page === maxPages) throw new TooManyPages(first.operation, page);
		const answer = await read(call);
		const data = (answer as { data?: unknown } | null)?.data;
		if (!Array.isArray(data)) throw new Error(`stripe: ${first.operation} did not answer with a list`);
		out.push(...(data as Record<string, unknown>[]));
		await each?.(data as Record<string, unknown>[]);
		call = nextPage(m, call, answer);
	}
	return out;
}

export class Stripe implements Adapter {
	readonly manifest: unknown = MANIFEST;
	// A hosted checkout session moves no money: the customer pays on Stripe's page, and launch-gate passes (G-49, PR-14)
	// decide which offers may open one.
	readonly writesWithoutCapability = ["checkout"];

	write(action: Action, key: string): Call {
		if (action.kind === "refund") return refundCall(action, key);
		throw new Disallowed(`stripe: ${action.kind} is not one write of this connector`);
	}

	// The stop runbook's billing pause: every subscription that still charges and is not yet paused for good, and each
	// open invoice when the owner chose to void them. Stripe lists every subscription that is not canceled when the
	// list names no status, and a paused one keeps its status and shows its pause_collection, so a plan made again after
	// the pause landed is empty.
	async runbook(action: Action, key: string, read: (call: Call) => Promise<unknown>, now: number): Promise<Step[]> {
		if (action.kind !== "billing.pause" && action.kind !== "billing.resume") throw new Disallowed(`stripe: ${action.kind} is not a runbook of this connector`);
		const listed = await pages(PARSED, listCall("subscriptions"), read);
		if (action.kind === "billing.resume") return resumeCalls(listed, action.restores, action.void_open_invoices, key, now);
		const open = action.void_open_invoices ? await pages(PARSED, listCall("open_invoices"), read) : [];
		return pauseCalls(listed, idsOf({ object: "list", data: open }), action.void_open_invoices, key);
	}

	// The effects feed (G-71): the balance transactions Stripe created from the window's start, which is the processor's
	// own record of charges, refunds and payouts, page by page through nextPage until Stripe answers has_more false.
	// Stripe takes `created` in whole seconds, so the read starts at the window's first second. The manifest's keys allow
	// no upper bound (core's manifest parser admits only `created[gte]` and `expand[]` of Stripe's bracketed keys), so the read runs to
	// the newest transaction, and the executor keeps only the effects inside [since, until). Each effect is named by its
	// source, the object the trail names: a refund's re_ id, as the refund's receipt records it. Other transaction types,
	// such as fees, transfers and adjustments, are not effects of this feed. The read expands each source, so a charge
	// carries the order its hosted checkout put in its metadata (Stripe copies a PaymentIntent's metadata to its charge,
	// docs.stripe.com/metadata, read 17 December 2026), and the audit job ties the sale to that checkout's call. Only the
	// order is read from the expanded object.
	readonly effects = {
		window: (since: string, until: string): Call => {
			seconds(until);
			return { operation: "balance_transactions", params: {}, query: { "created[gte]": String(Math.floor(seconds(since))), "expand[]": "data.source" }, body: null, key: null };
		},
		read: (call: Call, answer: unknown): { effects: FeedEffect[]; next: Call | null } => {
			if ((answer as Listed)?.object !== "list" || !Array.isArray((answer as Listed).data)) throw new Error(`stripe: ${call.operation} did not answer with a list`);
			const effects = rows(answer).flatMap((t): FeedEffect[] => {
				const kind = FEED_KINDS[String(t.type)];
				if (!kind) return [];
				const at = Number.isSafeInteger(t.created) ? new Date((t.created as number) * 1000).toISOString() : String(t.created);
				const source = (typeof t.source === "object" && t.source !== null ? t.source : { id: t.source }) as { id?: unknown; metadata?: { order?: unknown } };
				const order = kind === "charge" ? source.metadata?.order : undefined;
				return [{ kind, ref: typeof source.id === "string" && PROVIDER_ID.test(source.id) ? source.id : String(t.id), at, amount_cents: Number.isSafeInteger(t.amount) ? Math.abs(t.amount as number) : null, ...(typeof order === "string" && ORDER.test(order) ? { order } : {}) }];
			});
			return { effects, next: nextPage(PARSED, call, answer) };
		},
	};

	// A lost refund is found by the key its metadata carries, among the most recent refunds. The call carries the key so
	// read() can match it; the transport sends an idempotency key only on a POST.
	lookup(key: string): Call {
		return { operation: "refunds", params: {}, query: {}, body: null, key };
	}

	// A refund Stripe made, pending or done, is an effect. An error answer, or a refund that failed, is none. A runbook
	// write landed when Stripe answers with the object it names in the state the write set, and moved no money.
	read(call: Call, answer: unknown): Effect | null {
		const effect = (r: Record<string, unknown> | undefined): Effect | null =>
			r?.object === "refund" && typeof r.id === "string" && Number.isSafeInteger(r.amount) && r.status !== "failed" && r.status !== "canceled" ? { provider_ref: r.id, amount_cents: r.amount as number } : null;
		const o = answer as Record<string, unknown> | null;
		const landed = (object: string, id: string | undefined, set: boolean): Effect | null => (id !== undefined && o?.object === object && o.id === id && set ? { provider_ref: id, amount_cents: 0 } : null);
		if (call.operation === "refund") return effect(o ?? undefined);
		if (call.operation === "refunds") return effect(rows(answer).find((r) => (r.metadata as Record<string, unknown> | undefined)?.[KEY_FIELD] === call.key));
		if (call.operation === "pause") return landed("subscription", call.params.subscription, sameCollection(o?.pause_collection as PauseCollection, collectionSetBy(call)));
		if (call.operation === "void_invoice") return landed("invoice", call.params.invoice, o?.status === "void");
		throw new Error(`stripe: unexpected answer to ${call.operation}`);
	}
}

// Hosted checkout for one order of an offer. Cards only, so the manifest's 120-day dispute window holds (G-14), and
// the billing address is required, so the sale event carries its country (G-51). The card never reaches the system.
// The metadata names the registered offer's digest, so the sale posts with that offer's refund window (G-49), and the
// customer who checks out, when the venture knows them (A1). Stripe copies the payment intent's metadata to its charge.
// control's openCheckout always names the offer; a checkout without one posts with O-10's refund window.
export type Offer = { order: string; offer?: string; customer?: CustomerId | null; name: string; amount_cents: number; success_url: string; cancel_url: string };
export function checkoutCall(o: Offer, key: string): Call {
	const metadata = { order: o.order, ...(o.offer ? { offer: o.offer } : {}), ...(o.customer ? { customer: o.customer } : {}) };
	return {
		operation: "checkout",
		params: {},
		query: {},
		body: {
			mode: "payment",
			payment_method_types: ["card"],
			billing_address_collection: "required",
			line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: o.amount_cents, product_data: { name: o.name } } }],
			payment_intent_data: { metadata },
			metadata,
			success_url: o.success_url,
			cancel_url: o.cancel_url,
		},
		key,
	};
}

// The stop runbook's billing pause (docs/spec/07-security.md#the-owner-stop): pause collection on every subscription
// that still charges, voiding the invoices the pause creates or keeping them as drafts, and void each open invoice
// when the owner chose to, because a paused subscription still retries an open invoice.
//   - A subscription the merchant already paused for good collects nothing, and is left exactly as it is.
//   - One whose pause would resume on its own during the stop keeps its behavior and is made indefinite: an empty
//     resumes_at unsets it.
//   - Each pause carries its restore: the pause_collection the subscription had, or an empty one, which resumes
//     collection, and what the restore expects to find (shapeOf). The owner's resume sends it to put back exactly what
//     the stop changed.
export const listCall = (operation: "subscriptions" | "open_invoices"): Call => ({ operation, params: {}, query: {}, body: null, key: null });
type PauseCollection = { behavior?: unknown; resumes_at?: unknown } | null | undefined;
// The pause_collection a pause write leaves on its subscription: an empty one resumes collection, and a write that
// names no resumes_at is only sent where the subscription had none.
const collectionSetBy = (call: Call): PauseCollection => {
	const pc = call.body?.pause_collection as PauseCollection | "";
	return pc === "" || !pc ? null : { behavior: pc.behavior, resumes_at: pc.resumes_at === undefined || pc.resumes_at === "" ? null : pc.resumes_at };
};
const sameCollection = (a: PauseCollection, b: PauseCollection): boolean => (a ?? null) === (b ?? null) || (!!a && !!b && a.behavior === b.behavior && (a.resumes_at ?? null) === (b.resumes_at ?? null));
export function pauseCalls(subscriptions: readonly Record<string, unknown>[], invoices: readonly string[], voidOpen: boolean, key: string): Step[] {
	const pauses = subscriptions.flatMap((s): Step[] => {
		const id = s.id;
		if (typeof id !== "string" || !PROVIDER_ID.test(id) || !CHARGES.has(String(s.status))) return [];
		const had = s.pause_collection as PauseCollection;
		if (had && (had.resumes_at ?? null) === null) return [];
		const pause = (body: Record<string, unknown>, k: string | null): Call => ({ operation: "pause", params: { subscription: id }, query: {}, body, key: k });
		const restore = { ...pause({ pause_collection: had ? { behavior: had.behavior, resumes_at: had.resumes_at } : "" }, null), key: null, expect: shapeOf(s) };
		return [{ ...pause({ pause_collection: had ? { behavior: had.behavior, resumes_at: "" } : { behavior: pausedTo(voidOpen) } }, `${key}/pause/${id}`), restore }];
	});
	return [...pauses, ...(voidOpen ? invoices.map((i): Call => ({ operation: "void_invoice", params: { invoice: i }, query: {}, body: null, key: `${key}/void/${i}` })) : [])];
}

// The behavior a pause sets on a subscription that was not paused: the owner's choice.
const pausedTo = (voidOpen: boolean) => (voidOpen ? "void" : "keep_as_draft");

// What a restore expects to find besides the pause: the subscription's status, each item's price and quantity, and
// when it is set to cancel, as the pause found them. A subscription re-priced, with its items changed, unpaid or set
// to cancel since then is not as the stop left it.
function shapeOf(s: Record<string, unknown>): Record<string, unknown> {
	const items = rows(s.items).map((i) => `${String((i.price as Record<string, unknown> | null | undefined)?.id)} x ${String(i.quantity)}`);
	return { status: String(s.status), items: items.sort(), cancel_at: s.cancel_at ?? null, cancel_at_period_end: s.cancel_at_period_end ?? null };
}

// owner.resume's billing restore (docs/spec/07-security.md#the-owner-stop), for each restore the owner approved, from
// the subscription as Stripe lists it now. One still as the pause left it, its pause_collection and what shapeOf reads
// both, gets its restore, which resumes collection when its own resumes_at has passed. One already restored needs
// nothing. One canceled, changed since the pause, that the pause never reached, or whose restore was stored with no
// `expect`, as main's pause stored them, is left as it is. Voided invoices stay void.
export function resumeCalls(subscriptions: readonly Record<string, unknown>[], restores: readonly StoredRestore[], voidOpen: boolean, key: string, now: number): Step[] {
	const listed = new Map(subscriptions.map((s) => [s.id, s]));
	return restores.flatMap(({ expect, ...r }): Step[] => {
		const id = r.params.subscription;
		const had = (r.body?.pause_collection || null) as PauseCollection;
		const passed = typeof had?.resumes_at === "number" && had.resumes_at * 1000 <= now;
		const call: Call = { ...r, body: passed ? { pause_collection: "" } : r.body, key: `${key}/restore/${id}` };
		const current = listed.get(id);
		const collection = current?.pause_collection as PauseCollection;
		if (current !== undefined && sameCollection(collection, collectionSetBy(call))) return [];
		const asPaused =
			r.operation === "pause" &&
			current !== undefined &&
			expect !== undefined &&
			sameCollection(collection, { behavior: had?.behavior ?? pausedTo(voidOpen), resumes_at: null }) &&
			canonical(shapeOf(current)) === canonical(expect);
		return [asPaused ? call : { ...call, left: true }];
	});
}

export const idsOf = (answer: unknown): string[] => rows(answer).flatMap((r) => (typeof r.id === "string" && PROVIDER_ID.test(r.id) ? [r.id] : []));
