// A fake card vendor that misbehaves on purpose (build plan PR-08): it loses requests and responses, and charges late,
// up to its manifest's landing bound. It does not deduplicate by idempotency key, so a test that counts its charges
// proves the executor never sent a purchase twice. A fake bank stands for the bank adapter's allowlist (G-57).
import type { Action } from "../core/authority/action.ts";
import type { Clock, Request, Transport } from "./connector.ts";
import { type Adapter, type Call, type Effect, NoResponse, urlOf } from "./connector.ts";

// A virtual clock. sleep() moves time on at once, so a test waits out a landing bound in no real time.
export function virtualClock(start: string): Clock & { advance(ms: number): void } {
	let t = Date.parse(start);
	return {
		now: () => t,
		sleep: async (ms) => {
			t += Math.max(0, ms);
		},
		advance: (ms) => {
			t += ms;
		},
	};
}

export const VENDOR_HOST = "api.fake-vendor.example";
export const LANDING_SECONDS = 120;

export function vendorManifest(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		provider: "example-hosting",
		rail: "card",
		owner: "gm",
		vendor: "Example Hosting",
		endpoints: [VENDOR_HOST],
		sdk_version: "none: plain HTTPS",
		environment: "development",
		operations: {
			purchase: { effect: "write", method: "POST", host: VENDOR_HOST, path: "/v1/purchases" },
			lookup: { effect: "read", method: "GET", host: VENDOR_HOST, path: "/v1/purchases/{key}" },
			charges: { effect: "read", method: "GET", host: VENDOR_HOST, path: "/v1/charges", query: { created_gte: null, created_lt: null, starting_after: null } },
		},
		data_classes: ["business_internal", "payment_reference"],
		auth: { method: "api_key", secrets: ["vendor-api-key"], scopes: ["purchases"] },
		automated_access: { allowed: true, clause: "https://vendor.example/terms#api", checked_on: "2026-11-30" },
		price: "fixture",
		rate_limits: "fixture",
		retry: { idempotency: true, lookup: "lookup", max_landing_seconds: LANDING_SECONDS, key_lifetime_seconds: 86_400 },
		approvals: ["purchase"],
		audit_fields: ["provider_ref", "amount_cents"],
		usage_feed: { none: "a one-off purchase has no usage" },
		effects_feed: { operation: "charges" },
		account: { owner_login: "owner", recovery_email: "owner recovery address", owner_recoverable_verified_at: "2026-11-30T00:00:00.000Z" },
		bootstrap_steps: ["the owner created the account and attached the capped card"],
		expiry: "the key does not expire",
		revocation: "the owner revokes the key in the vendor's console",
		recovery: "the owner's login and recovery codes",
		...over,
	};
}

// What happens to one request: it lands at once, lands `late` ms after it was sent, or is dropped. Its response is
// delivered or lost.
export type Fate = { land: "now" | "never" | { late: number }; response: "delivered" | "lost" };
export type Chaos = (r: Request) => Fate;
export const reliable: Chaos = () => ({ land: "now", response: "delivered" });

type Charge = { ref: string; amount_cents: number; at: number };

export class FakeVendor implements Adapter, Transport {
	readonly manifest: Record<string, unknown>;
	// Every request that reached the provider, in order.
	readonly received: Request[] = [];
	// Every charge the provider made. A resent purchase lands as a second charge.
	readonly charges: Charge[] = [];
	private pending: (Charge & { lands: number })[] = [];
	private readonly clock: Clock;
	chaos: Chaos;
	// A text the provider echoes in every answer, such as a canary a G-25 test plants.
	echo = "";

	constructor(clock: Clock, chaos: Chaos = reliable, manifest = vendorManifest()) {
		this.clock = clock;
		this.chaos = chaos;
		this.manifest = manifest;
	}

	write(action: Action, key: string): Call {
		if (action.kind !== "purchase") throw new Error(`the fake vendor sells, and cannot run ${action.kind}`);
		return { operation: "purchase", params: {}, query: {}, body: { amount_cents: action.amount_cents, currency: action.currency, merchant: action.merchant }, key };
	}

	lookup(key: string): Call {
		return { operation: "lookup", params: { key }, query: {}, body: null, key: null };
	}

