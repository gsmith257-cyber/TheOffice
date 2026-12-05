// The Stripe adapter (build plan PR-10): the calls each action maps to, and how to read Stripe's answers. Every call
// is a manifest operation that the executor builds with requestFor, so no URL from Stripe is ever sent as it came.
import { readFileSync } from "node:fs";
import type { Action } from "@theoffice/core/authority/action.ts";
import { type Manifest, parseManifest } from "@theoffice/core/connector/manifest.ts";
import { type Adapter, type Call, callFromLink, Disallowed, type Effect } from "@theoffice/executor/connector.ts";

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

// The subscription statuses that can no longer charge: canceled, and incomplete_expired, whose first payment expired.
const ENDED = new Set(["canceled", "incomplete_expired"]);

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

// Every row of a list, page by page through nextPage, with `read` sending each call. A list longer than `maxPages`
// is refused, so a provider that never ends a list cannot keep the executor reading.
export async function pages(m: Manifest, first: Call, read: (call: Call) => Promise<unknown>, maxPages = 50): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	let call: Call | null = first;
	for (let page = 0; call; page++) {
		if (page === maxPages) throw new Error(`stripe: ${first.operation} has more than ${page} pages`);
		const answer = await read(call);
		const data = (answer as { data?: unknown } | null)?.data;
		if (!Array.isArray(data)) throw new Error(`stripe: ${first.operation} did not answer with a list`);
		out.push(...(data as Record<string, unknown>[]));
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

	// The stop runbook's billing pause: every subscription that can still charge whose collection is not yet paused the
	// way the owner chose, and each open invoice when the owner chose to void them. Stripe lists every subscription that
	// is not canceled when the list names no status, trialing and past_due included, and a paused one keeps its status
	// and shows its pause_collection, so a plan made again after the pause landed is empty.
	async runbook(action: Action, key: string, read: (call: Call) => Promise<unknown>): Promise<Call[]> {
		if (action.kind !== "billing.pause") throw new Disallowed(`stripe: ${action.kind} is not a runbook of this connector`);
		const behavior = action.void_open_invoices ? "void" : "keep_as_draft";
		const listed = await pages(PARSED, listCall("subscriptions"), read);
		const open = action.void_open_invoices ? await pages(PARSED, listCall("open_invoices"), read) : [];
		const unpaused = listed.filter((s) => !ENDED.has(String(s.status)) && (s.pause_collection as { behavior?: unknown } | null | undefined)?.behavior !== behavior);
		return pauseCalls(idsOf({ object: "list", data: unpaused }), idsOf({ object: "list", data: open }), action.void_open_invoices, key);
	}

	// A lost refund is found by the key its metadata carries, among the most recent refunds. The call carries the key so
	// read() can match it; the transport sends an idempotency key only on a POST.
	lookup(key: string): Call {
		return { operation: "refunds", params: {}, query: {}, body: null, key };
	}

	// A refund Stripe made, pending or done, is an effect. An error answer, or a refund that failed, is none.
	read(call: Call, answer: unknown): Effect | null {
		const effect = (r: Record<string, unknown> | undefined): Effect | null =>
			r?.object === "refund" && typeof r.id === "string" && Number.isSafeInteger(r.amount) && r.status !== "failed" && r.status !== "canceled" ? { provider_ref: r.id, amount_cents: r.amount as number } : null;
		if (call.operation === "refund") return effect(answer as Record<string, unknown>);
		if (call.operation === "refunds") return effect(rows(answer).find((r) => (r.metadata as Record<string, unknown> | undefined)?.[KEY_FIELD] === call.key));
		throw new Error(`stripe: unexpected answer to ${call.operation}`);
	}
}

// Hosted checkout for one order of an offer. Cards only, so the manifest's 120-day dispute window holds (G-14), and
// the billing address is required, so the sale event carries its country (G-51). The card never reaches the system.
export type Offer = { order: string; name: string; amount_cents: number; success_url: string; cancel_url: string };
export function checkoutCall(o: Offer, key: string): Call {
	return {
		operation: "checkout",
		params: {},
		query: {},
		body: {
			mode: "payment",
			payment_method_types: ["card"],
			billing_address_collection: "required",
			line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: o.amount_cents, product_data: { name: o.name } } }],
			payment_intent_data: { metadata: { order: o.order } },
			metadata: { order: o.order },
			success_url: o.success_url,
			cancel_url: o.cancel_url,
		},
		key,
	};
}

// The stop runbook's billing pause (docs/spec/07-security.md#the-owner-stop): pause collection on every subscription
// that can still charge, voiding the invoices the pause creates or keeping them as drafts, and void each open invoice when the
// owner chose to, because a paused subscription still retries an open invoice.
export const listCall = (operation: "subscriptions" | "open_invoices"): Call => ({ operation, params: {}, query: {}, body: null, key: null });
export function pauseCalls(subscriptions: readonly string[], invoices: readonly string[], voidOpen: boolean, key: string): Call[] {
	const behavior = voidOpen ? "void" : "keep_as_draft";
	return [
		...subscriptions.map((s): Call => ({ operation: "pause", params: { subscription: s }, query: {}, body: { pause_collection: { behavior } }, key: `${key}/pause/${s}` })),
		...(voidOpen ? invoices.map((i): Call => ({ operation: "void_invoice", params: { invoice: i }, query: {}, body: null, key: `${key}/void/${i}` })) : []),
	];
}

export const idsOf = (answer: unknown): string[] => rows(answer).flatMap((r) => (typeof r.id === "string" && PROVIDER_ID.test(r.id) ? [r.id] : []));
