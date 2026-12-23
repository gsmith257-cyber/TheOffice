// Compliance cases on Postgres, as office_control (docs/spec/03-domain-model.md#compliance-case-lifecycle, G-48).
// A case's facts are its case.opened payload. Opening a case that names an affected action kind holds that action
// class for the business in the same transaction; the hold.placed payload names the case. Every call acts only on a
// case of its own entity, and opens one only on a business of it. An open case is decided only under reviewed
// playbooks that match it, with the outcome they give, and a referred case only by the human decision the owner
// records. A launch case is neither: only a gate run decides one (gate.ts), so these calls refuse to decide or refer
// it. Allow and allow with conditions release the case's holds and record the conditions on the release; block and a
// referral keep them. A decided case reopens at its review date and when a source it cites changes, and holds its
// action again.
//
// Lock order: every transaction calls lock_chain_heads() first (docs/spec/17-audit-and-transcripts.md).
import type pg from "pg";
import type { ActionKind } from "../../core/authority/kinds.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { addDays, dayOf } from "../loop/cycles.ts";
import { type TermsFacts, VENDOR_TERMS } from "../research/terms.ts";
import { decides, IN_FORCE, LAUNCH } from "./playbook.ts";

export type Db = pg.PoolClient;
// Who acts: policy's automatic case work runs as the compliance role, which may place and release compliance holds.
// `tz` is the loop's IANA time zone, the one whoever composes control passes to the loop: a review date is a day there.
export type Ctx = { entity: LegalEntityId; policyVersion: string; role: RoleId; tz: string };
export type CaseState = "open" | "referred" | "decided";
export type Outcome = "allow" | "allow_with_conditions" | "block";
// What a case records (docs/spec/11-legal-compliance.md#one-role-several-playbooks). `reason` is its trigger, which a
// case playbook matches; `authorities` are the sources it cites, by id in playbooks/sources.json.
export type Facts = { reason: string; activity: string; authorities: readonly string[]; affected: ActionKind | null; review_on: string } & Record<string, unknown>;
// Who a referral goes to, and so who makes the human decision on it.
const REFEREES = ["counsel", "accountant", "owner"] as const;
export type Referee = (typeof REFEREES)[number];
// The human decision on a referred case: who decided it, by name, and the day. The owner records it.
export type HumanDecision = { by: Referee; name: string; decided_on: string };
// An open case's decision names the reviewed playbooks it applied, as `id@version`; a referred case's, the human one.
export type Decision = { outcome: Outcome; conditions: readonly string[]; review_on: string } & ({ playbooks: readonly string[] } | { human: HumanDecision }) & Record<string, unknown>;

// A review date: the local day `days` after the day of `at` in the time zone `tz`, as reopenDue reads it.
export const dayAfter = (at: Instant, days: number, tz: string): string => addDays(dayOf(Date.parse(at), tz), days);

// What launch.ts refuses of an offer a GM files, and of the gate run Compliance asks for.
export type OfferRefusal = "venture_closing" | "service_terms_mismatch" | "offer_replaced" | "no_offer_filed" | "unknown_preview_check" | "preview_not_passed" | "preview_replaced" | "terms_outdated";

export class CaseRefused extends Error {
	readonly reason: "unknown_case" | "unknown_business" | "wrong_state" | "launch_case" | "wrong_referral" | "no_matching_playbook" | "no_human_decision" | "terms_facts_missing" | OfferRefusal;
	constructor(reason: CaseRefused["reason"], id: string) {
		super(`${reason}: ${id}`);
		this.reason = reason;
	}
}

