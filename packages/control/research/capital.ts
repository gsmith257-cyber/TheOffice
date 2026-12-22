// The weekly capital review's memo (docs/spec/10-research-and-ventures.md#capital-review, G-18). control computes the
// ranking: expected incremental cash per dollar committed, with holding cash always one of the options. It then marks
// the limits each option breaks, keeping the order. The CEO receives the memo and files it as `capital.memo` in that
// order. Nothing here writes money: the figures are reads of the treasury, the ledger and the event log.
import type pg from "pg";
import { type BusinessId, type ForecastId, type LegalEntityId, parseId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { derive } from "../../core/treasury/treasury.ts";
import { stateOn } from "../treasury/treasury.ts";
import { LIVE_PILOT } from "./market-test.ts";
import { isObject } from "./memo.ts";
import { actingAs, append, archive, type Ctx, type Db, Refusal, type ResearchPolicy, type Result, tx } from "./research.ts";

// One case of an option: the incremental operating cash over the forecast window, and its probability.
export type Case = { cash_cents: number; probability_bps: number };
// A proposed tranche, from a pitch (an idea) or for expanding an operating venture (a business).
export type Option = {
	subject: string;
	commitment_cents: number;
	cases: { low: Case; base: Case; high: Case };
	max_cash_at_risk_cents: number;
	next_evidence_days: number;
	// For early research: the cost of the test against the larger commitment its result could prevent.
	research?: { test_cost_cents: number; prevented_commitment_cents: number };
};
export const HOLD = "hold_cash";
export type Flag = "exceeds_free_cash" | "live_pilot_limit";
export type Ranked = { subject: string; commitment_cents: number; expected_cents: number; flags: Flag[] };
export type CapitalReason = "invalid_option" | "unknown_subject" | "not_in_pitch" | "not_current" | "not_permitted" | "hold_cash_missing" | "out_of_order" | "stale_review";

const int = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;
// The first key of o that is not one of keys.
const stray = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).find((k) => !keys.includes(k));

// A case, rebuilt from its two fields, or the path to refuse.
function parseCase(c: unknown, at: string): Case | string {
	if (!isObject(c) || !int(c.cash_cents, Number.MIN_SAFE_INTEGER) || !int(c.probability_bps, 0)) return at;
	const extra = stray(c, ["cash_cents", "probability_bps"]);
	return extra === undefined ? { cash_cents: c.cash_cents, probability_bps: c.probability_bps } : `${at}.${extra}`;
}

// An option holds its known fields and nothing else: an unknown key at any level is refused by its path. The option is
// rebuilt from the checked fields, so the memo and the forecast archive hold only what control checked.
export function parseOption(raw: unknown, i: number): Result<Option, CapitalReason> {
	const bad = (field: string): Result<Option, CapitalReason> => ({ ok: false, reason: "invalid_option", field: `options[${i}]${field && `.${field}`}` });
	if (!isObject(raw)) return bad("");
	const extra = stray(raw, ["subject", "commitment_cents", "cases", "max_cash_at_risk_cents", "next_evidence_days", "research"]);
	if (extra !== undefined) return bad(extra);
	if (typeof raw.subject !== "string" || !(parseId("idea", raw.subject).ok || parseId("business", raw.subject).ok)) return bad("subject");
	if (!int(raw.commitment_cents, 1)) return bad("commitment_cents");
	if (!isObject(raw.cases)) return bad("cases");
	const extraCase = stray(raw.cases, ["low", "base", "high"]);
	if (extraCase !== undefined) return bad(`cases.${extraCase}`);
	const cases = {} as Option["cases"];
	for (const k of ["low", "base", "high"] as const) {
		const c = parseCase(raw.cases[k], `cases.${k}`);
		if (typeof c === "string") return bad(c);
		cases[k] = c;
	}
	if (cases.low.probability_bps + cases.base.probability_bps + cases.high.probability_bps !== 10_000) return bad("cases");
	if (!int(raw.max_cash_at_risk_cents, 0)) return bad("max_cash_at_risk_cents");
	if (!int(raw.next_evidence_days, 1)) return bad("next_evidence_days");
	const option: Option = { subject: raw.subject, commitment_cents: raw.commitment_cents, cases, max_cash_at_risk_cents: raw.max_cash_at_risk_cents, next_evidence_days: raw.next_evidence_days };
	const r = raw.research;
	if (r === undefined) return { ok: true, value: option };
	if (!isObject(r) || !int(r.test_cost_cents, 0) || !int(r.prevented_commitment_cents, 0)) return bad("research");
	const extraCost = stray(r, ["test_cost_cents", "prevented_commitment_cents"]);
	if (extraCost !== undefined) return bad(`research.${extraCost}`);
	return { ok: true, value: { ...option, research: { test_cost_cents: r.test_cost_cents, prevented_commitment_cents: r.prevented_commitment_cents } } };
}

