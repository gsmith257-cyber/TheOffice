// The ledger's transactions on Postgres, run as office_control.
//
// Lock order: every transaction here calls append_event() before it writes or locks any journal
// entry, reservation, obligation or period row. append_event() locks both chain heads, accounting
// first, until commit, so these transactions queue on the heads instead of deadlocking on rows.
// Reads that come before it take no locks, and anything they decided is confirmed under the lock.
import { fixedApprovers } from "@theoffice/core/authority/kinds.ts";
import type { Cents } from "@theoffice/core/cents.ts";
import { type BusinessId, type DecisionId, type EventId, type JournalEntryId, type LegalEntityId, newId, type PolicyVersionId, type RoleId } from "@theoffice/core/ids.ts";
import type { Instant, SuspenseKey } from "@theoffice/core/treasury/keys.ts";
import type pg from "pg";
import { type AccountCode, CASH, isAccountCode, SUSPENSE } from "./chart.ts";
import { identifies, type Link, type Match, matchLine } from "./match.ts";
import type { IsoDate, StatementLine } from "./statement.ts";

export type Db = pg.ClientBase;
// Who acts: the entity whose books these are, the policy in force, and the acting role.
export type Ctx = { entity: LegalEntityId; policyVersion: PolicyVersionId; role: RoleId };
// A posting's amount is signed: a debit is positive and a credit negative.
export type Leg = { account: AccountCode; business: BusinessId | null; amount: Cents };
export type Draft = { effectiveOn: IsoDate; memo: string; legs: readonly Leg[] };
export type SuspenseItem = { item: SuspenseKey; amount: Cents; owner: RoleId; deadline: Instant };
// Who owns the suspense items an import opens, and by when.
type Assignee = Pick<SuspenseItem, "owner" | "deadline">;

export class Refused extends Error {}
// The world changed between the unlocked read and the lock. The import starts over.
class Stale extends Error {}

