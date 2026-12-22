// The entity's bank feed (docs/spec/05-treasury.md#bank-feed): the executor reads the one business checking account at
// Mercury with a Read Only token, and control imports what it answers. Nothing here writes. The token cannot send money
// or touch a card, and the manifest lists two reads, so requestFor builds no other request (G-57).
//
//   GET /api/v1/accounts                          each account with its currentBalance
//   GET /api/v1/account/{account}/transactions    a page of its transactions, oldest first
// (docs.mercury.com/reference/getaccounts and /listaccounttransactions, read 21 December 2026.)
//
// Every read is the account's whole history, so a line one read missed is in the next, and the answer can be checked:
// Mercury's currentBalance is "the sum of settled transactions on the account; ignores pending transactions", and a
// transaction has settled once it has a postedAt. The balance is read before and after the pages, and a read in which
// it moved starts again, so the lines and the balance are of one moment. control refuses lines that do not add up to it.
import { readFileSync } from "node:fs";
import type { BankStatement, BankTransaction } from "../../core/connector/bank.ts";
import { type Environment, type Manifest, parseManifest } from "../../core/connector/manifest.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, NoResponse, type Request, type Transport, urlOf } from "../../executor/connector.ts";

export const MERCURY = "mercury";
// The token's reference in the executor's own vault scope. The bank token that may touch cards (O-12) is another secret.
export const BANK_FEED_TOKEN = "treasury/bank-feed-token";
export const MERCURY_HOST = "api.mercury.com";
// Mercury's sandbox, which answers only tokens made in it (docs.mercury.com/docs/using-mercury-sandbox).
export const MERCURY_SANDBOX_HOST = "api-sandbox.mercury.com";

// The manifest for an environment: production reads the account, and any other the sandbox, on its own host.
export function mercuryManifest(environment: Environment): Manifest {
	const text = readFileSync(new URL("./manifest.json", import.meta.url), "utf8");
	const raw = JSON.parse(environment === "production" ? text : text.replaceAll(`"${MERCURY_HOST}"`, `"${MERCURY_SANDBOX_HOST}"`)) as object;
	const p = parseManifest({ ...raw, environment });
	if (!p.ok) throw new Error(`mercury's manifest: ${p.errors.join("; ")}`);
	return p.value;
}

// An error answer, with its HTTP status and never Mercury's text, which may quote the account.
export class MercuryError extends Error {
	readonly status: number;
	constructor(status: number, path: string) {
		super(`mercury: ${status} to GET ${path}`);
		this.status = status;
	}
}

export function mercuryTransport(fetchFn: typeof fetch = fetch, timeoutMs = 30_000): Transport {
	return {
		async send(r: Request): Promise<unknown> {
			let res: Response;
			let text: string;
			try {
				res = await fetchFn(urlOf(r), { method: r.method, headers: { authorization: `Bearer ${r.credential}`, accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
				text = await res.text();
			} catch (e) {
				throw new NoResponse(`mercury: no answer to GET ${r.path}: ${(e as Error).name}`);
			}
			if (res.status < 200 || res.status > 299) throw new MercuryError(res.status, r.path);
			return JSON.parse(text);
		},
	};
}

const PAGE = 1000;
// 100,000 transactions. An account past it needs a feed that keeps a cursor.
const MAX_PAGES = 100;
const TRIES = 3;
const DAY_MS = 86_400_000;

const bad = (what: string): never => {
	throw new Error(`mercury answered ${what}`);
};
const rows = (a: unknown, key: string): Record<string, unknown>[] => {
	const v = (a as Record<string, unknown> | null)?.[key];
	return Array.isArray(v) && v.every((x) => typeof x === "object" && x !== null) ? v : bad(`no list of ${key}`);
};
// Dollars as a JSON number, a multiple of 0.01, as whole cents.
export function centsOf(v: unknown): number {
	const cents = typeof v === "number" ? Math.round(v * 100) : NaN;
	if (!Number.isSafeInteger(cents) || Math.abs((v as number) * 100 - cents) > 1e-4) return bad("an amount that is not whole cents");
	return cents === 0 ? 0 : cents;
}
const instant = (v: unknown, what: string): Instant => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? (new Date(Date.parse(v)).toISOString() as Instant) : bad(`${what} that is no time`));
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

// The entity's one active checking account. The launch has one (05), so a second is refused rather than guessed at.
function checking(a: unknown): { id: string; opened: Instant; balance: number } {
	const found = rows(a, "accounts").filter((x) => x.type === "mercury" && x.status === "active" && x.kind === "checking");
	const [one] = found;
	if (!one || found.length > 1) return bad(`${found.length} active checking accounts, and the feed reads exactly one`);
	if (typeof one.id !== "string" || !/^[0-9a-f-]{36}$/i.test(one.id)) return bad("an account without its id");
	return { id: one.id, opened: instant(one.createdAt, "an account's createdAt"), balance: centsOf(one.currentBalance) };
}

// The line of a settled transaction, or null for one that has not posted: pending, or stopped before it moved anything.
// A transaction that posted and later failed or was reversed did move the balance, and its return is one of its own.
function line(t: Record<string, unknown>): BankTransaction | null {
	if (typeof t.id !== "string" || !t.id) return bad("a transaction without its id");
	if (t.postedAt === null || t.postedAt === undefined) return null;
	// The counterparty's name and the bank's own text, either of which carries what match.ts looks for.
	const parts = [text(t.counterpartyName), text(t.bankDescription)].filter(Boolean);
	return { id: t.id, posted_at: instant(t.postedAt, "a postedAt"), amount_cents: centsOf(t.amount), description: [...new Set(parts)].join(" ").slice(0, 300) || text(t.kind) || "no description" };
}

export function mercuryFeed(cfg: { send: (c: Call) => Promise<unknown>; now: () => number }): () => Promise<BankStatement> {
	const account = async () => checking(await cfg.send({ operation: "accounts.list", params: {}, query: {}, body: null, key: null }));
	async function history(of: { id: string; opened: Instant }): Promise<BankTransaction[]> {
		// Named, since Mercury's defaults are the last 30 days up to today. A day more at each end covers any zone's date.
		const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
		const range = { start: day(Date.parse(of.opened) - DAY_MS), end: day(cfg.now() + DAY_MS) };
		const seen = new Set<string>();
		const out: BankTransaction[] = [];
		for (let page = 0; page < MAX_PAGES; page++) {
			const got = rows(await cfg.send({ operation: "transactions.list", params: { account: of.id }, query: { ...range, offset: String(page * PAGE) }, body: null, key: null }), "transactions");
			for (const t of got) {
				const l = line(t);
				if (seen.has(String(t.id))) return bad("one transaction twice");
				seen.add(String(t.id));
				// A zero amount moves nothing, and the ledger holds no such line.
				if (l && l.amount_cents !== 0) out.push(l);
			}
			if (got.length < PAGE) return out;
		}
		return bad(`more than ${MAX_PAGES * PAGE} transactions`);
	}
	return async () => {
		let before = await account();
		for (let n = 0; n < TRIES; n++) {
			const transactions = await history(before);
			const after = await account();
			if (after.id === before.id && after.balance === before.balance) return { ok: true, bank: MERCURY, balance_cents: after.balance, transactions };
			before = after;
		}
		return bad(`a balance that moved during each of ${TRIES} reads`);
	};
}
