// Runs an API key pays for, in treasury and in the books (docs/spec/05-treasury.md#paid-inference), as office_control.
//
//   hold     one open obligation for what the providers may still be owed: what the books owe them, what runs cost since,
//            and what the month's cap has left, as far as free cash covers it
//   book     Dr 5300 Inference for each business, Cr 2400 Inference payable, for what its finished runs cost
//   bank     Dr 2400, Cr 1000, for a line that carries a provider's name and is no larger than the obligation (ledger.ts)
//
// The runner starts a run on an API key only while its ceiling fits in the cap this holds (packages/runner/ledger.ts).
import { type Cents, MICROS_PER_CENT } from "@theoffice/core/cents.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "@theoffice/core/ids.ts";
import type { EventKey, Instant, ObligationKey } from "@theoffice/core/treasury/keys.ts";
import { derive } from "@theoffice/core/treasury/treasury.ts";
import type pg from "pg";
import type { Tool, Trouble } from "../../runner/usage.ts";
import { stateOn, within } from "../treasury/treasury.ts";
import type { AccountCode } from "./chart.ts";
import { type Ctx, type Db, firstOpenDay, pair, transaction, writeEntry } from "./ledger.ts";
import type { Link } from "./match.ts";
import type { IsoDate } from "./statement.ts";

const PAYABLE: AccountCode = "2400";
const EXPENSE: AccountCode = "5300";
const KIND = "inference";
// The name each tool's provider goes by on a bank statement.
const PROVIDER: Record<Tool, string> = { "claude-code": "Anthropic", codex: "OpenAI" };

// What each business's runs cost in all, in millionths of a dollar. The company's own runs have the key "company".
type Totals = Record<string, number>;
// The calendar month in UTC, as the runner counts it (packages/runner/ledger.ts).
const monthOf = (at: Instant) => new Date(at).toISOString().slice(0, 7);
const centsOf = (micros: number) => Math.round(micros / MICROS_PER_CENT);
// The totals the last booking stood at. Each booking posts what the totals grew by, so rounding never adds up.
const booked = async (db: Db, entity: LegalEntityId): Promise<Totals> =>
	(await db.query("select payload -> 'inference' as totals from event where entity = $1 and type = 'journal.posted' and payload ? 'inference' order by seq desc limit 1", [entity])).rows[0]?.totals ?? {};

const post = async (db: Db, entity: LegalEntityId, role: RoleId | null, input: Parameters<ReturnType<typeof within>["post"]>[0]) => {
	const { outcome } = await within(db, entity, role).post(input);
	if (outcome.kind !== "applied") throw new Error(`treasury did not apply ${input.type} ${input.id}: ${JSON.stringify(outcome)}`);
};
async function open(db: Db, entity: LegalEntityId, role: RoleId | null, amount: number, at: Instant) {
	const obligation = newId("obligation");
	await post(db, entity, role, { type: "obligation.opened", id: `${obligation}/opened` as EventKey, obligation: obligation as unknown as ObligationKey, amount, at, kind: KIND });
}

type Held = { month: string; signed: number; cap: number; hold: number; standing: { id: string; amount: number } | null; changed: boolean };