const periodOf = (date: IsoDate) => date.slice(0, 7);
const firstOfNextMonth = (date: IsoDate) => {
	const [year = 0, month = 0] = date.split("-").map(Number);
	return (month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`) as IsoDate;
};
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
async function writeEntry(db: Db, ctx: Ctx, draft: Draft, extra: { cause?: EventId; reverses?: JournalEntryId; reviewer?: RoleId; decision?: DecisionId } = {}): Promise<JournalEntryId> {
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

// Entries are immutable. A correction reverses one of the entity's own entries in full and posts the
// replacement, both dated in the replacement's period. Its review is an unexpired approval by a role the
// action-kind registry lets decide `ledger.correction`, of the preparer's request naming the entry and
// the replacement. Migration 0007 refuses such a decision by any other role, and a reversing entry
// without one. Decisions are never updated, so the read needs no lock.
export async function correctEntry(db: Db, ctx: Ctx, original: JournalEntryId, replacement: Draft, decision: DecisionId) {
	const { rows } = await db.query<{ account: AccountCode; business: BusinessId | null; amount: string }>(
		"select p.account, p.business, p.amount_cents::text as amount from posting p join journal_entry j on j.id = p.entry where p.entry = $1 and j.entity = $2 order by p.line",
		[original, ctx.entity],
	);
	if (!rows.length) throw new Refused(`${ctx.entity} has no journal entry ${original}`);
	const review = await db.query<{ approver: RoleId }>(
		`select d.approver from decision d join action_request q on q.id = d.action_request join role r on r.id = d.approver
		where d.id = $1 and d.outcome = 'approved' and d.expires_at > now() and d.requester = $2 and r.name = any($5::text[])
		and q.action ->> 'kind' = 'ledger.correction' and q.action ->> 'entry' = $3 and q.action -> 'replacement' = $4::jsonb`,
		[decision, ctx.role, original, JSON.stringify(replacement), fixedApprovers("ledger.correction")],
	);
	const reviewer = review.rows[0]?.approver;
	if (!reviewer) throw new Refused(`decision ${decision} does not approve ${ctx.role}'s correction of ${original} with this replacement`);
	const legs = rows.map((r) => ({ account: r.account, business: r.business, amount: cents(-Number(r.amount)) }));
	return transaction(db, async () => {
		const reversal = await writeEntry(db, ctx, { effectiveOn: replacement.effectiveOn, memo: `Reverses ${original}`, legs }, { reverses: original, reviewer, decision });
		return { reversal, replacement: await writeEntry(db, ctx, replacement, { reviewer, decision }) };
	});
}

export const closePeriod = (db: Db, ctx: Ctx, period: string) =>
	transaction(db, async () => {
		const event = await appendEvent(db, ctx, "period.closed", { period });
		await db.query("insert into closed_period (entity, period, event) values ($1, $2, $3)", [ctx.entity, period, event]);
		return event;
	});

// The owner's financing decision, recorded at bootstrap and for each later deposit. The financing
// chain matches the deposit whose description carries the reference, such as the sender's name as
// the bank prints it, within its window of the day the owner sends the transfer, and the deposit
// posts to owner financing in this legal form.
export async function recordFinancing(db: Db, ctx: Ctx, form: "equity" | "loan", amount: Cents, reference: string, on: IsoDate) {
	if (!identifies(reference)) throw new Refused(`financing reference "${reference}" has fewer than three letters and digits, so no bank line can carry it`);
	return transaction(db, () => appendEvent(db, ctx, "financing.recorded", { form, amount, reference, on }));
}

// The records each chain can match, read without locks.
async function loadLinks(db: Db, entity: LegalEntityId): Promise<Link[]> {
	// A payment's day is its receipt's, in UTC, and its reference is the merchant its request names.
	// A reservation is the entity's when its task's business is. A task may name no business, and then
	// nothing in the schema says whose the reservation is, so it matches no entity's line.
	const purchases = await db.query<{ res: string; settled: string; rcp: string | null; paid_on: IsoDate | null; req: string; account: string | null; merchant: string | null; business: BusinessId | null }>(
		`select r.id as res, r.settled_cents::text as settled, c.id as rcp, to_char(c.recorded_at at time zone 'UTC', 'YYYY-MM-DD') as paid_on,
			q.id as req, q.action ->> 'account' as account, q.action ->> 'merchant' as merchant, t.business
		from reservation r
		join action_request q on q.id = r.action_request
		join task t on t.id = q.task
		join business b on b.id = t.business
		left join lateral (select c.id, c.recorded_at from receipt c where c.action_request = q.id order by c.recorded_at, c.id collate "C" limit 1) c on true
		where r.state = 'settled' and b.entity = $1 and not exists (select from statement_line s where s.reservation = r.id)`,
		[entity],
	);
	const financing = await db.query<{ id: string; amount: string; reference: string | null; day: IsoDate | null }>(
		`select e.id, e.payload ->> 'amount' as amount, e.payload ->> 'reference' as reference, e.payload ->> 'on' as day from event e
		where e.entity = $1 and e.type = 'financing.recorded' and not exists (select from statement_line s where s.financing = e.id)`,
		[entity],
	);
	const record = { account: null, on: null, reference: null };
	return [
		...purchases.rows.flatMap((r): Link[] => {
			const [amount, business] = [cents(Number(r.settled)), r.business];
			return [
				{ ...record, step: "payment", key: r.res, amount, prev: r.rcp, business, on: r.paid_on, reference: r.merchant },
				...(r.rcp ? [{ ...record, step: "vendor_invoice", key: r.rcp, amount, prev: r.req, business } satisfies Link] : []),
				{ ...record, step: "commitment", key: r.req, amount, prev: null, account: isAccountCode(r.account) ? r.account : null, business },
			];
		}),
		...financing.rows.map((r): Link => ({ ...record, step: "financing", key: r.id, amount: cents(Number(r.amount)), prev: null, business: null, on: r.day, reference: r.reference })),
	];
}

// Under the chain-head lock, confirm that a matched payment is still settled for that amount, and
// hold it so until commit.
async function confirmMatch(db: Db, m: Match) {
	const payment = m.kind === "matched" ? m.links.find((l) => l.step === "payment") : undefined;
	if (!payment) return;
	const { rowCount } = await db.query("select from reservation where id = $1 and state = 'settled' and settled_cents = $2 for share", [payment.key, payment.amount]);
	if (!rowCount) throw new Stale(`reservation ${payment.key} changed before the import locked it`);
}

// A line posts on its own day while that period is open, and otherwise on the first day of the next
// open period.
async function firstOpenDay(db: Db, entity: LegalEntityId, day: IsoDate): Promise<IsoDate> {
	const { rows } = await db.query<{ period: string }>("select period from closed_period where entity = $1 and period >= $2", [entity, periodOf(day)]);
	const closed = new Set(rows.map((r) => r.period));
	let open = day;
	while (closed.has(periodOf(open))) open = firstOfNextMonth(open);
	return open;
}

export type ImportResult = { matched: number; suspense: number; duplicates: number };

// Each line posts once, in a transaction of its own, so a line that cannot post leaves the rest alone.
export async function importStatement(db: Db, ctx: Ctx, lines: readonly StatementLine[], suspense: Assignee): Promise<ImportResult> {
	const result: ImportResult = { matched: 0, suspense: 0, duplicates: 0 };
	for (const line of lines) result[await importLine(db, ctx, line, suspense)]++;
	return result;
}

// A line already imported changes nothing. A line whose period is open and that matches posts to its
// chain's accounts. Any other line, including one dated in a closed period, posts to suspense on its
// first open day, as an item for the Controller with a deadline. A lost race reads again and retries:
// another import took the line or its record, a period closed, or a matched payment changed.
async function importLine(db: Db, ctx: Ctx, line: StatementLine, suspense: Assignee): Promise<keyof ImportResult> {
	for (let attempt = 1; ; attempt++) {
		const known = await db.query("select from statement_line where entity = $1 and key = $2", [ctx.entity, line.key]);
		if (known.rowCount) return "duplicates";
		const on = await firstOpenDay(db, ctx.entity, line.postedOn);
		const m: Match = on === line.postedOn ? matchLine(line, await loadLinks(db, ctx.entity)) : { kind: "unmatched", reason: "no_match" };
		try {
			await transaction(db, () => postLine(db, ctx, line, m, on, suspense));
			return m.kind === "matched" ? "matched" : "suspense";
		} catch (e) {
			const { code, table } = e as { code?: string; table?: string };
			const raced = e instanceof Stale || (code === "23505" && table === "statement_line") || (code === "55000" && table === "closed_period");
			if (!raced || attempt === 3) throw e;
		}
	}
}

async function postLine(db: Db, ctx: Ctx, line: StatementLine, m: Match, on: IsoDate, suspense: Assignee) {
	const size = Math.abs(line.amount);
	let entry: JournalEntryId;
	if (m.kind === "matched") {
		entry = await writeEntry(db, ctx, { effectiveOn: on, memo: `${m.chain}: ${line.description}`, legs: pair(m.debit, m.credit, size, m.business) });
	} else {
		const cause = await appendEvent(db, ctx, "suspense.opened", { item: line.key, amount: size, owner: suspense.owner, deadline: suspense.deadline });
		const legs = line.amount < 0 ? pair(SUSPENSE, CASH, size) : pair(CASH, SUSPENSE, size);
		const memo = on === line.postedOn ? `suspense: ${line.description}` : `suspense, posted on ${line.postedOn} in a closed period: ${line.description}`;
		entry = await writeEntry(db, ctx, { effectiveOn: on, memo, legs }, { cause });
	}
	await confirmMatch(db, m);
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
