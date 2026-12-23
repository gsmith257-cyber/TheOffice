// The console's read models. Every read runs as office_console, which may only SELECT, so the console cannot write
// even by mistake. Money comes from treasury's own state loader and core's derive(), so the console never computes a
// money rule itself.
import type pg from "pg";
import type { BusinessId, HoldId, LegalEntityId, OwnerExceptionId, ActionRequestId, StandingAuthorizationId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import type { Policy } from "../core/treasury/policy.ts";
import type { Terms } from "../core/authority/action.ts";
import { type Derived, derive, type State } from "../core/treasury/treasury.ts";
import { deciders } from "../control/authority/delegations.ts";
import { SIGNED_AFTER, type StandingProposal } from "../control/authority/standing.ts";
import type { TestAsk } from "../control/research/market-test.ts";
import type { OwnerCapitalAsk } from "../control/ventures/ventures.ts";
import type { Owner } from "../control/loop/cycles.ts";
import { type Spend, spendIn } from "../control/ledger/inference.ts";
import { loopStatus } from "../control/loop/store.ts";
import { VENDOR_TERMS } from "../control/research/terms.ts";
import { type Kept, treasury } from "../control/treasury/treasury.ts";
import { connectorRows } from "./connectors.ts";
import { staffingView } from "./staffing.ts";
import { feedView } from "./statement.ts";
import { assignedItems, taskTypeRows } from "./tasktypes.ts";
import { type BoardPolicy, boardOf, companyObjectives, portfolioRows, ventureMetrics } from "./board/board.ts";
import { officeFeed } from "./office/read.ts";
import { auditView } from "./audit/audit.ts";

export type BusinessRow = { id: BusinessId; name: string; state: string; stop: HoldId | null };
export type Cash = { at: Instant; policy: { id: string; version: number }; derived: Derived; feedAsOf: Instant | null; openSuspense: number; businesses: BusinessRow[]; spend: Spend | null };
export type InboxRow = { request: ActionRequestId; kind: string; business: string | null; businessName: string | null; requester: string; amountCents: number | null; counterparty: string | null; expiresAt: Instant; digest: string; hop: number; action: Record<string, unknown>; message: string | null };
// An owner exception in the weekly batch. `link` is where in the console the act is done, and `resumes` what waits on
// it (docs/spec/14-operating-loop.md#the-weekly-batch); both are null for an exception that names no request.
export type BatchItem = {
	exception: OwnerExceptionId;
	act: string;
	businessName: string | null;
	request: ActionRequestId | null;
	blockedCents: number;
	openedAt: Instant;
	deadline: Instant;
	overdue: boolean;
	link: string | null;
	// Where outside the console the act is done, when its opener named it, such as an owner stop's steps.
	page: string | null;
	resumes: string | null;
	// The question the exception asks the owner, whole, and the title of the role that asked it.
	question: { text: string; asked_by: string } | null;
	// Whether it asks for the card's monthly limit, which the owner enters as they clear it (G-17).
	card: boolean;
	// The referred compliance case the exception asks to have decided: its facts, whom it went to, and whether its decision
	// says what a vendor's terms allow.
	compliance: { id: string; activity: string; authorities: string[]; referee: string; terms: boolean } | null;
	// The standing authorization the CEO proposes, with what its terms would have covered, and when the owner signed
	// one for the same kind, business and counterparty since.
	standing: (StandingProposal & { signedAt: Instant | null }) | null;
	// The CEO's proposal of more owner cash for the venture, with what G-18 compared it with.
	capital: OwnerCapitalAsk | null;
	// A market test the owner approves before its idea is pitched.
	market_test: TestAsk | null;
	// An approved request the owner carries out by hand, and for a purchase what to buy, at what price, with which
	// payment method.
	by_hand: { purchase: { instructions: string | null; terms: Terms; amount_cents: number; payment_details: string } | null } | null;
};
// The latest owner decision record, as stored: control verified its signature when it wrote it.
export type DecisionsRow = { version: number; decisions: Record<string, { answer: string; decided_on: string; review_on: string }> } | null;
export type StopRow = { hold: HoldId; scope: string; ref: string | null; label: string; placedAt: Instant };
// A hold in force that is no owner stop: which class, what it covers, and since when.
export type HoldRow = { hold: HoldId; class: string; label: string; placedAt: Instant };
export type StandingRow = { id: StandingAuthorizationId; kind: string; businessName: string; counterparty: string; caps: { per_action_cents: number; period_cents: number; period_days: number }; signedAt: Instant; expiresAt: Instant; live: boolean };
export type PolicyRow = { id: string; version: number; document: unknown };
// A cycle's last recorded run (docs/spec/14-operating-loop.md#cycles). The owner is the registry's; `reason` is set
// only on a missed run. A cycle the registry no longer lists has no owner.
export type CycleRow = { cycle: string; business: string | null; businessName: string | null; owner: Owner | null; plannedAt: Instant; state: "completed" | "missed"; reason: string | null };
// An open watchdog alert and the roles it went to, each with its business's name when it names one.
export type AlertRow = { key: string; check: string; subject: string; to: { title: string; businessName: string | null }[]; raisedAt: Instant };
export type LoopView = { runs: CycleRow[]; alerts: AlertRow[] };

const at = (d: Date | string) => new Date(d).toISOString() as Instant;

export function reads(pool: pg.Pool, entity: LegalEntityId) {
	const t = treasury(pool, entity);
	const rows = async (sql: string, values: unknown[] = [entity]) => (await pool.query(sql, values)).rows;

	async function policy(): Promise<PolicyRow> {
		const [r] = await rows("select id, version, document from policy_version where entity = $1 order by version desc limit 1");
		if (!r) throw new Error(`entity ${entity} has no policy version`);
		return { id: r.id, version: r.version, document: r.document };
	}

	// The treasury state and the policy it was read under, for the cash view and the policy preview.
	async function state(now: Instant): Promise<{ state: State; policy: Policy }> {
		return t.snapshot(now);
	}

	async function cash(now: Instant): Promise<Cash> {
		const [{ state: s, policy: p }, v, businesses, spend] = await Promise.all([
			state(now),
			policy(),
			rows(
				// The research business stays stoppable here, but it is no venture (03), so it shows no venture stage.
				`select b.id, b.name, case when b.research then 'research' else b.state end as state, (select h.id from hold h where h.class = 'stop' and h.released_at is null and h.scope = 'business' and h.scope_ref = b.id order by h.placed_at limit 1) as stop
				from business b where b.entity = $1 order by b.name, b.id collate "C"`,
			),
			spendIn(pool, entity, now),
		]);
		return {
			at: now,
			policy: { id: v.id, version: v.version },
			derived: derive(s, p),
			feedAsOf: s.feedAsOf,
			openSuspense: s.suspense.size,
			businesses: businesses.map((b) => ({ id: b.id, name: b.name, state: b.state, stop: b.stop })),
			spend,
		};
	}

	// Requests waiting on the owner: pending, with the owner on their latest hop. Soonest to expire first.
	async function inbox(): Promise<InboxRow[]> {
		const r = await rows(
			`select r.id, r.action, r.digest, b.name as business_name, ro.name as requester, h.hop,
				(select m.body from mail_body m where r.action ->> 'kind' = 'mail.send' and m.sha256 = r.action ->> 'body_sha256') as message
			from action_request r
			cross join lateral (select hop, approvers from approval_hop x where x.action_request = r.id order by hop desc limit 1) h
			join role ro on ro.id = r.requester
			left join business b on b.id = r.action ->> 'business'
			where r.state = 'pending_approval' and r.action ->> 'entity' = $1 and 'owner' = any (h.approvers)
			order by r.action ->> 'expires_at', r.id collate "C"`,
		);
		return r.map((x) => ({
			request: x.id,
			kind: x.action.kind,
			business: x.action.business ?? null,
			businessName: x.business_name,
			requester: x.requester,
			amountCents: typeof x.action.amount_cents === "number" ? x.action.amount_cents : null,
			counterparty: x.action.merchant ?? x.action.vendor ?? null,
			expiresAt: x.action.expires_at,
			digest: x.digest,
			hop: x.hop,
			action: x.action,
			message: x.message,
		}));
	}

	// The owner's weekly batch: open owner exceptions, those older than 7 days on top
	// (docs/spec/14-operating-loop.md#watchdog), then by the value each blocks.
	async function batch(now: Instant): Promise<BatchItem[]> {
		const r = await rows(
			`select x.id, x.act, x.opened_at < $2::timestamptz - interval '7 days' as overdue, b.name as business_name, x.action_request, x.opened_at, x.deadline, coalesce((r.action ->> 'amount_cents')::bigint, (ask.capital ->> 'commitment_cents')::bigint, (ask.market_test ->> 'max_cents')::bigint, 0)::bigint as blocked, ask.capital, ask.market_test,
				r.state, r.task, r.action ->> 'kind' as kind, coalesce(r.action ->> 'merchant', r.action ->> 'vendor') as counterparty, ro.name as requester, tt.name as task_type, k.question, kr.name as asked_by, k.task as question_task, kt.name as question_type,
				exists (select from event e where e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id and e.payload ? 'card_backstop_cents') as card,
				step.page, case when step.by_hand then jsonb_build_object('purchase', case when r.action ->> 'kind' = 'purchase' then jsonb_build_object('instructions', r.action ->> 'instructions', 'terms', r.action -> 'terms', 'amount_cents', r.action -> 'amount_cents', 'payment_details', r.action ->> 'payment_details') end) end as by_hand,
				(select jsonb_build_object('id', cc.id, 'activity', o.payload ->> 'activity', 'authorities', coalesce(o.payload -> 'authorities', '[]'), 'terms', o.payload ->> 'reason' = $3,
					'referee', (select f.payload ->> 'to' from event f where f.type = 'case.referred' and f.payload ->> 'case' = cc.id order by f.seq desc limit 1))
					from event e join compliance_case cc on cc.id = e.payload ->> 'case' and cc.state = 'referred' join event o on o.type = 'case.opened' and o.payload ->> 'case' = cc.id
					where e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id) as compliance,
				(select (e.payload -> 'standing') || jsonb_build_object('signedAt', ${SIGNED_AFTER("e")}) from event e where e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id and e.payload ? 'standing') as standing
			from owner_exception x
			left join business b on b.id = x.business
			left join action_request r on r.id = x.action_request
			left join role ro on ro.id = r.requester
			left join task t on t.id = r.task
			left join task_type tt on tt.id = t.task_type
			left join lateral (select e.payload -> 'owner_capital' as capital, e.payload -> 'market_test' as market_test from event e where e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id and e.payload ?| array['owner_capital', 'market_test'] limit 1) ask on true
			left join lateral (select e.payload ->> 'page' as page, e.payload ? 'stop_step' as stops, e.payload ? 'by_hand' as by_hand, e.seq from event e where e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id limit 1) step on true
			left join consult k on k.owner_exception = x.id
			left join role kr on kr.id = k.asked_by
			left join task ktk on ktk.id = k.task
			left join task_type kt on kt.id = ktk.task_type
			where x.cleared_at is null and coalesce(b.entity, r.action ->> 'entity', k.entity, $1) = $1
			order by coalesce(step.stops, false) desc, overdue desc, blocked desc, x.opened_at, step.seq, x.id collate "C"`,
			[entity, now, VENDOR_TERMS],
		);
		return r.map((x) => ({
			exception: x.id,
			act: x.act,
			businessName: x.business_name,
			request: x.action_request,
			blockedCents: Number(x.blocked),
			openedAt: at(x.opened_at),
			deadline: at(x.deadline),
			overdue: x.overdue,
			link: x.action_request && x.state === "pending_approval" ? `/approvals#${x.action_request}` : null,
			page: x.page,
			resumes: x.action_request ? `the ${x.requester}'s task ${x.task} (${x.task_type}), whose ${x.kind} request from ${x.counterparty ?? "its requester"} waits on this` : x.question ? `the ${x.asked_by}'s task ${x.question_task} (${x.question_type}), whose question this is` : x.market_test ? "the Research lead, who pitches the idea if you approve and otherwise plans a cheaper test or drops it" : null,
			question: x.question ? { text: x.question, asked_by: x.asked_by } : null,
			card: x.card,
			compliance: x.compliance,
			standing: x.standing,
			capital: x.capital,
			market_test: x.market_test,
			by_hand: x.by_hand,
		}));
	}

	// Active owner stops. The hold table is the one control writes; a business stop names its business.
	async function stops(): Promise<StopRow[]> {
		const r = await rows(
			`select h.id, h.scope, h.scope_ref, h.kind, h.placed_at, b.name from hold h left join business b on b.id = h.scope_ref
			where h.class = 'stop' and h.released_at is null order by h.placed_at, h.id collate "C"`,
			[],
		);
		return r.map((h) => ({
			hold: h.id,
			scope: h.scope,
			ref: h.scope_ref,
			label: h.scope === "portfolio" ? "the whole portfolio" : h.scope === "entity" ? "the entity" : h.scope === "action_class" ? `${h.kind} at ${h.name ?? h.scope_ref}` : (h.name ?? h.scope_ref),
			placedAt: at(h.placed_at),
		}));
	}

	// The other holds in force on this entity, a business or a connector of it.
	async function holds(): Promise<HoldRow[]> {
		const r = await rows(
			`select h.id, h.class, h.scope, h.kind, h.placed_at, coalesce(b.name, kb.name) as name, k.provider from hold h
			left join business b on b.id = h.scope_ref left join connector k on k.id = h.scope_ref left join business kb on kb.id = k.business
			where h.class <> 'stop' and h.released_at is null and (h.scope = 'portfolio' or h.scope_ref = $1 or b.entity = $1 or kb.entity = $1) order by h.placed_at, h.id collate "C"`,
		);
		return r.map((h) => ({
			hold: h.id,
			class: h.class,
			label: h.scope === "portfolio" ? "the whole portfolio" : h.scope === "entity" ? "the entity" : h.scope === "connector" ? `${h.provider} at ${h.name}` : h.scope === "action_class" ? `${h.kind} at ${h.name}` : h.name,
			placedAt: at(h.placed_at),
		}));
	}

	async function standing(now: Instant): Promise<StandingRow[]> {
		const r = await rows(
			`select s.id, s.kind, b.name as business_name, s.counterparty, s.caps, s.signed_at, s.expires_at from standing_authorization s join business b on b.id = s.business
			where s.entity = $1 order by s.expires_at desc, s.id collate "C"`,
		);
		return r.map((s) => ({
			id: s.id,
			kind: s.kind,
			businessName: s.business_name,
			counterparty: s.counterparty,
			caps: s.caps,
			signedAt: at(s.signed_at),
			expiresAt: at(s.expires_at),
			live: (s.signed_at as Date).getTime() <= Date.parse(now) && Date.parse(now) < (s.expires_at as Date).getTime(),
		}));
	}

	async function decisions(): Promise<DecisionsRow> {
		const [r] = await rows("select version, document from owner_decision_record where entity = $1 order by version desc limit 1");
		return r ? { version: r.version, decisions: JSON.parse(r.document).decisions } : null;
	}

	// The open reservations the owner cannot release by hand, and why, as control's releaseByHand decides: one whose
	// capability an executor claimed, since that call may still land, and a subscription's month, which only cancelling
	// the subscription ends.
	async function kept(): Promise<Map<string, KeptOpen>> {
		const r = await rows(`select r.id, case when k.action_request is null then 'subscription_month' else 'capability_claimed' end as why
			from reservation r left join business b on b.id = r.business left join capability k on k.action_request = r.action_request and k.claimed_at is not null
			where coalesce(r.entity, b.entity) = $1 and r.state = 'open' and (r.subscription is not null or k.action_request is not null)`);
		return new Map(r.map((x) => [String(x.id), x.why as KeptOpen]));
	}

	async function businesses(): Promise<{ id: BusinessId; name: string }[]> {
		return rows(`select id, name from business where entity = $1 order by name, id collate "C"`);
	}

	// Each cycle's last run and the open alerts, as control's loopStatus reads them.
	async function loop(): Promise<LoopView> {
		const [st, names] = await Promise.all([loopStatus(pool, entity), businesses()]);
		const name = (id: unknown) => (typeof id === "string" ? (names.find((b) => b.id === id)?.name ?? id) : null);
		return {
			runs: st.runs.map((r) => ({
				cycle: r.cycle,
				business: r.business,
				businessName: name(r.business),
				owner: r.owner,
				plannedAt: r.planned_at,
				state: r.state as CycleRow["state"],
				reason: r.reason,
			})),
			alerts: st.alerts.map((a) => ({
				key: a.key,
				check: a.check,
				subject: a.subject,
				to: (Array.isArray(a.to) ? a.to : []).map((r: { title?: unknown; business?: unknown }) => ({ title: String(r?.title), businessName: name(r?.business) })),
				raisedAt: a.raised_at,
			})),
		};
	}

	// The live office: one projection of the event stream per console process (office/README.md).
	const office = officeFeed(pool, entity);

	return {
		policy,
		state,
		cash,
		inbox,
		batch,
		stops,
		holds,
		standing,
		decisions,
		deciders: () => deciders(pool, entity),
		kept,
		businesses,
		loop,
		taskTypes: () => taskTypeRows(pool, entity),
		assigned: () => assignedItems(pool, entity),
		connectors: (at: Instant) => connectorRows(pool, entity, at),
		staffing: (now: Instant) => staffingView(pool, entity, now),
		ventures: (at: Instant, policy: BoardPolicy) => portfolioRows(pool, entity, at, policy),
		company: (at: Instant, policy: BoardPolicy) => companyObjectives(pool, entity, at, policy),
		board: (business: string, at: Instant, policy: BoardPolicy, tz: string) => boardOf(pool, entity, business, at, policy, tz),
		metrics: (business: string, at: Instant) => ventureMetrics(pool, entity, business, at),
		office,
		audit: () => auditView(pool, entity),
		feed: async (now: Instant) => feedView(pool, entity, now, (await state(now)).policy.bank_feed_max_age_hours),
	};
}

export type Reads = ReturnType<typeof reads>;
export type KeptOpen = Exclude<Kept, "not_flagged">;
