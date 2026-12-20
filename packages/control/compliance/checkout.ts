// A customer's hosted checkout (L61 B, docs/spec/08-connectors.md#launch-connectors). A venture's site posts to the
// executor's public host at POST /checkout/<business>, which forwards the request to control's port as it forwards a
// signup. control runs the gate's openCheckout on the business's latest registered offer, so the G-49 launch blockers
// and the checkout hold refuse it before any call, and asks the executor's internal port to open the session on the
// business's Stripe connector. The executor opens only that operation, through its `call`, which records it first.
// No customer checkout opens any other way.
import type pg from "pg";
import { type BusinessId, type ConnectorId, type CustomerId, type LegalEntityId, parseId, ulid } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { CheckoutRefused, type Receiver, Unsent } from "../../connectors/processor/receive.ts";
import type { Call } from "../../executor/connector.ts";
import { type Answer, SERVES } from "../../executor/executor.ts";
import { latestOffer, openCheckout } from "./gate.ts";

// The executor's internal /checkout: one hosted checkout session on the connector, through its `call`.
export type CheckoutPort = (x: { connector: ConnectorId; call: Call }) => Promise<Answer>;
// A page for the public host. `location` makes a 303 a redirect to the processor's hosted page.
export type CheckoutPage = { status: number; contentType: string; body: string; location?: string };

// /checkout/<business>, and the two pages Stripe sends the customer back to: /paid and /cancelled.
const PATH = /^\/checkout\/([^/]+)(?:\/(paid|cancelled))?$/;
const RETURNED = { paid: "Thanks. Your payment went through.", cancelled: "Your payment was cancelled. Nothing was charged." } as const;
const text = (status: number, body: string): CheckoutPage => ({ status, contentType: "text/plain; charset=utf-8", body });

// `url` is the absolute URL the customer posted to, at the executor's public base, so the session's return pages are
// on the same host. `email`, when the form sends one, names the customer the business recorded for that address, so
// the sale names its customer; an unknown address names none. A malformed path or an unknown business answers 404, and
// so does a business with no registered offer or no Stripe connector the executor serves. Nothing here writes a row.
export function checkoutEndpoint(pool: pg.Pool, x: { entity: LegalEntityId; environment: Receiver["environment"]; open: CheckoutPort | null; now: () => Instant }) {
	return async (req: { method: string; url: string; body: string }): Promise<CheckoutPage> => {
		const url = URL.canParse(req.url) ? new URL(req.url) : null;
		const m = url ? PATH.exec(url.pathname) : null;
		const id = m ? parseId("business", safeDecode(m[1]!)) : null;
		if (!url || !m || !id?.ok) return text(404, "not found");
		const business = id.value as BusinessId;
		const known = (
			await pool.query(`select (select c.id from connector c where c.business = b.id and c.provider = 'stripe' and ${SERVES} order by c.id limit 1) as connector from business b where b.id = $1 and b.entity = $2`, [
				business,
				x.entity,
			])
		).rows[0];
		if (!known) return text(404, "no such business");
		const returned = m[2] as keyof typeof RETURNED | undefined;
		if (returned) return req.method === "GET" ? text(200, RETURNED[returned]) : text(405, "method not allowed");
		if (req.method !== "POST") return text(405, "method not allowed");
		const offer = await latestOffer(pool, business);
		if (!offer || !known.connector) return text(404, "nothing is for sale here");
		if (!x.open) return text(503, "checkout is unavailable");
		const open = x.open;
		const connector = known.connector as ConnectorId;
		const email = new URLSearchParams(req.body).get("email")?.trim() ?? "";
		const customer = email ? ((await pool.query("select customer from customer_contact where business = $1 and address = lower($2) order by seq desc limit 1", [business, email])).rows[0]?.customer as CustomerId | undefined) : undefined;
		const r: Receiver = { pool, connector, webhookSecret: "", call: (call) => open({ connector, call }), environment: x.environment, now: () => Math.floor(Date.parse(x.now()) / 1000) };
		const back = `${url.origin}/checkout/${business}`;
		try {
			const c = await openCheckout(pool, r, offer, { order: `ord_${ulid(Date.parse(x.now()))}`, ...(customer ? { customer } : {}), success_url: `${back}/paid`, cancel_url: `${back}/cancelled` });
			return c.ok ? { ...text(303, c.url), location: c.url } : text(409, `checkout is closed (${c.reason})`);
		} catch (e) {
			if (e instanceof CheckoutRefused) return text(409, `checkout is closed (${e.reason})`);
			if (e instanceof Unsent) return text(503, "checkout is unavailable");
			throw e;
		}
	};
}

function safeDecode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return "";
	}
}
