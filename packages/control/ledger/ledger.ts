// The ledger's transactions on Postgres, run as office_control.
//
// Lock order: every transaction here calls append_event() before it writes or locks any journal
// entry, reservation, obligation or period row. append_event() locks both chain heads, accounting
// first, until commit, so these transactions queue on the heads instead of deadlocking on rows.
// Reads that come before it take no locks, and anything they decided is confirmed under the lock.
import type { Cents } from "@theoffice/core/cents.ts";
import { type BusinessId, type EventId, type JournalEntryId, type LegalEntityId, newId, type PolicyVersionId, type RoleId } from "@theoffice/core/ids.ts";
import type { Instant, SuspenseKey } from "@theoffice/core/treasury/keys.ts";
import type pg from "pg";
import { type AccountCode, CASH, isAccountCode, SUSPENSE } from "./chart.ts";
import { type Link, type Match, matchStatement } from "./match.ts";
import type { IsoDate, StatementLine } from "./statement.ts";

export type Db = pg.ClientBase;
// Who acts: the entity whose books these are, the policy in force, and the acting role.
export type Ctx = { entity: LegalEntityId; policyVersion: PolicyVersionId; role: RoleId };
// A posting's amount is signed: a debit is positive and a credit negative.
export type Leg = { account: AccountCode; business: BusinessId | null; amount: Cents };
export type Draft = { effectiveOn: IsoDate; memo: string; legs: readonly Leg[] };
export type SuspenseItem = { item: SuspenseKey; amount: Cents; owner: RoleId; deadline: Instant };

export class Refused extends Error {}
// The world changed between the unlocked read and the lock. The import starts over.
class Stale extends Error {}

const periodOf = (date: IsoDate) => date.slice(0, 7);
const cents = (n: number) => n as Cents;
const pair = (debit: AccountCode, credit: AccountCode, amount: number, business: BusinessId | null = null): Leg[] => [
	{ account: debit, business, amount: cents(amount) },
	{ account: credit, business, amount: cents(-amount) },
];

async function transaction<T>(db: Db, body: () => Promise<T>): Promise<T> {
	await db.query("begin");
	try {
		const result = await body();
		await db.query("commit");
		return result;
	} catch (e) {
		await db.query("rollback");
		throw e;
	}
}

async function appendEvent(db: Db, ctx: Ctx, type: string, payload: object, causation: EventId | null = null): Promise<EventId> {
	const id = newId("event");
	await db.query("select append_event($1, $2, $3, null, $4, $5::jsonb, $6, null, $7)", [id, type, ctx.entity, ctx.policyVersion, JSON.stringify(payload), ctx.role, causation]);
	return id;
}

// journal.posted first, so the entry's event takes the chain heads before the entry row exists.
async function writeEntry(db: Db, ctx: Ctx, draft: Draft, extra: { cause?: EventId; reverses?: JournalEntryId; reviewer?: RoleId } = {}): Promise<JournalEntryId> {
	const entry = newId("journal_entry");
	const postings = draft.legs;
	const { cause = null, ...links } = extra;
	const event = await appendEvent(db, ctx, "journal.posted", { entry, effective_on: draft.effectiveOn, memo: draft.memo, postings, ...links }, cause);
	await db.query("insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo, reverses) values ($1, $2, $3, $4, $5, $6, $7, $8)", [
		entry,
		ctx.entity,
		draft.effectiveOn,
		periodOf(draft.effectiveOn),
		event,
		ctx.policyVersion,
		draft.memo,
		extra.reverses ?? null,
	]);
	await db.query("insert into posting (entry, line, account, business, amount_cents) select $1, n, a, b, c from unnest($2::text[], $3::text[], $4::bigint[]) with ordinality t(a, b, c, n)", [
		entry,
		postings.map((p) => p.account),
		postings.map((p) => p.business),
		postings.map((p) => p.amount),
	]);
	return entry;
}

export const postEntry = (db: Db, ctx: Ctx, draft: Draft) => transaction(db, () => writeEntry(db, ctx, draft));

