// Mercury's API as far as the feed reads it, in memory: one checking account whose currentBalance is the sum of its
// posted transactions, as Mercury defines it. It answers a request built by the real transport or by requestFor.
import { type Request, type Transport } from "../../executor/connector.ts";
import { MercuryError } from "./feed.ts";

export type FakeTransaction = { id: string; amount: number; status: string; createdAt: string; postedAt: string | null; counterpartyName: string; bankDescription: string | null; kind: string };

export class FakeMercury implements Transport {
	readonly received: Request[] = [];
	readonly transactions: FakeTransaction[] = [];
	readonly account = { id: "0b9e4c1a-0000-4000-8000-00000000b001", createdAt: "2026-01-05T00:00:00Z" };
	// Accounts beside the checking account, such as a savings account.
	others: Record<string, unknown>[] = [];
	// What the balance is off by, for a read control must refuse.
	drift = 0;
	readonly token: string;
	constructor(token: string) {
		this.token = token;
	}
	// A transaction of `cents`, posted at `at`, or pending when `at` is null.
	add(id: string, cents: number, at: string | null, counterparty: string, over: Partial<FakeTransaction> = {}): FakeTransaction {
		const t = { id, amount: cents / 100, status: at === null ? "pending" : "sent", createdAt: at ?? this.account.createdAt, postedAt: at, counterpartyName: counterparty, bankDescription: null, kind: cents > 0 ? "externalTransfer" : "debitCardTransaction", ...over };
		this.transactions.push(t);
		return t;
	}
	// The account's transactions as text, which a restarted process's fake loads, as a bank keeps its own.
	save(): string {
		return JSON.stringify(this.transactions);
	}
	load(saved: string): void {
		this.transactions.splice(0, this.transactions.length, ...(JSON.parse(saved) as FakeTransaction[]));
	}
	balance(): number {
		return (this.transactions.filter((t) => t.postedAt !== null).reduce((sum, t) => sum + Math.round(t.amount * 100), 0) + this.drift) / 100;
	}
	async send(r: Request): Promise<unknown> {
		this.received.push(r);
		if (r.credential !== this.token) throw new MercuryError(401, r.path);
		if (r.path === "/api/v1/accounts")
			return {
				accounts: [
					{ id: this.account.id, accountNumber: "000000000000", routingNumber: "000000000", name: "Operating", status: "active", type: "mercury", kind: "checking", createdAt: this.account.createdAt, availableBalance: this.balance(), currentBalance: this.balance() },
					...this.others,
				],
				page: {},
			};
		if (r.path !== `/api/v1/account/${this.account.id}/transactions`) throw new MercuryError(404, r.path);
		const from = Number(r.query.offset ?? 0);
		const inRange = this.transactions.filter((t) => t.createdAt.slice(0, 10) >= (r.query.start ?? "") && t.createdAt.slice(0, 10) <= (r.query.end ?? "9999"));
		return { total: inRange.length, transactions: inRange.slice(from, from + Number(r.query.limit ?? 1000)) };
	}
}
