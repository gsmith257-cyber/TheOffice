// The HTTPS transport to Stripe. It builds the URL only with urlOf, form-encodes the body as Stripe's API expects,
// and adds the protocol headers Request leaves out: the key, the pinned API version, and on a POST the idempotency
// key. An answer that never arrived, or a 5xx, may still have landed, so it is NoResponse and the executor looks the
// effect up (G-16). A 4xx answer carries Stripe's `error`, which the adapter reads as no effect.
import { NoResponse, type Request, type Transport, urlOf } from "@theoffice/executor/connector.ts";

export const STRIPE_VERSION = "2025-03-31.basil";

// Stripe's form encoding: nested keys in brackets, and arrays by index.
export function form(value: unknown, prefix = ""): string[] {
	if (value === null || value === undefined) return [];
	if (typeof value === "object") return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => form(v, prefix ? `${prefix}[${k}]` : k));
	return [`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`];
}

export function stripeTransport(fetchFn: typeof fetch = fetch, timeoutMs = 30_000): Transport {
	return {
		async send(r: Request): Promise<unknown> {
			const headers: Record<string, string> = { authorization: `Bearer ${r.credential}`, "stripe-version": STRIPE_VERSION };
			if (r.method !== "GET") headers["content-type"] = "application/x-www-form-urlencoded";
			if (r.method === "POST" && r.key) headers["idempotency-key"] = r.key;
			let res: Response;
			try {
				res = await fetchFn(urlOf(r), { method: r.method, headers, signal: AbortSignal.timeout(timeoutMs), ...(r.body ? { body: form(r.body).join("&") } : {}) });
			} catch (e) {
				throw new NoResponse(`stripe: no answer to ${r.method} ${r.path}: ${(e as Error).name}`);
			}
			if (res.status >= 500) throw new NoResponse(`stripe: ${res.status} to ${r.method} ${r.path}`);
			return res.json();
		},
	};
}
