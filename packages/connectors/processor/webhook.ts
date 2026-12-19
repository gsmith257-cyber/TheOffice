// Stripe webhooks: verify the signature, then parse the event types the ledger needs into typed fields. A
// webhook is untrusted input (docs/spec/02-architecture.md), so nothing reaches the database before it verifies, and
// only these fields ever do: never the raw body, which carries the customer's name, email and card details (G-25).
import { createHmac, timingSafeEqual } from "node:crypto";
import { type CustomerId, parseId } from "@theoffice/core/ids.ts";
import { CHARGE, ORDER } from "./stripe.ts";

// Stripe's own libraries refuse a signature older than five minutes, so a captured delivery cannot be replayed later.
export const TOLERANCE_SECONDS = 300;

// A sale names what the checkout's metadata named, each null when absent or malformed, so a bad value never costs the
// sale: the registered offer's digest (G-49), and our customer id (A1). `payer` is who paid, for G-18's distinct paying
// customers: the HMAC-SHA256 of the billing email, trimmed and lowercased, under the entity's payer key, so the same
// person counts once across checkouts and the address itself never leaves this parse (G-25). Null without a key.
export type Sale = { id: string; type: "charge.succeeded"; at: string; charge: string; amount_cents: number; country: string | null; order: string | null; offer: string | null; customer: CustomerId | null; payer: string | null };
// A dispute names its charge and the amount the customer's bank disputes.
export type Dispute = { id: string; type: "charge.dispute.created"; at: string; charge: string; amount_cents: number };
// Stripe reports a charge's refunds as a running total, so two deliveries in either order post the larger total once.
export type Refunded = { id: string; type: "charge.refunded"; at: string; charge: string; refunded_cents: number };
// A payout's balance transactions are complete only once Stripe has reconciled it (`reconciliation_status`
// `completed`), which payout.reconciliation_completed announces. payout.paid may arrive before that.
export type Payout = { id: string; type: "payout.paid" | "payout.reconciliation_completed"; at: string; payout: string; amount_cents: number; arrival_on: string; reconciled: boolean };
export type ProcessorEvent = Sale | Refunded | Dispute | Payout;

// `not_usd`: an event in another currency, which a USD-only account should never send. It is acknowledged so Stripe
// stops retrying, and stores nothing, so a payout that carries it goes to suspense for the Controller.
export type Verified = { ok: true; event: ProcessorEvent } | { ok: false; reason: "bad_signature" | "stale" | "live_mode" | "malformed" | "ignored" | "not_usd" };