// What treasury should hold at `at`, and whether that differs from what it holds. A run nothing ended, such as one its
// runner lost, counts its ceiling to the end of its month. No run goes on for a day.
async function due(db: Db, entity: LegalEntityId, at: Instant): Promise<Held> {
	const month = monthOf(at);
	const x = (
		await db.query(
			`select (select coalesce(-sum(p.amount_cents), 0) from posting p join journal_entry j on j.id = p.entry where j.entity = $1 and p.account = $3) as owed,
				coalesce(sum(u.cost_micros), 0) as cost,
				coalesce(sum(u.ceiling_micros) filter (where u.cost_micros is null and u.reserved_at >= least($2::timestamptz, $4::timestamptz - interval '1 day')), 0) as going,
				coalesce(sum(coalesce(u.cost_micros, u.ceiling_micros)) filter (where u.reserved_at >= $2), 0) as used
			from plan_usage u join agent_run r on r.id = u.run where r.entity = $1 and u.ceiling_micros is not null`,
			[entity, `${month}-01T00:00:00Z`, PAYABLE, at],
		)
	).rows[0];
	const standing = (await db.query<{ id: string; amount: string }>("select id, amount_cents as amount from obligation where entity = $1 and kind = $2 and closed_at is null", [entity, KIND])).rows[0];
	const row = (await db.query("select month, cap_cents, signed_cents from inference_budget where entity = $1", [entity])).rows[0];
	const { state, policy } = await stateOn(db, entity, at);
	const signed = policy.paid_inference_overage_cents_per_month;
	const inBooks = Object.values(await booked(db, entity)).reduce((n, micros) => n + centsOf(micros), 0);
	// Money already promised, whatever the cap says, then as much of the rest of the month's cap as free cash covers.
	const promised = (Number(x.owed) - inBooks) * MICROS_PER_CENT + Number(x.cost) + Number(x.going);
	const wanted = Math.max(0, signed * MICROS_PER_CENT - Number(x.used));
	const free = (derive(state, policy).freeCash + Number(standing?.amount ?? 0)) * MICROS_PER_CENT;
	const left = Math.min(wanted, Math.max(0, free - promised));
	const cap = left === wanted ? signed : Math.floor((Number(x.used) + left) / MICROS_PER_CENT);
	const hold = Math.max(0, Math.ceil((promised + left) / MICROS_PER_CENT));
	return {
		month,
		signed,
		cap,
		hold,
		standing: standing ? { id: standing.id, amount: Number(standing.amount) } : null,
		changed: hold !== Number(standing?.amount ?? 0) || row?.month !== month || Number(row.cap_cents) !== cap || Number(row.signed_cents) !== signed,
	};
}

// Brings the obligation and the cap the runner reads up to date. It does nothing while no account is an API key, and takes
// no lock while nothing changed. Like the loop's other steps it runs each minute.
export async function holdInference(pool: pg.Pool, entity: LegalEntityId, at: Instant): Promise<void> {
	const c = await pool.connect();
	try {
		if (!(await c.query("select from plan_account where billing = 'api_key' limit 1")).rowCount) return;
		if (!(await due(c, entity, at)).changed) return;
		await transaction(c, async () => {
			await c.query("select lock_chain_heads()");
			const x = await due(c, entity, at);
			if (x.hold !== (x.standing?.amount ?? 0)) {
				if (x.standing) await post(c, entity, null, { type: "obligation.cancelled", id: `${x.standing.id}/replaced` as EventKey, obligation: x.standing.id as unknown as ObligationKey, at });
				if (x.hold > 0) await open(c, entity, null, x.hold, at);
			}
			await c.query(
				`insert into inference_budget (entity, month, cap_cents, signed_cents, updated_at) values ($1, $2, $3, $4, $5)
				on conflict (entity) do update set month = excluded.month, cap_cents = excluded.cap_cents, signed_cents = excluded.signed_cents, updated_at = excluded.updated_at`,
				[entity, x.month, x.cap, x.signed, at],
			);
		});
	} finally {
		c.release();
	}
}