// Entries are immutable. A correction reverses the original in full and posts the replacement, both
// dated in the replacement's period, and a role other than the preparer reviews it.
export async function correctEntry(db: Db, ctx: Ctx, original: JournalEntryId, replacement: Draft, reviewer: RoleId) {
	if (reviewer === ctx.role) throw new Refused(`${reviewer} prepared this correction and cannot review it`);
	const { rows } = await db.query<{ account: AccountCode; business: BusinessId | null; amount: string }>(
		"select account, business, amount_cents::text as amount from posting where entry = $1 order by line",
		[original],
	);
	if (!rows.length) throw new Refused(`no journal entry ${original}`);
	const legs = rows.map((r) => ({ account: r.account, business: r.business, amount: cents(-Number(r.amount)) }));
	return transaction(db, async () => {
		const reversal = await writeEntry(db, ctx, { effectiveOn: replacement.effectiveOn, memo: `Reverses ${original}`, legs }, { reverses: original, reviewer });
		return { reversal, replacement: await writeEntry(db, ctx, replacement, { reviewer }) };
	});
}

export const closePeriod = (db: Db, ctx: Ctx, period: string) =>
	transaction(db, async () => {
		const event = await appendEvent(db, ctx, "period.closed", { period });
		await db.query("insert into closed_period (entity, period, event) values ($1, $2, $3)", [ctx.entity, period, event]);
		return event;
	});

// The owner's financing decision, recorded at bootstrap and for each later deposit. The financing
// chain matches the deposit to it, and the deposit posts to owner financing in this legal form.
export const recordFinancing = (db: Db, ctx: Ctx, form: "equity" | "loan", amount: Cents) =>
	transaction(db, () => appendEvent(db, ctx, "financing.recorded", { form, amount }));

// The records each chain can match, read without locks.
async function loadLinks(db: Db, entity: LegalEntityId): Promise<Link[]> {
	const purchases = await db.query<{ res: string; settled: string; rcp: string | null; req: string; account: string | null; business: BusinessId | null }>(
		`select r.id as res, r.settled_cents::text as settled, (select c.id from receipt c where c.action_request = q.id order by c.recorded_at, c.id collate "C" limit 1) as rcp,
			q.id as req, q.action ->> 'account' as account, t.business
		from reservation r
		join action_request q on q.id = r.action_request
		join task t on t.id = q.task
		left join business b on b.id = t.business
		where r.state = 'settled' and coalesce(b.entity, $1) = $1 and not exists (select from statement_line s where s.reservation = r.id)`,
		[entity],
	);
	const financing = await db.query<{ id: string; amount: string }>(
		`select e.id, e.payload ->> 'amount' as amount from event e
		where e.entity = $1 and e.type = 'financing.recorded' and not exists (select from statement_line s where s.financing = e.id)`,
		[entity],
	);
	return [
		...purchases.rows.flatMap((r): Link[] => {
			const amount = cents(Number(r.settled));
			return [
				{ step: "payment", key: r.res, amount, prev: r.rcp, account: null, business: r.business },
				...(r.rcp ? [{ step: "vendor_invoice", key: r.rcp, amount, prev: r.req, account: null, business: r.business } satisfies Link] : []),
				{ step: "commitment", key: r.req, amount, prev: null, account: isAccountCode(r.account) ? r.account : null, business: r.business },
			];
		}),
		...financing.rows.map((r): Link => ({ step: "financing", key: r.id, amount: cents(Number(r.amount)), prev: null, account: null, business: null })),
	];
}

// Under the chain-head lock, confirm that each matched payment is still settled for that amount,
// and hold it so until commit.
async function confirmMatches(db: Db, matches: readonly Match[]) {
	for (const m of matches) {
		const payment = m.kind === "matched" ? m.links.find((l) => l.step === "payment") : undefined;
		if (!payment) continue;
		const { rowCount } = await db.query("select from reservation where id = $1 and state = 'settled' and settled_cents = $2 for share", [payment.key, payment.amount]);
		if (!rowCount) throw new Stale(`reservation ${payment.key} changed before the import locked it`);
	}
}

export type ImportResult = { matched: number; suspense: number; duplicates: number };

// Post each new line once: a matched line to its chain's accounts, any other line to suspense, as an
// item for the controller with a deadline. A line already imported changes nothing.
export async function importStatement(db: Db, ctx: Ctx, lines: readonly StatementLine[], suspense: { owner: RoleId; deadline: Instant }): Promise<ImportResult> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await transaction(db, () => importOnce(db, ctx, lines, suspense));
		} catch (e) {
			const raced = e instanceof Stale || ((e as { code?: string }).code === "23505" && (e as { table?: string }).table === "statement_line");
			if (!raced || attempt === 3) throw e;
		}
	}
}