// The options in order, at most 100, one per subject: the ranking and the CEO's filed order name an option by its
// subject.
const MAX_OPTIONS = 100;
export function parseOptions(raw: unknown): Result<Option[], CapitalReason> {
	if (!Array.isArray(raw) || raw.length > MAX_OPTIONS) return { ok: false, reason: "invalid_option", field: "options" };
	const options: Option[] = [];
	const seen = new Set<string>();
	for (const [i, r] of raw.entries()) {
		const o = parseOption(r, i);
		if (!o.ok) return o;
		if (seen.has(o.value.subject)) return { ok: false, reason: "invalid_option", field: `options[${i}].subject` };
		seen.add(o.value.subject);
		options.push(o.value);
	}
	return { ok: true, value: options };
}

// Expected incremental cash in cents times 10,000, an exact integer.
const expected = (o: Option) => (["low", "base", "high"] as const).reduce((s, k) => s + BigInt(o.cases[k].cash_cents) * BigInt(o.cases[k].probability_bps), 0n);
const cents = (e: bigint) => Number(e / 10_000n);

// Rank by expected cash per dollar committed, highest first. Holding cash commits nothing and expects nothing, so its
// ratio is zero: an option ranks above it only when it expects to add cash. Ties put holding cash first, then subjects
// in order. Then walk the ranking and mark, without moving anything: an option whose commitment, added to the options
// above it that break no limit, exceeds free cash, and a new venture past the live-pilot limit.
export function rank(options: readonly Option[], room: { free_cash_cents: number; live_pilots: number }): Ranked[] {
	const rows = [{ subject: HOLD, e: 0n, c: 1n, commitment: 0 }, ...options.map((o) => ({ subject: o.subject, e: expected(o), c: BigInt(o.commitment_cents), commitment: o.commitment_cents }))];
	rows.sort((a, b) => {
		const d = b.e * a.c - a.e * b.c;
		if (d !== 0n) return d > 0n ? 1 : -1;
		if (a.subject === HOLD || b.subject === HOLD) return a.subject === HOLD ? -1 : 1;
		return a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0;
	});
	let committed = 0;
	let pilots = room.live_pilots;
	return rows.map((r) => {
		const flags: Flag[] = [];
		if (r.subject !== HOLD) {
			if (committed + r.commitment > room.free_cash_cents) flags.push("exceeds_free_cash");
			if (r.subject.startsWith("idea_") && pilots <= 0) flags.push("live_pilot_limit");
			if (!flags.length) {
				committed += r.commitment;
				if (r.subject.startsWith("idea_")) pilots--;
			}
		}
		return { subject: r.subject, commitment_cents: r.commitment, expected_cents: cents(r.e), flags };
	});
}

export type CapitalMemo = {
	at: Instant;
	// The latest treasury review, which set the reserve and the limit basis. Null when none has run.
	review: { event: string; at: Instant; age_hours: number } | null;
	treasury: { cleared_cents: number; reserve_cents: number; committed_cents: number; free_cash_cents: number; limit_basis_cents: number; envelopes: Record<string, number> };
	// Each venture's contribution to date from the ledger: revenue less refunds and direct costs, accounts 4000 to 5400.
	// The research business is not a venture: it is not listed, not counted as a live pilot, and not an option.
	ventures: { business: BusinessId; state: string; contribution_cents: number }[];
	live_pilots: { limit: number; live: number };
	options: Option[];
	ranking: Ranked[];
};

// The memo the CEO receives, read on c. Every number is read: the treasury's state, the latest treasury.reviewed event,
// and the ledger's postings. An option names an idea in Pitch or an operating venture to expand: expansion is a tranche
// release on an `operating` venture (docs/spec/03-domain-model.md#venture-lifecycle).
async function draftOn(c: Db, entity: LegalEntityId, policy: ResearchPolicy, options: Option[], at: Instant): Promise<CapitalMemo> {
	const known = await c.query(
		`select id, stage, null as state from idea where entity = $1 and id = any($2::text[])
		union all select id, null as stage, state from business where entity = $1 and not research and id = any($2::text[])`,
		[entity, options.map((o) => o.subject)],
	);
	for (const o of options) {
		const k = known.rows.find((r) => r.id === o.subject);
		if (!k) throw new Refusal<CapitalReason>("unknown_subject", o.subject);
		if (k.stage !== null && k.stage !== "pitch") throw new Refusal<CapitalReason>("not_in_pitch", o.subject);
		if (k.state !== null && k.state !== "operating") throw new Refusal<CapitalReason>("not_current", o.subject);
	}
	const review = (await c.query("select id, payload ->> 'at' as at from event where entity = $1 and type = 'treasury.reviewed' order by seq desc limit 1", [entity])).rows[0];
	const { state, policy: money } = await stateOn(c, entity, at);
	const ventures = await c.query(
		`select b.id as business, b.state, ${LIVE_PILOT("b")} as pilot, coalesce(-sum(p.amount_cents) filter (where p.account between '4000' and '5400'), 0)::bigint as contribution
		from business b left join posting p on p.business = b.id where b.entity = $1 and not b.research group by b.id, b.state order by b.id`,
		[entity],
	);
	const d = derive(state, money);
	const live = ventures.rows.filter((v) => v.pilot).length;
	return {
		at,
		review: review ? { event: review.id, at: review.at, age_hours: Math.floor((Date.parse(at) - Date.parse(review.at)) / 3_600_000) } : null,
		treasury: { cleared_cents: d.cleared, reserve_cents: d.reserveTarget, committed_cents: d.obligations, free_cash_cents: d.freeCash, limit_basis_cents: state.limitBasis, envelopes: d.envelopes },
		ventures: ventures.rows.map((v) => ({ business: v.business, state: v.state, contribution_cents: Number(v.contribution) })),
		live_pilots: { limit: policy.loop.wip.live_pilots, live },
		options,
		ranking: rank(options, { free_cash_cents: d.freeCash, live_pilots: policy.loop.wip.live_pilots - live }),
	};
}

