// The CEO's proposed standing authorizations (docs/spec/14-operating-loop.md#the-weekly-batch, lead decision L148): what
// went to the owner alone in the last 90 days, what terms would have covered of it, and the proposal that asks the
// owner to sign them. A proposal approves nothing: only the owner's signature makes an authorization (authority.ts).
import type pg from "pg";
import type { Action } from "../../core/authority/action.ts";
import type { ActionKind } from "../../core/authority/kinds.ts";
import { amountOf, type Caps, type Condition, counterpartyOf, COVERABLE, coverMiss, NO_APPROVER, parseStanding, STANDING_MAX_DAYS, type StandingAuthorization, type StandingTerms } from "../../core/authority/standing.ts";
import type { Cents } from "../../core/cents.ts";
import { type BusinessId, type LegalEntityId, newId, type OwnerExceptionId, type RoleId, type StandingAuthorizationId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";

type Db = Pick<pg.ClientBase, "query">;
const DAY = 86_400_000;
const daysFrom = (at: Instant, days: number) => new Date(Date.parse(at) + days * DAY).toISOString() as Instant;

// How many of the instances a proposal carries to the owner. The counts beside them cover them all.
const SHOWN = 20;

type Asked = { request: string; at: Instant; action: Action; state: string; standing: string | null };
// The requests of coverable kinds whose first route was to the owner alone, oldest first: those an authorization could
// have approved, the ones an authorization did approve among them. One nobody below the owner could approve is not
// routed to the owner but opens an exception, which no authorization answers.
async function askedOfOwner(db: Db, entity: LegalEntityId, at: Instant): Promise<Asked[]> {
	const r = await db.query(
		`select q.id as request, e.at, q.action, q.state, (select d.standing_authorization from decision d where d.action_request = q.id and d.standing_authorization is not null limit 1) as standing
		from event e join action_request q on q.id = e.payload ->> 'action_request' join approval_hop h on h.action_request = q.id and h.hop = 1 and h.approvers = '{owner}'
		where e.type = 'action.requested' and e.entity = $1 and e.at > $2::timestamptz and q.action ->> 'kind' = any ($3) and q.action ->> 'business' is not null
			and not exists (select from owner_exception x where x.action_request = q.id and x.act like '%' || $4) order by e.at, q.id`,
		[entity, daysFrom(at, -STANDING_MAX_DAYS), COVERABLE, NO_APPROVER],
	);
	return r.rows.map((x) => ({ ...x, at: x.at.toISOString() }));
}

// What the terms would have covered, in order: each request inside both caps, with the period cap counting those it
// covered before.
function covered(terms: Omit<StandingTerms, "signed_at" | "expires_at">, asked: readonly Asked[]): Asked[] {
	const s: StandingAuthorization = { ...terms, id: "" as StandingAuthorizationId, signed_at: "0001-01-01T00:00:00.000Z" as Instant, expires_at: "9999-01-01T00:00:00.000Z" as Instant };
	const out: Asked[] = [];
	for (const q of asked) {
		const since = Date.parse(q.at) - s.caps.period_days * DAY;
		const used = out.filter((o) => Date.parse(o.at) >= since).reduce((n, o) => n + amountOf(o.action), 0);
		if (coverMiss(s, q.action, q.at, used) === null) out.push(q);
	}
	return out;
}
const sum = (list: readonly Asked[]) => list.reduce((n, q) => n + amountOf(q.action), 0);

// What a proposal carries on its owner.exception_opened event, which the weekly batch shows and signs from.
export type StandingProposal = { kind: ActionKind; business: BusinessId; counterparty: string; caps: Caps; conditions: readonly Condition[]; days: number; reason: string; past: { requests: number; cents: number; missed: number; instances: { request: string; at: Instant; cents: number; state: string }[] } };
export type ProposalInput = { kind: string; business: BusinessId; counterparty: string; per_action_cents: number; period_cents: number; period_days: number; days: number; reason: string; plan?: { unit_cents: number; min_term_months: number } | undefined };
type Refused = { ok: false; reason: string; message?: string };

// Opens the owner exception that asks for the owner's signature, on the caller's transaction.
export async function proposeStanding(c: Db, x: { entity: LegalEntityId; role: RoleId; task: TaskId | string; policyVersion: string | null; at: Instant }, p: ProposalInput): Promise<{ ok: true; value: { owner_exception: OwnerExceptionId; past: StandingProposal["past"] } } | Refused> {
	const owner = (await c.query("select id from role where name = 'owner' and business is null order by id limit 1")).rows[0]?.id as RoleId | undefined;
	if (!owner) return { ok: false, reason: "no_owner" };
	const parsed = parseStanding({
		entity: x.entity,
		owner,
		kind: p.kind,
		business: p.business,
		counterparty: p.counterparty,
		caps: { per_action_cents: p.per_action_cents, period_cents: p.period_cents, period_days: p.period_days },
		conditions: p.plan ? [{ condition: "plan", period: "month", ...p.plan }] : [],
		signed_at: x.at,
		expires_at: daysFrom(x.at, p.days),
	});
	if (!parsed.ok) return { ok: false, reason: parsed.reason, message: parsed.errors.join("; ") };
	const { signed_at: _, expires_at: __, ...terms } = parsed.value;
	const open = await c.query(
		`select from owner_exception o join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = o.id where e.entity = $1 and o.cleared_at is null
			and e.payload -> 'standing' ->> 'kind' = $2 and e.payload -> 'standing' ->> 'business' = $3 and e.payload -> 'standing' ->> 'counterparty' = $4`,
		[x.entity, terms.kind, terms.business, terms.counterparty],
	);
	if (open.rowCount) return { ok: false, reason: "already_proposed", message: "the owner has not answered your last proposal for the same kind, business and counterparty" };
	// It replaces an approval the owner keeps giving, so terms that no past request met replace none.
	const same = (await askedOfOwner(c, x.entity, x.at)).filter((q) => q.action.kind === terms.kind && q.action.business === terms.business && counterpartyOf(q.action) === terms.counterparty);
	const met = covered(terms, same);
	if (!met.length) return { ok: false, reason: "covers_nothing", message: `of ${same.length} such requests that went to the owner in the last ${STANDING_MAX_DAYS} days, these terms would have covered none` };
	const past = { requests: met.length, cents: sum(met), missed: same.length - met.length, instances: met.slice(-SHOWN).map((q) => ({ request: q.request, at: q.at, cents: amountOf(q.action) as number, state: q.state })) };
	const standing: StandingProposal = { kind: terms.kind, business: terms.business, counterparty: terms.counterparty, caps: terms.caps, conditions: terms.conditions, days: p.days, reason: p.reason, past };
	const ox = newId("owner_exception") as OwnerExceptionId;
	const act = `Decide the CEO's proposed standing authorization: ${terms.kind} from ${terms.counterparty}`;
	await c.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3, $4)", [ox, terms.business, daysFrom(x.at, 7), act]);
	await c.query("select append_event($1, 'owner.exception_opened', $2, $3, $4, $5, $6)", [newId("event"), x.entity, terms.business, x.policyVersion, { owner_exception: ox, act, task: x.task, standing }, x.role]);
	return { ok: true, value: { owner_exception: ox, past } };
}