const ID = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9]{1,64}$`);
const EVENT = ID("evt");
const PAYOUT = ID("po");
const TYPES = new Set(["charge.succeeded", "charge.refunded", "charge.dispute.created", "payout.paid", "payout.reconciliation_completed"]);
const COUNTRY = /^[A-Z]{2}$/;
const DIGEST = /^[0-9a-f]{64}$/;

// The payer of a billing email under the entity's payer key, or null with no key or no address.
export function payerOf(key: Buffer | undefined, email: unknown): string | null {
	if (!key || typeof email !== "string" || !email.includes("@")) return null;
	return createHmac("sha256", key).update(email.trim().toLowerCase(), "utf8").digest("hex");
}

// The signed payload is `${t}.${body}`, signed with HMAC-SHA256 under the endpoint's secret. Any v1 signature in the
// header may match, because Stripe signs with each active secret while one rolls.
export function signature(secret: string, t: number, body: string): string {
	return createHmac("sha256", secret).update(`${t}.${body}`, "utf8").digest("hex");
}

function signed(secret: string, header: string, body: string, nowSeconds: number): "ok" | "bad_signature" | "stale" {
	const parts = header.split(",").map((p) => p.split("="));
	const t = Number(parts.find(([k]) => k === "t")?.[1]);
	if (!Number.isSafeInteger(t)) return "bad_signature";
	const want = Buffer.from(signature(secret, t, body), "hex");
	const match = parts.some(([k, v]) => k === "v1" && typeof v === "string" && /^[0-9a-f]{64}$/.test(v) && timingSafeEqual(Buffer.from(v, "hex"), want));
	if (!match) return "bad_signature";
	return Math.abs(nowSeconds - t) > TOLERANCE_SECONDS ? "stale" : "ok";
}

const instant = (unix: unknown) => (Number.isSafeInteger(unix) ? new Date((unix as number) * 1000).toISOString() : null);
const cents = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);

// One delivery: the Stripe-Signature header, the raw body as received, and the time. A test-mode endpoint takes no
// live-mode event, as the executor takes no live key in development (G-26).
export function verify(secret: string, header: string, body: string, nowSeconds: number, environment: "development" | "production", payerKey?: Buffer): Verified {
	const sig = signed(secret, header, body, nowSeconds);
	if (sig !== "ok") return { ok: false, reason: sig };
	let e: Record<string, unknown>;
	try {
		e = JSON.parse(body);
	} catch {
		return { ok: false, reason: "malformed" };
	}
	return parseEvent(e, environment, payerKey);
}

// One event, from a verified delivery or from Stripe's own events list, into its typed fields.
export function parseEvent(e: Record<string, unknown>, environment: "development" | "production", payerKey?: Buffer): Verified {
	if (e.livemode !== (environment === "production")) return { ok: false, reason: "live_mode" };
	// An event from a connected account names it. This endpoint takes the account's own events only.
	if (e.account !== undefined) return { ok: false, reason: "malformed" };
	const o = ((e.data as Record<string, unknown> | undefined)?.object ?? {}) as Record<string, unknown>;
	const id = typeof e.id === "string" && EVENT.test(e.id) ? e.id : null;
	const at = instant(e.created);
	if (!id || !at) return { ok: false, reason: "malformed" };
	const usd = o.currency === "usd";
	if (TYPES.has(String(e.type)) && o.currency !== undefined && !usd) return { ok: false, reason: "not_usd" };
	switch (e.type) {
		case "charge.succeeded": {
			const amount = cents(o.amount);
			const billing = (o.billing_details ?? {}) as Record<string, unknown>;
			const address = (billing.address ?? {}) as Record<string, unknown>;
			const { order, offer, customer } = (o.metadata ?? {}) as Record<string, unknown>;
			if (typeof o.id !== "string" || !CHARGE.test(o.id) || !amount || !usd) return { ok: false, reason: "malformed" };
			const country = typeof address.country === "string" && COUNTRY.test(address.country) ? address.country : null;
			const cust = parseId("customer", customer);
			return {
				ok: true,
				event: {
					id,
					type: e.type,
					at,
					charge: o.id,
					amount_cents: amount,
					country,
					order: typeof order === "string" && ORDER.test(order) ? order : null,
					offer: typeof offer === "string" && DIGEST.test(offer) ? offer : null,
					customer: cust.ok ? cust.value : null,
					payer: payerOf(payerKey, billing.email),
				},
			};
		}
		case "charge.dispute.created": {
			const amount = cents(o.amount);
			if (o.object !== "dispute" || typeof o.charge !== "string" || !CHARGE.test(o.charge) || !amount || !usd) return { ok: false, reason: "malformed" };
			return { ok: true, event: { id, type: e.type, at, charge: o.charge, amount_cents: amount } };
		}
		case "charge.refunded": {
			const refunded = cents(o.amount_refunded);
			if (typeof o.id !== "string" || !CHARGE.test(o.id) || !refunded || !usd) return { ok: false, reason: "malformed" };
			return { ok: true, event: { id, type: e.type, at, charge: o.id, refunded_cents: refunded } };
		}
		case "payout.paid":
		case "payout.reconciliation_completed": {
			const amount = cents(o.amount);
			const arrival = instant(o.arrival_date);
			if (typeof o.id !== "string" || !PAYOUT.test(o.id) || !amount || !arrival || !usd) return { ok: false, reason: "malformed" };
			return { ok: true, event: { id, type: e.type, at, payout: o.id, amount_cents: amount, arrival_on: arrival.slice(0, 10), reconciled: o.reconciliation_status === "completed" } };
		}
		default:
			return { ok: false, reason: "ignored" };
	}
}