// The calendar day an instant falls on `hours` east of UTC, or null when that is no instant a Date holds.
const dayAt = (t: number, hours: number): string | null => {
	const d = new Date(t + hours * 3_600_000);
	return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

// A human decision on a case referred to `referral.to` at `referral.at`, recorded at `at`: by that person, whom
// referCase took only from REFEREES, with a name, on a real calendar day from the day of the referral to the day of the
// record, each as days anywhere on Earth (UTC-12 and UTC+14), since the person deciding need not be in the loop's time
// zone. A referral with no instant, or a record at none, bounds no day, so it takes no decision.
const isHuman = (h: unknown, referral: { to: unknown; at: unknown } | undefined, at: Instant): h is HumanDecision => {
	const x = h as Record<keyof HumanDecision, unknown> | null | undefined;
	const on = x?.decided_on;
	const day = Date.parse(`${on}T00:00:00.000Z`);
	const from = dayAt(Date.parse(String(referral?.at)), -12);
	const until = dayAt(Date.parse(at), 14);
	return (
		!!x &&
		!!referral &&
		x.by === referral.to &&
		typeof x.name === "string" &&
		x.name.trim() !== "" &&
		!Number.isNaN(day) &&
		new Date(day).toISOString().slice(0, 10) === on &&
		from !== null &&
		until !== null &&
		on >= from &&
		on <= until
	);
};

// Why the acting role may not make this decision on a case in this state, or null when it may. The owner is the role
// named owner, as the authority's hold release reads it: roles carry no entity, and load() checked the case's.
async function refusal(c: Db, ctx: Ctx, id: string, k: Row, d: Decision, at: Instant): Promise<CaseRefused["reason"] | null> {
	if (k.facts.reason === LAUNCH) return "launch_case";
	if (k.state === "decided") return "wrong_state";
	if (k.state === "open") return decides(IN_FORCE, k.facts, d) ? null : "no_matching_playbook";
	const owner = (await c.query("select from role where id = $1 and name = 'owner'", [ctx.role])).rowCount === 1;
	const referral = (await c.query("select payload ->> 'to' as to, payload ->> 'at' as at from event where type = 'case.referred' and payload ->> 'case' = $1 order by seq desc limit 1", [id])).rows[0];
	return owner && isHuman(d.human, referral, at) ? null : "no_human_decision";
}

export async function tx<T>(pool: pg.Pool, body: (c: Db) => Promise<T>): Promise<T> {
	const c = await pool.connect();
	try {
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		const value = await body(c);
		await c.query("commit");
		return value;
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}

export async function append(c: Db, ctx: Ctx, type: string, business: BusinessId | null, payload: object): Promise<void> {
	await c.query("select append_event($1, $2, $3, $4, $5, $6::jsonb, $7)", [newId("event"), type, ctx.entity, business, ctx.policyVersion, JSON.stringify(payload), ctx.role]);
}

async function hold(c: Db, ctx: Ctx, id: string, business: BusinessId, kind: ActionKind, at: Instant): Promise<string> {
	const h = newId("hold");
	await c.query("insert into hold (id, scope, scope_ref, class, placed_by, kind, placed_at) values ($1, 'action_class', $2, 'compliance', $3, $4, $5)", [h, business, ctx.role, kind, at]);
	await append(c, ctx, "hold.placed", business, { hold: h, scope: { scope: "action_class", business, kind }, class: "compliance", case: id });
	return h;
}

// A case of the entity. A case of another entity is no case of the caller's, whatever its role.
type Row = { business: BusinessId; state: CaseState; facts: Facts };
async function load(c: Db | pg.Pool, entity: LegalEntityId, id: string, lock: boolean): Promise<Row> {
	const r = (
		await c.query(
			`select c.business, c.state, e.payload as facts from compliance_case c join event e on e.type = 'case.opened' and e.payload ->> 'case' = c.id
			where c.id = $1 and e.entity = $2${lock ? " for update of c" : ""}`,
			[id, entity],
		)
	).rows[0];
	if (!r) throw new CaseRefused("unknown_case", id);
	return r as Row;
}

export const caseState = async (c: Db | pg.Pool, entity: LegalEntityId, id: string): Promise<CaseState> => (await load(c, entity, id, false)).state;

export async function openCase(c: Db, ctx: Ctx, business: BusinessId, facts: Facts, at: Instant): Promise<{ case: string; hold: string | null }> {
	if ((await c.query("select from business where id = $1 and entity = $2", [business, ctx.entity])).rowCount !== 1) throw new CaseRefused("unknown_business", business);
	const id = newId("compliance_case");
	await c.query("insert into compliance_case (id, business, review_on) values ($1, $2, $3)", [id, business, facts.review_on]);
	await append(c, ctx, "case.opened", business, { ...facts, case: id });
	return { case: id, hold: facts.affected ? await hold(c, ctx, id, business, facts.affected, at) : null };
}

const activeHolds = async (c: Db, id: string): Promise<string[]> =>
	(await c.query("select h.id from hold h join event e on e.type = 'hold.placed' and e.payload ->> 'hold' = h.id where e.payload ->> 'case' = $1 and h.released_at is null", [id])).rows.map((r) => String(r.id));

export async function decideCase(c: Db, ctx: Ctx, id: string, d: Decision, at: Instant): Promise<void> {
	const k = await load(c, ctx.entity, id, true);
	const refused = await refusal(c, ctx, id, k, d, at);
	if (refused) throw new CaseRefused(refused, id);
	await c.query("update compliance_case set state = 'decided', review_on = $2 where id = $1", [id, d.review_on]);
	await append(c, ctx, "case.decided", k.business, { ...d, case: id });
	if (d.outcome === "block") return;
	for (const h of await activeHolds(c, id)) {
		await c.query("update hold set released_at = $2, released_by = $3 where id = $1", [h, at, ctx.role]);
		await append(c, ctx, "hold.released", k.business, { hold: h, case: id, conditions: d.conditions });
	}
}

// A referral goes to counsel, the accountant or the owner as an owner exception; the action stays held until the human
// decision. It records when it was made, the earliest day that decision may carry.
export async function referCase(c: Db, ctx: Ctx, id: string, r: { to: Referee; reason: string }, at: Instant): Promise<void> {
	const k = await load(c, ctx.entity, id, true);
	if (k.facts.reason === LAUNCH) throw new CaseRefused("launch_case", id);
	if (!REFEREES.includes(r.to)) throw new CaseRefused("wrong_referral", id);
	if (k.state !== "open") throw new CaseRefused("wrong_state", id);
	await c.query("update compliance_case set state = 'referred' where id = $1", [id]);
	await append(c, ctx, "case.referred", k.business, { case: id, to: r.to, reason: r.reason, at });
	const ox = newId("owner_exception");
	const act = `${r.to === "owner" ? "Decide" : `Get ${r.to === "counsel" ? "counsel's" : "the accountant's"} decision on`} compliance case ${id}: ${r.reason}`;
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3, $4)", [ox, k.business, new Date(Date.parse(at) + 7 * 86_400_000).toISOString(), act]);
	await append(c, ctx, "owner.exception_opened", k.business, { owner_exception: ox, act, case: id });
}

// A role's own decision, whose `terms` say what a vendor's terms allow. One that lets the terms stand must say it, since
// no onboarding packet can cite a review without it.
export async function decideTerms(c: Db, ctx: Ctx, id: string, d: Decision & { terms?: TermsFacts }, at: Instant): Promise<void> {
	const { terms, ...rest } = d;
	if ((await load(c, ctx.entity, id, true)).facts.reason === VENDOR_TERMS && d.outcome !== "block" && !terms) throw new CaseRefused("terms_facts_missing", id);
	await decideCase(c, ctx, id, { ...rest, ...terms } as Decision, at);
}

// The owner's record of the human decision on a referred case, made as they clear the exception the referral opened. The
// case's latest referral says who had to decide it. Null when the exception asks for no case and none is given.
export type OwnerCase = { outcome: Outcome; conditions: readonly string[]; review_on: string; name: string; decided_on: string; terms?: TermsFacts };
export type OwnerCaseRefusal = "no_case" | "case_undecided" | "invalid_case_decision" | CaseRefused["reason"];
const isText = (s: unknown, max: number): s is string => typeof s === "string" && /\S/.test(s) && s.length <= max;
const isDay = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
const validOwnerCase = (x: OwnerCase, at: Instant): boolean =>
	["allow", "allow_with_conditions", "block"].includes(x.outcome) &&
	Array.isArray(x.conditions) && x.conditions.length <= 50 && x.conditions.every((s) => isText(s, 500)) && (x.outcome === "allow_with_conditions") === x.conditions.length > 0 &&
	isDay(x.review_on) && x.review_on > at.slice(0, 10) &&
	isText(x.name, 200) && isDay(x.decided_on) &&
	(x.terms === undefined || (Array.isArray(x.terms.data_classes) && x.terms.data_classes.every((s) => isText(s, 100)) && [x.terms.automated_access, x.terms.agent_use, x.terms.commercial_use].every((b) => typeof b === "boolean")));
export async function ownerDecidesCase(c: Db, ctx: Ctx, x: { exception: string; decision: OwnerCase | undefined; at: Instant }): Promise<OwnerCaseRefusal | null> {
	const k = (
		await c.query(
			`select k.id, (select r.payload ->> 'to' from event r where r.type = 'case.referred' and r.payload ->> 'case' = k.id order by r.seq desc limit 1) as referee
			from event e join compliance_case k on k.id = e.payload ->> 'case' and k.state = 'referred'
			where e.entity = $1 and e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = $2`,
			[ctx.entity, x.exception],
		)
	).rows[0] as { id: string; referee: Referee } | undefined;
	if (!k) return x.decision === undefined ? null : "no_case";
	if (x.decision === undefined) return "case_undecided";
	if (!validOwnerCase(x.decision, x.at)) return "invalid_case_decision";
	const { name, decided_on, ...decision } = x.decision;
	try {
		await decideTerms(c, ctx, k.id, { ...decision, human: { by: k.referee, name, decided_on }, owner_exception: x.exception }, x.at);
	} catch (e) {
		if (e instanceof CaseRefused) return e.reason;
		throw e;
	}
	return null;
}

export async function reopenCase(c: Db, ctx: Ctx, id: string, reason: string, at: Instant): Promise<void> {
	const k = await load(c, ctx.entity, id, true);
	if (k.state !== "decided") throw new CaseRefused("wrong_state", id);
	await c.query("update compliance_case set state = 'open' where id = $1", [id]);
	await append(c, ctx, "case.reopened", k.business, { case: id, reason });
	if (k.facts.affected && (await activeHolds(c, id)).length === 0) await hold(c, ctx, id, k.business, k.facts.affected, at);
}

// The daily and weekly jobs: reopen every decided case of the entity whose review date is `day` or earlier, or that
// cites a source in `changed`, each in its own transaction. `day` (YYYY-MM-DD) is the local day of `at` in the loop's
// time zone, which the caller knows and this module does not. A second run reopens nothing.
export async function reopenDue(pool: pg.Pool, ctx: Ctx, at: Instant, day: string, changed: readonly string[]): Promise<string[]> {
	const due = await pool.query<{ id: string; dated: boolean }>(
		`select c.id, c.review_on <= $2::date as dated from compliance_case c
		join event e on e.type = 'case.opened' and e.payload ->> 'case' = c.id
		where e.entity = $1 and c.state = 'decided' and (c.review_on <= $2::date or coalesce(e.payload -> 'authorities', '[]') ?| $3::text[])
		order by c.id collate "C"`,
		[ctx.entity, day, changed],
	);
	const out: string[] = [];
	for (const r of due.rows)
		await tx(pool, async (c) => {
			if ((await load(c, ctx.entity, r.id, true)).state !== "decided") return;
			await reopenCase(c, ctx, r.id, r.dated ? "review_date" : "source_changed", at);
			out.push(r.id);
		});
	return out;
}