// A draft for the CEO, read in one read-only snapshot. It writes nothing.
export async function draftCapitalMemo(pool: pg.Pool, entity: LegalEntityId, policy: ResearchPolicy, raw: readonly unknown[], at: Instant): Promise<Result<CapitalMemo, CapitalReason>> {
	const options = parseOptions(raw);
	if (!options.ok) return options;
	return tx(pool, (c) => draftOn(c, entity, policy, options.value, at), "read");
}

// The CEO files the memo. control drafts it again from the same options inside the filing transaction, which holds the
// chain heads, so no treasury review commits between the draft and the filing. It refuses a ranking without holding
// cash, one out of the computed order, and a memo that cites any treasury review but the latest. The filed memo is the
// computed one. Each option's cases go to the forecast archive in the same transaction.
export async function fileCapitalMemo(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy, m: { options: readonly unknown[]; ranking: readonly string[]; review: string | null }, at: Instant): Promise<Result<{ event: string; memo: CapitalMemo }, CapitalReason>> {
	const options = parseOptions(m.options);
	if (!options.ok) return options;
	// The computed ranking holds each option and holding cash, so a longer one is refused before the transaction.
	if (!Array.isArray(m.ranking) || m.ranking.length > options.value.length + 1 || !m.ranking.every((s) => typeof s === "string")) return { ok: false, reason: "invalid_option", field: "ranking" };
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["ceo"]);
		const memo = await draftOn(c, ctx.entity, policy, options.value, at);
		if (!m.ranking.includes(HOLD)) throw new Refusal<CapitalReason>("hold_cash_missing", "ranking");
		if (m.ranking.length !== memo.ranking.length || memo.ranking.some((r, i) => r.subject !== m.ranking[i])) throw new Refusal<CapitalReason>("out_of_order", "ranking");
		if (m.review !== (memo.review?.event ?? null)) throw new Refusal<CapitalReason>("stale_review", "review");
		for (const o of memo.options) await archive(c, ctx, o.subject, "capital", { ...o, expected_cents: cents(expected(o)) }, at);
		return { event: await append(c, ctx, "capital.memo", null, memo), memo };
	});
}

// G-18 reads a venture's option in the entity's latest filed capital memo from the forecast archive: the tranche it
// commits and its low case's incremental cash. Null when that memo has no option for the venture, or the option's
// commitment or low case's cash is not an integer, so a malformed forecast refuses as no option. fileCapitalMemo
// archives each option, with its forecast.archived event, and then appends capital.memo, all under the chain heads, so
// a memo's options are the forecast.archived events before it with no other capital.memo between. Migration 0040's
// proposal trigger reads the same way.
export const CAPITAL_OPTION_SQL = `with m as (select chain, seq from event where entity = $1 and type = 'capital.memo' order by seq desc limit 1)
	select f.id, f.prediction from m
	join event a on a.chain = m.chain and a.seq < m.seq and a.entity = $1 and a.type = 'forecast.archived' and a.payload ->> 'kind' = 'capital' and a.payload ->> 'subject' = $2
	join forecast f on f.id = a.payload ->> 'forecast'
	where not exists (select from event x where x.chain = m.chain and x.entity = $1 and x.type = 'capital.memo' and x.seq > a.seq and x.seq < m.seq)
	order by a.seq desc limit 1`;
export async function capitalOption(c: pg.ClientBase, entity: LegalEntityId, business: BusinessId): Promise<{ forecast: ForecastId; commitment_cents: number; low_cash_cents: number } | null> {
	const r = (await c.query(CAPITAL_OPTION_SQL, [entity, business])).rows[0];
	const commitment = r?.prediction.commitment_cents;
	const low = r?.prediction.cases?.low?.cash_cents;
	return Number.isSafeInteger(commitment) && Number.isSafeInteger(low) ? { forecast: r.id, commitment_cents: commitment, low_cash_cents: low } : null;
}