// The authorization the owner signed after a proposal `e` for the same kind, business and counterparty, as SQL.
export const SIGNED_AFTER = (e: string) => `(select max(s.signed_at) from standing_authorization s where s.entity = ${e}.entity and s.kind = ${e}.payload -> 'standing' ->> 'kind' and s.business = ${e}.payload -> 'standing' ->> 'business'
	and s.counterparty = ${e}.payload -> 'standing' ->> 'counterparty' and s.signed_at >= ${e}.at)`;

// The `standing` view: the live authorizations with their use, the proposals of the last 90 days with what the owner did,
// and what still goes to the owner, by kind, business and counterparty, the most repeated first.
export async function standingView(db: Db, entity: LegalEntityId, at: Instant) {
	const live = (
		await db.query(
			`select s.id as standing_authorization, s.kind, s.business, b.name as business_name, s.counterparty, s.caps, s.conditions, s.signed_at, s.expires_at, u.requests, u.cents::float8 as used_cents
			from standing_authorization s join business b on b.id = s.business, lateral (select count(*)::int as requests, coalesce(sum((r.action ->> 'amount_cents')::bigint), 0) as cents from decision d join action_request r on r.id = d.action_request
				where d.standing_authorization = s.id and d.decided_at >= $2::timestamptz - make_interval(days => (s.caps ->> 'period_days')::integer)) u
			where s.entity = $1 and s.expires_at > $2 order by s.expires_at, s.id`,
			[entity, at],
		)
	).rows;
	const proposals = (
		await db.query(
			`select o.id as owner_exception, e.at as proposed_at, e.payload -> 'standing' as proposal, case when ${SIGNED_AFTER("e")} is not null then 'signed' when o.cleared_at is null then 'waiting' else 'not_signed' end as state
			from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.entity = $1 and e.payload ? 'standing' and e.at > $2 order by e.at desc, o.id`,
			[entity, daysFrom(at, -STANDING_MAX_DAYS)],
		)
	).rows;
	const groups = new Map<string, Asked[]>();
	for (const q of await askedOfOwner(db, entity, at)) {
		const key = JSON.stringify([q.action.kind, q.action.business, counterpartyOf(q.action)]);
		groups.set(key, [...(groups.get(key) ?? []), q]);
	}
	const to_owner = [...groups.entries()]
		.map(([key, list]) => {
			const [kind, business, counterparty] = JSON.parse(key) as string[];
			return { kind, business, counterparty, requests: list.length, approved_by_authorization: list.filter((q) => q.standing).length, cents: sum(list), largest_cents: Math.max(...list.map((q) => amountOf(q.action) as Cents)), first: list[0]!.at, last: list.at(-1)!.at };
		})
		.sort((a, b) => b.requests - a.requests || b.cents - a.cents || (a.first < b.first ? -1 : 1));
	return { authorizations: live, proposals, to_owner, kinds: COVERABLE, longest_days: STANDING_MAX_DAYS };
}
