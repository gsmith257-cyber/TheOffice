// The ledger's transactions on Postgres, run as office_control.
//
// Lock order: every transaction here calls append_event(), or records a treasury input, which calls
// lock_chain_heads(), before it writes or locks any journal entry, treasury, reservation, obligation
// or period row. Both lock both chain heads, accounting first, until commit, so these transactions
// queue on the heads instead of deadlocking on rows. Reads that come before it take no locks, and
// anything they decided is confirmed under the lock.
import { fixedApprovers } from "@theoffice/core/authority/kinds.ts";
import type { Cents } from "@theoffice/core/cents.ts";
import { type BusinessId, type DecisionId, type EventId, type JournalEntryId, type LegalEntityId, newId, type PolicyVersionId, type ReservationId, type RoleId, type SubscriptionId } from "@theoffice/core/ids.ts";
import type { EventKey, Instant, SuspenseKey } from "@theoffice/core/treasury/keys.ts";
import type pg from "pg";
import { type Input, within } from "../treasury/treasury.ts";
import { type AccountCode, CASH, isAccountCode, LIABILITIES, SUSPENSE } from "./chart.ts";
import { inferenceLinks, payInference } from "./inference.ts";
import { identifies, type Link, type Match, matchLine } from "./match.ts";
import { payoutLinks } from "./processor.ts";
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

// A refusal a caller can act on names its reason. The message says the rest.
export type RefusedReason = "cash_or_suspense_account" | "reservation_already_matched";
export class Refused extends Error {
	readonly reason: RefusedReason | undefined;
	constructor(message: string, reason?: RefusedReason) {
		super(message);
		this.reason = reason;
	}
}
// The world changed between the unlocked read and the lock. The import starts over, and a clearing is refused.
class Stale extends Refused {}