async function importOnce(db: Db, ctx: Ctx, lines: readonly StatementLine[], suspense: { owner: RoleId; deadline: Instant }): Promise<ImportResult> {
	const known = await db.query<{ key: string }>("select key from statement_line where entity = $1 and key = any($2::text[])", [ctx.entity, lines.map((l) => l.key)]);
	const done = new Set(known.rows.map((r) => r.key));
	const fresh = lines.filter((l) => !done.has(l.key));
	const matches = matchStatement(fresh, await loadLinks(db, ctx.entity));
	for (const [i, line] of fresh.entries()) {
		const m = matches[i] ?? { kind: "unmatched" };
		const size = Math.abs(line.amount);
		let entry: JournalEntryId;
		if (m.kind === "matched") {
			entry = await writeEntry(db, ctx, { effectiveOn: line.postedOn, memo: `${m.chain}: ${line.description}`, legs: pair(m.debit, m.credit, size, m.business) });
		} else {
			const cause = await appendEvent(db, ctx, "suspense.opened", { item: line.key, amount: size, owner: suspense.owner, deadline: suspense.deadline });
			const legs = line.amount < 0 ? pair(SUSPENSE, CASH, size) : pair(CASH, SUSPENSE, size);
			entry = await writeEntry(db, ctx, { effectiveOn: line.postedOn, memo: `suspense: ${line.description}`, legs }, { cause });
		}
		const linked = (step: string) => (m.kind === "matched" ? (m.links.find((l) => l.step === step)?.key ?? null) : null);
		await db.query("insert into statement_line (entity, key, posted_on, amount_cents, description, entry, reservation, financing) values ($1, $2, $3, $4, $5, $6, $7, $8)", [
			ctx.entity,
			line.key,
			line.postedOn,
			line.amount,
			line.description,
			entry,
			linked("payment"),
			linked("financing"),
		]);
	}
	await confirmMatches(db, matches);
	const matched = matches.filter((m) => m.kind === "matched").length;
	return { matched, suspense: fresh.length - matched, duplicates: lines.length - fresh.length };
}

const OPEN_SUSPENSE = `select o.payload from event o
	where o.entity = $1 and o.type = 'suspense.opened'
	and not exists (select from event c where c.chain = o.chain and c.seq > o.seq and c.entity = o.entity and c.type = 'suspense.cleared' and c.payload ->> 'item' = o.payload ->> 'item')
	order by o.seq`;

export async function openSuspense(db: Db, entity: LegalEntityId): Promise<SuspenseItem[]> {
	return (await db.query<{ payload: SuspenseItem }>(OPEN_SUSPENSE, [entity])).rows.map((r) => r.payload);
}

// Only the item's owner, the Controller, clears it, and the clearing reclassifies the line out of
// suspense into the account the owner found. The executor's database role cannot append
// suspense.cleared at all, so the payment executor never clears its own exception.
export async function clearSuspense(db: Db, ctx: Ctx, item: SuspenseKey, account: AccountCode, on: IsoDate): Promise<JournalEntryId> {
	const line = await db.query<{ amount: string }>("select amount_cents::text as amount from statement_line where entity = $1 and key = $2", [ctx.entity, item]);
	const amount = Number(line.rows[0]?.amount ?? 0);
	if (!amount) throw new Refused(`suspense item ${item} is no imported statement line`);
	return transaction(db, async () => {
		const cleared = await appendEvent(db, ctx, "suspense.cleared", { item });
		// Under the lock: the item was open until this clearing, which is the only one after it.
		const opened = await db.query<{ owner: RoleId }>(
			`select o.payload ->> 'owner' as owner from event o where o.entity = $1 and o.type = 'suspense.opened' and o.payload ->> 'item' = $2
			and (select count(*) from event c where c.chain = o.chain and c.seq > o.seq and c.entity = o.entity and c.type = 'suspense.cleared' and c.payload ->> 'item' = $2) = 1`,
			[ctx.entity, item],
		);
		const owner = opened.rows[0]?.owner;
		if (!owner) throw new Refused(`suspense item ${item} is not open`);
		if (owner !== ctx.role) throw new Refused(`suspense item ${item} belongs to ${owner}, and ${ctx.role} cannot clear it`);
		const size = Math.abs(amount);
		const legs = amount < 0 ? pair(account, SUSPENSE, size) : pair(SUSPENSE, account, size);
		return writeEntry(db, ctx, { effectiveOn: on, memo: `cleared from suspense: ${item}`, legs }, { cause: cleared });
	});
}