// The month so far, or null while no account is an API key.
export type Spend = {
	month: string;
	// What the month's ended runs cost, and the most the others may.
	spent_micros: number;
	going_micros: number;
	// The cap the owner signed and as much of it as treasury holds. Null until control's first pass of the month.
	held: { cap_cents: number; signed_cents: number } | null;
	accounts: { id: string; tool: Tool; trouble: Trouble | null; paused_until: Date | null }[];
};
export async function spendIn(db: Pick<pg.Pool, "query"> | Db, entity: LegalEntityId, at: Instant): Promise<Spend | null> {
	const accounts = (await db.query("select id, tool, trouble, case when paused_until > $1 then paused_until end as paused_until from plan_account where billing = 'api_key' order by route_order", [at])).rows;
	if (!accounts.length) return null;
	const month = monthOf(at);
	const used = await db.query(
		`select coalesce(sum(u.cost_micros), 0) as spent, coalesce(sum(u.ceiling_micros) filter (where u.cost_micros is null), 0) as going
		from plan_usage u join agent_run r on r.id = u.run where r.entity = $1 and u.ceiling_micros is not null and u.reserved_at >= $2`,
		[entity, `${month}-01T00:00:00Z`],
	);
	const held = (await db.query("select cap_cents, signed_cents from inference_budget where entity = $1 and month = $2", [entity, month])).rows[0];
	return { month, spent_micros: Number(used.rows[0].spent), going_micros: Number(used.rows[0].going), held: held ? { cap_cents: Number(held.cap_cents), signed_cents: Number(held.signed_cents) } : null, accounts };
}

// Books what each business's runs cost up to the end of `day` in the books' time zone, on that day or the first open one
// after it. A second booking of the same day posts nothing.
export async function bookInference(db: Db, ctx: Ctx, day: IsoDate, tz: string): Promise<void> {
	await transaction(db, async () => {
		await db.query("select lock_chain_heads()");
		const { rows } = await db.query<{ business: BusinessId | null; micros: string }>(
			`select r.business, sum(u.cost_micros) as micros from plan_usage u join agent_run a on a.id = u.run left join task r on r.id = a.task
			where a.entity = $1 and u.cost_micros > 0 and a.finished_at < (($2::date + 1)::timestamp at time zone $3) group by 1 order by 1 nulls first`,
			[ctx.entity, day, tz],
		);
		const before = await booked(db, ctx.entity);
		const totals: Totals = { ...before, ...Object.fromEntries(rows.map((r) => [r.business ?? "company", Number(r.micros)])) };
		const legs = rows.flatMap((r) => ((n) => (n > 0 ? pair(EXPENSE, PAYABLE, n, r.business) : []))(centsOf(Number(r.micros)) - centsOf(before[r.business ?? "company"] ?? 0)));
		if (legs.length) await writeEntry(db, ctx, { effectiveOn: await firstOpenDay(db, ctx.entity, day), memo: `inference: what runs on an API key cost to ${day}`, legs }, { inference: totals });
	});
}

// What a bank line that pays a provider can match: the open obligation, for any amount up to it, by the provider's name.
export async function inferenceLinks(db: Db, entity: LegalEntityId): Promise<Link[]> {
	const { rows } = await db.query<{ id: string; amount: string; tool: Tool; day: IsoDate }>(
		`select distinct o.id, o.amount_cents as amount, a.tool, to_char(now(), 'YYYY-MM-DD') as day from obligation o join plan_account a on a.billing = 'api_key'
		where o.entity = $1 and o.kind = $2 and o.closed_at is null`,
		[entity, KIND],
	);
	return rows.map((r) => ({ step: "inference", key: r.id, amount: Number(r.amount) as Cents, upTo: true, prev: null, account: null, business: null, on: r.day, reference: PROVIDER[r.tool] }));
}

// Pays part of the obligation from a bank line, in the caller's transaction, and holds the rest again. False when another
// import or step closed the obligation first.
export async function payInference(db: Db, ctx: Ctx, obligation: string, line: { id: EventKey; amount: number; at: Instant }): Promise<boolean> {
	const o = (await db.query<{ amount: string }>("select amount_cents as amount from obligation where id = $1 and closed_at is null", [obligation])).rows[0];
	const { outcome } = await within(db, ctx.entity, ctx.role).post({ type: "obligation.paid", obligation: obligation as unknown as ObligationKey, ...line });
	if (!o || outcome.kind !== "applied") return false;
	const rest = Number(o.amount) - line.amount;
	if (rest > 0) await open(db, ctx.entity, ctx.role, rest, line.at);
	return true;
}