const periodOf = (date: IsoDate) => date.slice(0, 7);
const firstOfNextMonth = (date: IsoDate) => {
	const [year = 0, month = 0] = date.split("-").map(Number);
	return (month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`) as IsoDate;
};
const cents = (n: number) => n as Cents;
const dayOf = (date: IsoDate) => `${date}T00:00:00.000Z` as Instant;
export const pair = (debit: AccountCode, credit: AccountCode, amount: number, business: BusinessId | null = null): Leg[] => [
	{ account: debit, business, amount: cents(amount) },
	{ account: credit, business, amount: cents(-amount) },
];

export async function transaction<T>(db: Db, body: () => Promise<T>): Promise<T> {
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
export async function writeEntry(db: Db, ctx: Ctx, draft: Draft, extra: { cause?: EventId; reverses?: JournalEntryId; reviewer?: RoleId; decision?: DecisionId; reservation?: ReservationId; processor_event?: string; inference?: Record<string, number> } = {}): Promise<JournalEntryId> {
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

// Closes a month inside the caller's transaction, which commits or rolls back the close with its own work.
export async function closePeriodIn(db: Db, ctx: Ctx, period: string): Promise<EventId> {
	const event = await appendEvent(db, ctx, "period.closed", { period });
	await db.query("insert into closed_period (entity, period, event) values ($1, $2, $3)", [ctx.entity, period, event]);
	return event;
}

export const closePeriod = (db: Db, ctx: Ctx, period: string) => transaction(db, () => closePeriodIn(db, ctx, period));

// The owner's financing decision, recorded at bootstrap and for each later deposit. The financing
// chain matches the deposit whose description carries the reference, such as the sender's name as
// the bank prints it, within its window of the day the owner sends the transfer, and the deposit
// posts to owner financing in this legal form.
export async function recordFinancing(db: Db, ctx: Ctx, form: "equity" | "loan", amount: Cents, reference: string, on: IsoDate, session: object = {}): Promise<EventId> {
	if (!identifies(reference)) throw new Refused(`financing reference "${reference}" has fewer than three letters and digits, so no bank line can carry it`);
	return appendEvent(db, ctx, "financing.recorded", { form, amount, reference, on, ...session });
}

// A reservation is taken once a bank line explains it: an imported line matched it, or the
// Controller named it when clearing one. $1 is the entity.
export const TAKEN = `(exists (select from statement_line s where s.reservation = r.id)
	or exists (select from event e where e.entity = $1 and e.type = 'journal.posted' and e.payload ->> 'reservation' = r.id))`;

// The records each chain can match, read without locks.
async function loadLinks(db: Db, entity: LegalEntityId): Promise<Link[]> {
	// A payment's day is its receipt's, in UTC, a month later for each later month of a subscription, and its
	// reference is the merchant its request names. A reservation is the entity's when its own business is. A settled
	// reservation matches its actual amount, and an open one its reserved amount. A subscription offers only its
	// first open month, the one its next charge settles, and only while the subscription is live: active, due for
	// renewal, or cancelled with the month's day before its term's end
	// (docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses). A charge for an ended subscription, or for
	// a cancelled one past its end, matches no active subscription and goes to suspense (G-75). Company hosting's
	// reservations name no business and have no receipt, so none matches here: its bank line goes to suspense, and
	// the Controller names the reservation it covers (docs/spec/05-treasury.md#recurring-costs). The owner makes a
	// purchase by hand, so its receipt is the owner's answer, or, while the item still asks, the item itself. The
	// answer may come days after the purchase, so its charge may date from the first day it was asked.
	const purchases = await db.query<{ res: string; amount: string; rcp: string | null; paid_on: IsoDate | null; paid_from: IsoDate | null; req: string; account: string | null; merchant: string | null; business: BusinessId }>(
		`select r.id as res, (case when r.state = 'settled' then r.settled_cents else r.amount_cents end)::text as amount, c.id as rcp,
			to_char((c.recorded_at at time zone 'UTC') + make_interval(months => coalesce(r.month, 1) - 1), 'YYYY-MM-DD') as paid_on,
			to_char(((select min(e.at) from event e where e.type = 'owner.exception_opened' and e.payload ? 'by_hand' and e.payload ->> 'by_hand' = q.id) at time zone 'UTC') + make_interval(months => coalesce(r.month, 1) - 1), 'YYYY-MM-DD') as paid_from,
			q.id as req, q.action ->> 'account' as account, q.action ->> 'merchant' as merchant, r.business
		from reservation r
		join action_request q on q.id = r.action_request
		join business b on b.id = r.business
		left join lateral (select c.id, c.recorded_at from (
			select r.id, r.recorded_at from receipt r where r.action_request = q.id
			union all select e.id, e.at from event e where e.type = 'action.transitioned' and e.payload ->> 'trigger' = 'owner_did' and e.payload ->> 'action_request' = q.id
			union all select e.id, e.at from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.payload ? 'by_hand' and e.payload ->> 'by_hand' = q.id and o.cleared_at is null
			) c order by c.recorded_at, c.id collate "C" limit 1) c on true
		where b.entity = $1 and not ${TAKEN}
		and (r.state = 'settled' or (r.state = 'open' and (r.subscription is null or r.month = (select min(o.month) from reservation o where o.subscription = r.subscription and o.state = 'open'))))
		and (r.subscription is null or exists (select from subscription s where s.id = r.subscription and (s.state in ('active', 'renewal_due')
			or (s.state = 'cancelled' and (c.recorded_at at time zone 'UTC') + make_interval(months => coalesce(r.month, 1) - 1) < s.ends_on))))`,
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
			const [amount, business] = [cents(Number(r.amount)), r.business];
			return [
				{ ...record, step: "payment", key: r.res, amount, prev: r.rcp, business, on: r.paid_on, from: r.paid_from, reference: r.merchant },
				...(r.rcp ? [{ ...record, step: "vendor_invoice", key: r.rcp, amount, prev: r.req, business } satisfies Link] : []),
				{ ...record, step: "commitment", key: r.req, amount, prev: null, account: isAccountCode(r.account) ? r.account : null, business },
			];
		}),
		...financing.rows.map((r): Link => ({ ...record, step: "financing", key: r.id, amount: cents(Number(r.amount)), prev: null, business: null, on: r.day, reference: r.reference })),
		...(await payoutLinks(db, entity)),
		...(await inferenceLinks(db, entity)),
	];
}

// A line's own cash fields: the line's key, so a line records its cash input once, its size and its day.
const cashOf = (line: Pick<StatementLine, "key" | "amount" | "postedOn">) => ({ id: line.key as string as EventKey, amount: Math.abs(line.amount), at: dayOf(line.postedOn) });

// One treasury input in the caller's transaction, as the acting role. A key another import spent means it took the line.
async function record(db: Db, ctx: Ctx, input: Input): Promise<EventId> {
	const { outcome, event } = await within(db, ctx.entity, ctx.role).post(input);
	if (outcome.kind === "duplicate") throw new Stale(`treasury input ${input.id} was recorded by another import`);
	if (outcome.kind !== "applied" || !event) throw new Error(`treasury did not apply ${input.type} ${input.id}: ${JSON.stringify(outcome)}`);
	return event as EventId;
}

// The cash input of a debit that one of the entity's reservations explains, keyed by the line. An open
// reservation settles for the line's amount, a subscription's month through its monthly charge, and a
// settled one records nothing, because its settlement already lowered B. Then, under the chain heads,
// the reservation must be settled and taken by no other line, until commit. A match settles it for the
// line's amount. A reservation the Controller names may have settled for another amount, such as a
// receipt before a bank fee or an exchange rate: only the difference is a cash input, so B falls by
// what left the bank. A line above the settlement records debit.unmatched for the difference, and one
// below it deposit.cleared.
async function settleCharge(db: Db, ctx: Ctx, reservation: ReservationId, line: Pick<StatementLine, "key" | "amount" | "postedOn">, named = false): Promise<void> {
	const { rows } = await db.query<{ state: string; subscription: SubscriptionId | null }>(
		"select r.state, r.subscription from reservation r left join business b on b.id = r.business where r.id = $1 and coalesce(r.entity, b.entity) = $2",
		[reservation, ctx.entity],
	);
	const r = rows[0];
	if (!r) throw new Refused(`${ctx.entity} has no reservation ${reservation}`);
	const { id, amount, at } = cashOf(line);
	if (r.state === "open") {
		const t = within(db, ctx.entity, ctx.role);
		const { outcome } = r.subscription ? await t.charge({ key: id, subscription: r.subscription, amount, at }) : await t.settle({ key: id, reservation, amount, at });
		if (outcome.kind !== "applied") throw new Stale(`reservation ${reservation} did not settle for ${line.key}: ${JSON.stringify(outcome)}`);
	} else await db.query("select lock_chain_heads()");
	const held = await db.query<{ settled: string; taken: boolean }>(`select r.settled_cents::text as settled, ${TAKEN} as taken from reservation r where r.id = $2 and r.state = 'settled' for share`, [ctx.entity, reservation]);
	const h = held.rows[0];
	if (h?.taken) throw new Stale(`reservation ${reservation} is already matched to another bank line`, "reservation_already_matched");
	const settled = h ? Number(h.settled) : null;
	if (settled === null || (settled !== amount && !named)) throw new Stale(`reservation ${reservation} is not settled for ${amount} cents`);
	if (settled !== amount) await record(db, ctx, { type: amount > settled ? "debit.unmatched" : "deposit.cleared", id, amount: Math.abs(amount - settled), at });
}

// A line dated in a closed period posts on the first day of the next open period.
export async function firstOpenDay(db: Db, entity: LegalEntityId, day: IsoDate): Promise<IsoDate> {
	const { rows } = await db.query<{ period: string }>("select period from closed_period where entity = $1 and period >= $2", [entity, periodOf(day)]);
	const closed = new Set(rows.map((r) => r.period));
	let open = day;
	while (closed.has(periodOf(open))) open = firstOfNextMonth(open);
	return open;
}

export type ImportResult = { matched: number; suspense: number; duplicates: number };

// Each line posts once, in a transaction of its own, so a line that cannot post leaves the rest alone.
// asOf is the time the bank exported the statement, so it is no earlier than the statement's last line
// and no later than the database clock. Once every line has posted, the feed is synced as of then, unless
// it is synced as of then or later already, and then the subscription months a charge could not reserve
// while the feed was stale are reserved. An import that syncs nothing, such as a second import of the
// statement or an older export, reserves nothing, so no month is dated at an old export time.
export async function importStatement(db: Db, ctx: Ctx, lines: readonly StatementLine[], asOf: Instant, suspense: Assignee): Promise<ImportResult> {
	const at = Date.parse(asOf);
	const now = (await db.query<{ now: Date }>("select now()")).rows[0]?.now.getTime() ?? 0;
	if (!(at >= Math.max(...lines.map((l) => Date.parse(l.postedOn))) && at <= now)) throw new Refused(`statement export time ${asOf} is before its last line or after the database clock`);
	const result: ImportResult = { matched: 0, suspense: 0, duplicates: 0 };
	for (const line of lines) result[await importLine(db, ctx, line, suspense)]++;
	await transaction(db, async () => {
		await db.query("select lock_chain_heads()");
		const t = within(db, ctx.entity, ctx.role);
		const synced = `feed.synced/${asOf}` as EventKey;
		const later = await db.query("select from treasury where entity = $1 and (feed_as_of is null or feed_as_of < $2)", [ctx.entity, asOf]);
		if (!later.rowCount) return;
		await t.post({ type: "feed.synced", id: synced, at: asOf });
		await t.renew(synced, asOf);
	});
	return result;
}

// A line already imported changes nothing. A line whose period is open and that matches posts to its
// chain's accounts. Any other line, including one dated in a closed period, posts to suspense on its
// first open day, as an item for the Controller with a deadline. A lost race reads again and retries:
// another import took the line or its record, a period closed, or a matched reservation changed.
async function importLine(db: Db, ctx: Ctx, line: StatementLine, suspense: Assignee): Promise<keyof ImportResult> {
	for (let attempt = 1; ; attempt++) {
		const known = await db.query("select from statement_line where entity = $1 and key = $2", [ctx.entity, line.key]);
		if (known.rowCount) return "duplicates";
		const on = await firstOpenDay(db, ctx.entity, line.postedOn);
		const m = matchLine(line, await loadLinks(db, ctx.entity));
		try {
			return await transaction(db, () => postLine(db, ctx, line, m, on, suspense));
		} catch (e) {
			const { code, table } = e as { code?: string; table?: string };
			const raced = e instanceof Stale || (code === "23505" && table === "statement_line") || (code === "55000" && table === "closed_period");
			if (!raced || attempt === 3) throw e;
		}
	}
}

// A matched line records the cash input its chain explains: a credit is a deposit, and a debit settles
// the reservation or pays the inference obligation it matched. Any other line records none: it opens a suspense item, and the Controller's
// clearing records the cash input once the Controller has said what the line is.
async function postLine(db: Db, ctx: Ctx, line: StatementLine, m: Match, on: IsoDate, suspense: Assignee): Promise<"matched" | "suspense"> {
	const size = Math.abs(line.amount);
	const posted = m.kind === "matched" && on === line.postedOn ? m : null;
	const linked = (step: string) => posted?.links.find((l) => l.step === step)?.key ?? null;
	const payment = linked("payment") as ReservationId | null;
	const inference = linked("inference");
	let entry: JournalEntryId;
	if (posted) {
		if (line.amount > 0) await record(db, ctx, { type: "deposit.cleared", ...cashOf(line) });
		else if (payment) await settleCharge(db, ctx, payment, line);
		else if (inference) {
			if (!(await payInference(db, ctx, inference, cashOf(line)))) throw new Stale(`obligation ${inference} closed before ${line.key} paid it`);
		}
		else throw new Error(`debit ${line.key} matched ${posted.chain}, which pays nothing`);
		entry = await writeEntry(db, ctx, { effectiveOn: on, memo: `${posted.chain}: ${line.description}`, legs: pair(posted.debit, posted.credit, size, posted.business) });
	} else {
		const item = line.key as string as SuspenseKey;
		const cause = await record(db, ctx, { type: "suspense.opened", id: `${item}/suspense.opened` as EventKey, item, amount: size, at: dayOf(line.postedOn), ...suspense });
		const legs = line.amount < 0 ? pair(SUSPENSE, CASH, size) : pair(CASH, SUSPENSE, size);
		const memo = on === line.postedOn ? `suspense: ${line.description}` : `suspense, posted on ${line.postedOn} in a closed period: ${line.description}`;
		entry = await writeEntry(db, ctx, { effectiveOn: on, memo, legs }, { cause });
	}
	await db.query("insert into statement_line (entity, key, posted_on, amount_cents, description, entry, reservation, financing, payout) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
		ctx.entity,
		line.key,
		line.postedOn,
		line.amount,
		line.description,
		entry,
		payment,
		linked("financing"),
		linked("payout"),
	]);
	return posted ? "matched" : "suspense";
}

const OPEN_SUSPENSE = `select o.payload ->> 'item' as item, (o.payload ->> 'amount')::bigint as amount, o.payload ->> 'owner' as owner, o.payload ->> 'deadline' as deadline from event o
	where o.entity = $1 and o.type = 'suspense.opened'
	and not exists (select from event c where c.chain = o.chain and c.seq > o.seq and c.entity = o.entity and c.type = 'suspense.cleared' and c.payload ->> 'item' = o.payload ->> 'item')
	order by o.seq`;

export async function openSuspense(db: Db, entity: LegalEntityId): Promise<SuspenseItem[]> {
	return (await db.query<SuspenseItem>(OPEN_SUSPENSE, [entity])).rows.map((r) => ({ ...r, amount: cents(Number(r.amount)) }));
}

// Only the item's owner, the Controller, clears it, and the clearing reclassifies the line out of
// suspense into the account the owner found. The executor's database role cannot append
// suspense.cleared at all, so the payment executor never clears its own exception. The clearing
// records the cash input the Controller's classification implies, keyed by the line: a debit that
// pays a reservation the Controller names settles it, or, when it settled already, records only the
// difference between the line and the settlement, and
// any other debit is unmatched; a credit is a deposit, unless the Controller clears it to a liability,
// money cleared cash excludes. Then the subscription months a charge could not reserve while the item
// was open are reserved.
export const clearSuspense = (db: Db, ctx: Ctx, item: SuspenseKey, account: AccountCode, on: IsoDate, reservation?: ReservationId): Promise<JournalEntryId> =>
	transaction(db, () => clearSuspenseIn(db, ctx, item, account, on, reservation));

// clearSuspense inside the caller's transaction, which must undo everything it did when it throws.
export async function clearSuspenseIn(db: Db, ctx: Ctx, item: SuspenseKey, account: AccountCode, on: IsoDate, reservation?: ReservationId): Promise<JournalEntryId> {
	const found = await db.query<{ amount: string; posted_on: IsoDate }>("select amount_cents::text as amount, to_char(posted_on, 'YYYY-MM-DD') as posted_on from statement_line where entity = $1 and key = $2", [ctx.entity, item]);
	const row = found.rows[0];
	if (!row) throw new Refused(`suspense item ${item} is no imported statement line`);
	const line = { key: item as string as StatementLine["key"], amount: cents(Number(row.amount)), postedOn: row.posted_on };
	if (reservation && line.amount > 0) throw new Refused(`suspense item ${item} is a credit, and no reservation's charge`);
	// Cash and suspense say nothing about what the line is.
	if (account === CASH || account === SUSPENSE) throw new Refused(`suspense item ${item} cannot clear to ${account}, cash or suspense`, "cash_or_suspense_account");
	// Treasury applies the clearing only to an open item.
	const t = within(db, ctx.entity, ctx.role);
	const clearing = `${item}/suspense.cleared` as EventKey;
	const { outcome, event: cleared } = await t.post({ type: "suspense.cleared", id: clearing, item, at: dayOf(on) });
	if (outcome.kind !== "applied" || !cleared) throw new Refused(`suspense item ${item} is not open`);
	const opened = await db.query<{ owner: RoleId }>("select payload ->> 'owner' as owner from event where entity = $1 and type = 'suspense.opened' and payload ->> 'item' = $2", [ctx.entity, item]);
	const owner = opened.rows[0]?.owner;
	if (owner !== ctx.role) throw new Refused(`suspense item ${item} belongs to ${owner}, and ${ctx.role} cannot clear it`);
	if (reservation) await settleCharge(db, ctx, reservation, line, true);
	else if (line.amount < 0) await record(db, ctx, { type: "debit.unmatched", ...cashOf(line) });
	else if (!LIABILITIES.includes(account)) await record(db, ctx, { type: "deposit.cleared", ...cashOf(line) });
	await t.renew(clearing, dayOf(on));
	const size = Math.abs(line.amount);
	const legs = line.amount < 0 ? pair(account, SUSPENSE, size) : pair(SUSPENSE, account, size);
	return writeEntry(db, ctx, { effectiveOn: on, memo: `cleared from suspense: ${item}`, legs }, { cause: cleared as EventId, ...(reservation ? { reservation } : {}) });
}