	read(call: Call, answer: unknown): Effect | null {
		const a = answer as { charge?: { ref: string; amount_cents: number } | null };
		if (call.operation !== "purchase" && call.operation !== "lookup") throw new Error(`unexpected answer to ${call.operation}`);
		return a.charge ? { provider_ref: a.charge.ref, amount_cents: a.charge.amount_cents } : null;
	}

	// The effects feed's window read: the charges made in [created_gte, created_lt), two to a page, each page after the
	// last charge of the one before.
	readonly effects = {
		window: (since: string, until: string): Call => ({ operation: "charges", params: {}, query: { created_gte: since, created_lt: until }, body: null, key: null }),
		read: (call: Call, answer: unknown) => {
			const a = answer as { data: Charge[]; has_more: boolean };
			const last = a.data.at(-1);
			return {
				effects: a.data.map((c) => ({ kind: "charge", ref: c.ref, at: new Date(c.at).toISOString(), amount_cents: c.amount_cents })),
				next: a.has_more && last ? { ...call, query: { ...call.query, starting_after: last.ref } } : null,
			};
		},
	};

	chargesFor(key: string): number {
		this.land();
		return this.charges.filter((c) => c.ref === key).length;
	}

	// Charges land in the order they were due.
	private land(): void {
		const now = this.clock.now();
		const due = this.pending.filter((p) => p.lands <= now);
		this.pending = this.pending.filter((p) => p.lands > now);
		for (const { lands: _, ...c } of due) this.charges.push(c);
	}

	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		this.land();
		const fate = this.chaos(r);
		const now = this.clock.now();
		const url = new URL(urlOf(r));
		if (r.method === "POST" && url.pathname === "/v1/purchases") {
			const charge = { ref: String(r.key), amount_cents: Number(r.body?.amount_cents), at: now };
			if (fate.land === "now") this.charges.push(charge);
			else if (fate.land !== "never") this.pending.push({ ...charge, lands: now + fate.land.late });
			if (fate.land !== "now" || fate.response === "lost") throw new NoResponse("no response from the fake vendor");
			return { charge, note: this.echo };
		}
		if (r.method === "GET" && url.pathname.startsWith("/v1/purchases/")) {
			if (fate.response === "lost") throw new NoResponse("no response from the fake vendor");
			const ref = decodeURIComponent(url.pathname.slice("/v1/purchases/".length));
			return { charge: this.charges.find((c) => c.ref === ref) ?? null, note: this.echo };
		}
		if (r.method === "GET" && url.pathname === "/v1/charges") {
			const from = Date.parse(r.query.created_gte ?? ""), to = Date.parse(r.query.created_lt ?? "");
			const window = this.charges.filter((c) => c.at >= from && c.at < to);
			const start = r.query.starting_after ? window.findIndex((c) => c.ref === r.query.starting_after) + 1 : 0;
			return { data: window.slice(start, start + 2), has_more: window.length > start + 2 };
		}
		throw new Error(`the fake vendor has no route ${r.method} ${r.path}`);
	}
}

// A fake bank that records every request it receives. The bank adapter's allowlist must keep every money-movement
// request from reaching it.
export class FakeBank implements Transport {
	readonly received: Request[] = [];
	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		return { ok: true };
	}
}

export const BANK_HOST = "api.fake-bank.example";

export function bankManifest(over: Record<string, unknown> = {}): Record<string, unknown> {
	return vendorManifest({
		provider: "bank",
		rail: "bank_transfer",
		vendor: "Fake Bank",
		endpoints: [BANK_HOST],
		// The bank token's reference in the treasury vault scope.
		auth: { method: "api_key", secrets: ["treasury/bank-token"], scopes: ["cards", "transactions:read"] },
		operations: {
			transactions: { effect: "read", method: "GET", host: BANK_HOST, path: "/v1/account/{account}/transactions" },
			card_create: { effect: "write", method: "POST", host: BANK_HOST, path: "/v1/cards" },
			card_lookup: { effect: "read", method: "GET", host: BANK_HOST, path: "/v1/cards/{key}" },
		},
		retry: { idempotency: true, lookup: "card_lookup", max_landing_seconds: 60, key_lifetime_seconds: 86_400 },
		effects_feed: { operation: "transactions" },
		...over,
	});
}
