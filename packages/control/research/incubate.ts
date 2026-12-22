// G-40's last guards (docs/spec/10-research-and-ventures.md#pipeline-stages), as office_control: the Research lead's
// pitch, the independent reviewer's challenge of it (G-28), the CEO's funding decision, the physical-goods readiness
// reviews (G-59), and the CEO's move into Incubate, which opens the venture through the lifecycle's funded row in
// packages/control/ventures.
//
// Lock order, as research.ts: the chain heads, then the idea row, then the treasury's locks when the move sets the
// tranche ceiling.
import type pg from "pg";
import { type ChallengePolicy, type ChallengeRefusal, challengeFault, challengeRefusal, fundingIsMaterial } from "../../core/authority/challenge.ts";
import { accountReaders } from "../../core/connector/account.ts";
import { parseManifest } from "../../core/connector/manifest.ts";
import { type BusinessId, type ForecastId, type IdeaId, type LegalEntityId, newId, parseId, type RoleId } from "../../core/ids.ts";
import { check, type Limits, parsePlan, type ProvisioningStep } from "../../core/provisioning/plan.ts";
import { type CeilingKey, type EventKey, type Instant, parseInstant } from "../../core/treasury/keys.ts";
import { derive } from "../../core/treasury/treasury.ts";
import type { MoveRefusal } from "../../core/ventures/lifecycle.ts";
import { OFFER_KINDS, type OfferKind } from "../compliance/venture.ts";
import { stateOn, within } from "../treasury/treasury.ts";
import { openVenture } from "../ventures/ventures.ts";
import { answered } from "./market-test.ts";
import { cut, isObject, text } from "./memo.ts";
import { actingAs, append, type Ctx, type Db, latestModel, lockIdea, type Reason, Refusal, type ResearchPolicy, type Result, room, tx } from "./research.ts";
import { termsAllow } from "./terms.ts";

// The account readers are the registry's, which the move reads itself (accountReaders), never policy.
export type IncubatePolicy = ResearchPolicy & { challenge: ChallengePolicy; provisioning: Omit<Limits, "forecast_horizon_months" | "account_readers"> };
export type IncubateReason =
	| Reason
	| ChallengeRefusal
	| MoveRefusal
	| "no_pitch"
	| "already_challenged"
	| "stale_memo"
	| "not_in_memo"
	| "stack_over_tranche"
	| "stack_over_model"
	| "test_over_tranche"
	| "tranche_over_test"
	| "not_physical"
	| "no_funding_decision"
	| "not_funded"
	| "readiness_unapproved"
	| "no_recovery_inventory"
	| "partner_no_packet"
	| "partner_manifest_invalid"
	| "incomplete_packet"
	| "packet_terms_not_allowed"
	| "draft_claims_recovery"
	| "recovery_after_move"
	// A provisioning plan check's code (packages/core/provisioning/plan.ts) on the pitch's packets.
	| ReturnType<typeof check>[number]["code"]
	| "tranche_over_pilot";
const refuse = (reason: IncubateReason, field: string | null = null) => new Refusal<IncubateReason>(reason, field);
const bad = (field: string) => ({ ok: false as const, reason: "invalid_field" as const, field });
const unknownKey = (raw: Record<string, unknown>, keys: readonly string[]) => Object.keys(raw).find((k) => !keys.includes(k));

// The physical-goods readiness plan (docs/spec/10-research-and-ventures.md#physical-goods), one text per part.
export const READINESS = ["suppliers", "inventory", "shipping", "safety", "sales_tax", "cash_timing"] as const;
const PROVIDER = /^[a-z][a-z0-9_-]{0,63}$/;
export type PitchFiling = {
	idea: IdeaId;
	name: string;
	stack_budget_cents: number;
	offer_kind: OfferKind;
	// The providers and partners the pitch's bill of materials names, each once: the manifest's `provider`.
	partners: string[];
	readiness: Record<(typeof READINESS)[number], string> | null;
	// The owner minutes the launch needs besides the accounts at new vendors, whose packets carry their own.
	owner_minutes: number;
	// The onboarding packet of each partner at a vendor the company has never used, by partner: the owner exception step
	// the venture's provisioning plan carries (docs/spec/18-venture-infrastructure.md), with 18's parts its packet holds.
	packets: Record<string, Packet>;
};
export type Packet = Omit<ProvisioningStep, "id"> & { packet?: NonNullable<ProvisioningStep["packet"]> & { plan?: unknown; quoted_on?: unknown; why_new?: unknown; manifest?: unknown; verify?: unknown } };

export function parsePitch(raw: unknown): Result<PitchFiling, IncubateReason> {
	if (!isObject(raw)) return bad("pitch");
	const extra = unknownKey(raw, ["idea", "name", "stack_budget_cents", "offer_kind", "partners", "readiness", "owner_minutes", "packets"]);
	if (extra !== undefined) return { ok: false, reason: "unknown_field", field: extra };
	if (!parseId("idea", raw.idea).ok) return bad("idea");
	if (!text(raw.name) || (raw.name as string).length > 200) return bad("name");
	if (!Number.isSafeInteger(raw.stack_budget_cents) || (raw.stack_budget_cents as number) < 0) return bad("stack_budget_cents");
	if (!(OFFER_KINDS as readonly unknown[]).includes(raw.offer_kind)) return bad("offer_kind");
	const p = raw.partners;
	if (!Array.isArray(p) || p.length > 50 || !p.every((x) => typeof x === "string" && PROVIDER.test(x)) || new Set(p).size !== p.length) return bad("partners");
	const r = raw.readiness ?? null;
	if ((raw.offer_kind === "physical") !== (r !== null)) return bad("readiness");
	if (r !== null && (!isObject(r) || unknownKey(r, READINESS) !== undefined || !READINESS.every((k) => text(r[k])))) return bad("readiness");
	if (!Number.isSafeInteger(raw.owner_minutes) || (raw.owner_minutes as number) < 0) return bad("owner_minutes");
	// Each packet has the shape of a provisioning plan's step, which PR-12g's parse checks; the move into Incubate judges it.
	const k = raw.packets ?? {};
	if (!isObject(k) || unknownKey(k, p) !== undefined) return bad("packets");
	const steps = parsePlan({ id: "packets", business: "", stack_budget_cents: 0, steps: Object.entries(k).map(([id, s]) => ({ ...(s as object), id })) });
	if (!steps.ok) return bad(`packets: ${steps.errors.join("; ")}`);
	return {
		ok: true,
		value: { idea: raw.idea as IdeaId, name: raw.name as string, stack_budget_cents: raw.stack_budget_cents as number, offer_kind: raw.offer_kind as OfferKind, partners: p, readiness: r as PitchFiling["readiness"], owner_minutes: raw.owner_minutes as number, packets: k as PitchFiling["packets"] },
	};
}

type PitchRow = { id: string; name: string; stack_budget_cents: string; offer_kind: OfferKind; partners: string[]; filed_by: RoleId; owner_minutes: number; packets: PitchFiling["packets"] };
// The idea's latest pitch, which supersedes any earlier one: decisions and reviews count only on it.
async function latestPitch(c: Db, idea: IdeaId): Promise<PitchRow> {
	const p = (await c.query("select id, name, stack_budget_cents, offer_kind, partners, filed_by, owner_minutes, packets from pitch where idea = $1 order by id desc limit 1", [idea])).rows[0];
	if (!p) throw refuse("no_pitch", idea);
	return p;
}
// The idea, locked, in Pitch.
async function inPitch(c: Db, ctx: Ctx, id: unknown) {
	const idea = await lockIdea(c, ctx.entity, id);
	if (idea.stage !== "pitch") throw refuse("wrong_stage", idea.stage);
	return idea;
}

// The Research lead files the pitch for an idea in Pitch.
export async function filePitch(pool: pg.Pool, ctx: Ctx, raw: unknown, at: Instant): Promise<Result<{ pitch: string }, IncubateReason>> {
	const parsed = parsePitch(raw);
	if (!parsed.ok) return parsed;
	const p = parsed.value;
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["research_lead"]);
		await inPitch(c, ctx, p.idea);
		// The stack's share is at most the stack the idea's latest model record states, counted to the forecast horizon as
		// provisioning counts a commitment (G-84). The pitch is the first record that sets it, so its filing checks it.
		const model = await latestModel(c, p.idea);
		if (!model?.record.launch_cost) throw refuse("no_launch_cost", model?.id ?? p.idea);
		if (p.stack_budget_cents > model.record.launch_cost.stack_cents) throw refuse("stack_over_model", "stack_budget_cents");
		const pitch = String(
			(
				await c.query(
					"insert into pitch (entity, idea, name, stack_budget_cents, offer_kind, partners, readiness, filed_by, filed_at, owner_minutes, packets) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id",
					[ctx.entity, p.idea, p.name, p.stack_budget_cents, p.offer_kind, p.partners, p.readiness, ctx.role, at, p.owner_minutes, JSON.stringify(p.packets)],
				)
			).rows[0].id,
		);
		await append(c, ctx, "pitch.filed", null, { pitch, idea: p.idea, offer_kind: p.offer_kind, partners: p.partners, stack_budget_cents: p.stack_budget_cents, owner_minutes: p.owner_minutes, packets: Object.keys(p.packets) });
		return { pitch };
	});
}

// G-28's challenge on a pitch, filed by the independent reviewer under its own identity: when it received the evidence,
// when the proposer's conclusion became visible to it, and the routes. The two timing and route rules are G-28's.
export type ChallengeFiling = { idea: IdeaId; evidence_at: Instant; conclusion_at: Instant; challenger_route: string; proposer_route: string; routes_available: number; changed_outcome: boolean };
export function parseChallenge(raw: unknown): Result<ChallengeFiling, IncubateReason> {
	if (!isObject(raw)) return bad("challenge");
	const extra = unknownKey(raw, ["idea", "evidence_at", "conclusion_at", "challenger_route", "proposer_route", "routes_available", "changed_outcome"]);
	if (extra !== undefined) return { ok: false, reason: "unknown_field", field: extra };
	if (!parseId("idea", raw.idea).ok) return bad("idea");
	for (const k of ["evidence_at", "conclusion_at"]) if (!parseInstant(raw[k], k).ok) return bad(k);
	for (const k of ["challenger_route", "proposer_route"]) if (!text(raw[k]) || (raw[k] as string).length > 200) return bad(k);
	if (!Number.isSafeInteger(raw.routes_available) || (raw.routes_available as number) < 1 || (raw.routes_available as number) > 100) return bad("routes_available");
	if (typeof raw.changed_outcome !== "boolean") return bad("changed_outcome");
	const x = raw as ChallengeFiling;
	const fault = challengeFault(x);
	if (fault) return { ok: false, reason: fault, field: fault === "same_route" ? "challenger_route" : "evidence_at" };
	return { ok: true, value: x };
}

export async function challengePitch(pool: pg.Pool, ctx: Ctx, raw: unknown, at: Instant): Promise<Result<{ pitch: string }, IncubateReason>> {
	const parsed = parseChallenge(raw);
	if (!parsed.ok) return parsed;
	const x = parsed.value;
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["independent_reviewer"]);
		await inPitch(c, ctx, x.idea);
		const pitch = await latestPitch(c, x.idea);
		if ((await c.query("select from funding_challenge where pitch = $1 and challenger = $2", [pitch.id, ctx.role])).rowCount) throw refuse("already_challenged", pitch.id);
		await c.query(
			"insert into funding_challenge (pitch, challenger, evidence_at, conclusion_at, challenger_route, proposer_route, routes_available, changed_outcome, recorded_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
			[pitch.id, ctx.role, x.evidence_at, x.conclusion_at, x.challenger_route, x.proposer_route, x.routes_available, x.changed_outcome, at],
		);
		await append(c, ctx, "pitch.challenged", null, { pitch: pitch.id, idea: x.idea, challenger: ctx.role, changed_outcome: x.changed_outcome });
		return { pitch: pitch.id };
	});
}

// The CEO signs a pitch fund, defer, retest or decline (docs/spec/10-research-and-ventures.md#pipeline-stages).
export const OUTCOMES = ["fund", "defer", "retest", "decline"] as const;
export type FundingFiling = { idea: IdeaId; outcome: (typeof OUTCOMES)[number]; memo: string; reason: string; challenger: RoleId | null };
export function parseFunding(raw: unknown): Result<FundingFiling, IncubateReason> {
	if (!isObject(raw)) return bad("decision");
	const extra = unknownKey(raw, ["idea", "outcome", "memo", "reason", "challenger"]);
	if (extra !== undefined) return { ok: false, reason: "unknown_field", field: extra };
	if (!parseId("idea", raw.idea).ok) return bad("idea");
	if (!(OUTCOMES as readonly unknown[]).includes(raw.outcome)) return bad("outcome");
	if (!parseId("event", raw.memo).ok) return bad("memo");
	if (!text(raw.reason)) return bad("reason");
	if (raw.challenger != null && !parseId("role", raw.challenger).ok) return bad("challenger");
	return { ok: true, value: { idea: raw.idea as IdeaId, outcome: raw.outcome as FundingFiling["outcome"], memo: raw.memo as string, reason: cut((raw.reason as string).trim(), 500), challenger: (raw.challenger ?? null) as RoleId | null } };
}

export type Decided = { decision: string; material: boolean; tranche_cents: number; forecast: ForecastId };
// The decision names the latest filed capital memo, which ranked the idea against holding cash and the other options.
// Its tranche is that option's commitment, and its forecast that option's, which control archived when the memo was
// filed. A fund above the materiality threshold of the limit basis (the `challenge` policy) needs G-28's challenge on
// this pitch from the challenger it names. A decline archives the idea; fund, defer and retest leave it in Pitch.
export async function decideFunding(pool: pg.Pool, ctx: Ctx, policy: IncubatePolicy, raw: unknown, at: Instant): Promise<Result<Decided, IncubateReason>> {
	const parsed = parseFunding(raw);
	if (!parsed.ok) return parsed;
	const f = parsed.value;
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["ceo"]);
		const idea = await inPitch(c, ctx, f.idea);
		const pitch = await latestPitch(c, idea.id);
		const memo = (await c.query("select id, chain, seq, payload from event where entity = $1 and type = 'capital.memo' order by seq desc limit 1", [ctx.entity])).rows[0];
		if (memo?.id !== f.memo) throw refuse("stale_memo", "memo");
		const option = (memo.payload.options as { subject: string; commitment_cents: number }[]).find((o) => o.subject === idea.id);
		if (!option) throw refuse("not_in_memo", idea.id);
		// The filing archived each option's forecast just before the memo, holding the chain heads, so the option's is the
		// subject's last capital forecast before the memo on its chain.
		const forecast: ForecastId | undefined = (
			await c.query(
				"select payload ->> 'forecast' as id from event where entity = $1 and chain = $2 and seq < $3 and type = 'forecast.archived' and payload ->> 'subject' = $4 and payload ->> 'kind' = 'capital' order by seq desc limit 1",
				[ctx.entity, memo.chain, memo.seq, idea.id],
			)
		).rows[0]?.id;
		if (!forecast) throw new Error(`capital memo ${memo.id}: no archived forecast for ${idea.id}`);
		const tranche = option.commitment_cents;
		if (f.outcome === "fund") {
			const stack = Number(pitch.stack_budget_cents);
			if (stack > tranche) throw refuse("stack_over_tranche", "stack_budget_cents");
			// The first tranche pays for the stack and for the test, up to what the owner approved for it (L164).
			const test = await answered(c, idea.id);
			if (test?.outcome !== "approved") throw refuse("test_not_approved", idea.id);
			if (stack + test.spend_ceiling_cents > tranche) throw refuse("test_over_tranche", String(stack + test.spend_ceiling_cents));
			if (tranche > test.max_cents) throw refuse("tranche_over_test", String(test.max_cents));
		}
		const { state } = await stateOn(c, ctx.entity, at);
		const material = f.outcome === "fund" && fundingIsMaterial(tranche, state.limitBasis, policy.challenge);
		if (material) {
			const ch = f.challenger ? (await c.query("select * from funding_challenge where pitch = $1 and challenger = $2", [pitch.id, f.challenger])).rows[0] : undefined;
			const why = challengeRefusal(ch ? { ...ch, evidence_at: new Date(ch.evidence_at).toISOString(), conclusion_at: new Date(ch.conclusion_at).toISOString() } : null, pitch.filed_by, ctx.role);
			if (why) throw refuse(why, "challenger");
		}
		const decision = String(
			(
				await c.query(
					`insert into funding_decision (pitch, idea, outcome, memo, forecast, tranche_cents, limit_basis_cents, material, challenger, reason, decided_by, decided_at)
					values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
					[pitch.id, idea.id, f.outcome, memo.id, forecast, tranche, state.limitBasis, material, material ? f.challenger : null, f.reason, ctx.role, at],
				)
			).rows[0].id,
		);
		await append(c, ctx, "funding.decided", null, { decision, pitch: pitch.id, idea: idea.id, outcome: f.outcome, memo: memo.id, forecast, tranche_cents: tranche, material, challenger: material ? f.challenger : null });
		if (f.outcome === "decline") {
			const reason = cut(`declined: ${f.reason}`, 500);
			await c.query("update idea set stage = 'archived', archived_reason = $2 where id = $1", [idea.id, reason]);
			await append(c, ctx, "idea.moved", null, { idea: idea.id, from: "pitch", to: "archived", reason });
		}
		return { decision, material, tranche_cents: tranche, forecast };
	});
}

// G-59: Compliance reviews a physical pitch's readiness plan with counsel, and the Controller with the accountant, each
// naming the advisor under O-6.
export type ReadinessFiling = { idea: IdeaId; outcome: "approved" | "rejected"; advisor: string; notes: string };
export async function reviewReadiness(pool: pg.Pool, ctx: Ctx, r: ReadinessFiling, at: Instant): Promise<Result<{ pitch: string }, IncubateReason>> {
	if (r.outcome !== "approved" && r.outcome !== "rejected") return bad("outcome");
	if (!text(r.advisor) || r.advisor.length > 200) return bad("advisor");
	if (!text(r.notes)) return bad("notes");
	return tx(pool, async (c) => {
		const title = await actingAs(c, ctx, ["compliance", "controller"]);
		await inPitch(c, ctx, r.idea);
		const pitch = await latestPitch(c, r.idea);
		if (pitch.offer_kind !== "physical") throw refuse("not_physical", pitch.id);
		await c.query("insert into readiness_review (pitch, reviewer, title, advisor, outcome, notes, reviewed_at) values ($1, $2, $3, $4, $5, $6, $7)", [pitch.id, ctx.role, title, r.advisor, r.outcome, r.notes, at]);
		await append(c, ctx, "readiness.reviewed", null, { pitch: pitch.id, idea: r.idea, title, outcome: r.outcome, advisor: r.advisor });
		return { pitch: pitch.id };
	});
}

// A partner's manifest by its provider: the connector registry's manifest.json, which holds G-24's account directory
// entry. Undefined when no connector exists for the provider, a vendor the company has never used.
export type ManifestOf = (provider: string) => unknown;
type Recoverable = { provider: string; owner_login: string; recovery_email: string; recovery: string; verified_at: Instant | null };
// The owner verified the account before the move, so a date after it is not a verification the move can rely on.
function recoverable(provider: string, raw: unknown, at: Instant): Recoverable {
	const m = parseManifest(raw);
	if (!m.ok || m.value.provider !== provider) throw refuse("partner_manifest_invalid", provider);
	const { owner_login, recovery_email, owner_recoverable_verified_at } = m.value.account;
	if (owner_recoverable_verified_at === null) throw refuse("partner_unrecoverable", provider);
	if (Date.parse(owner_recoverable_verified_at) > Date.parse(at)) throw refuse("recovery_after_move", provider);
	return { provider, owner_login, recovery_email, recovery: m.value.recovery, verified_at: owner_recoverable_verified_at };
}

// 18's parts of an onboarding packet that PR-12g's packet check does not cover, each by its field: the plan and the
// quote's date, why no vendor in use can do the job, the draft manifest, and what control verifies after the sign-up.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PARTS: readonly [string, (k: NonNullable<Packet["packet"]>) => boolean][] = [
	["plan", (k) => text(k.plan)],
	["quoted_on", (k) => typeof k.quoted_on === "string" && DAY.test(k.quoted_on) && !Number.isNaN(Date.parse(k.quoted_on))],
	["why_new", (k) => text(k.why_new)],
	["manifest", (k) => isObject(k.manifest)],
	["verify", (k) => text(k.verify)],
];
// A new vendor's draft manifest passes the core schema for this partner with no recovery date: only the owner's command
// sets one, once the owner has created the account. It is checked with the packet's parts, before the plan's checks,
// because only a valid draft can be the provider's account reader (L87, L89).
function draft(provider: string, k: NonNullable<Packet["packet"]>) {
	const m = parseManifest(k.manifest);
	if (!m.ok) throw refuse("partner_manifest_invalid", `${provider}: ${m.errors.join("; ")}`);
	if (m.value.provider !== provider) throw refuse("partner_manifest_invalid", provider);
	if (m.value.account.owner_recoverable_verified_at !== null) throw refuse("draft_claims_recovery", provider);
	return m.value;
}

// A partner at a vendor the company has never used. Its packet's terms review allows it, and its draft manifest is
// valid. The partner enters the recovery inventory pending, and the venture's launch waits for the owner's date.
async function pending(c: Db, entity: LegalEntityId, provider: string, s: Packet): Promise<Recoverable> {
	const k = s.packet!;
	if (!(await termsAllow(c, entity, k.terms_case))) throw refuse("packet_terms_not_allowed", provider);
	const m = draft(provider, k);
	return { provider, owner_login: m.account.owner_login, recovery_email: m.account.recovery_email, recovery: m.recovery, verified_at: null };
}

// The CEO moves a funded idea into Incubate (G-40, G-59). In one transaction it checks, refusing by name: the latest
// pitch's latest decision is fund; Incubate has room for another live pilot; a physical pitch's readiness plan is
// approved by Compliance and the Controller; the pitch names at least one partner, each with its connector's manifest
// and the owner's recovery date no later than the move, or at a new vendor a complete onboarding packet that leaves the
// partner pending in the recovery inventory; and the tranche is within the pilot envelope, the CEO's limit for a
// tranche ceiling (docs/spec/05-treasury.md#ceilings). Then it opens the venture through the lifecycle's funded row,
// sets the tranche ceiling, records the recovery inventory, and moves the idea into Incubate naming the venture.
export async function incubate(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy & Pick<IncubatePolicy, "provisioning">, r: { idea: IdeaId }, manifestOf: ManifestOf, at: Instant): Promise<Result<{ business: BusinessId; ceiling: string }, IncubateReason>> {
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["ceo"]);
		const idea = await inPitch(c, ctx, r.idea);
		const pitch = await latestPitch(c, idea.id);
		const decision = (await c.query("select outcome, tranche_cents from funding_decision where pitch = $1 order by id desc limit 1", [pitch.id])).rows[0];
		if (!decision) throw refuse("no_funding_decision", pitch.id);
		if (decision.outcome !== "fund") throw refuse("not_funded", decision.outcome);
		await room(c, ctx.entity, "live_pilots", policy);
		if (pitch.offer_kind === "physical")
			for (const title of ["compliance", "controller"]) {
				const last = (await c.query("select outcome from readiness_review where pitch = $1 and title = $2 order by id desc limit 1", [pitch.id, title])).rows[0];
				if (last?.outcome !== "approved") throw refuse("readiness_unapproved", title);
			}
		if (!pitch.partners.length) throw refuse("no_recovery_inventory", "partners");
		// A partner at a new vendor needs an owner exception packet with PARTS, then PR-12g's checks over all the packets:
		// each step's rules, the cap less the pitch's own owner minutes, and the stack's share at the forecast horizon. The
		// registry holds no manifest for a new vendor, so its packet's draft manifest is its account reader when it
		// declares `account.read` (spec/provisioning/plan.ts draftReaders, L87, L89). Provisioning still verifies the
		// account through the executor's /verify/account before the owner exception's step is done.
		const fresh = pitch.partners.filter((p) => manifestOf(p) === undefined);
		for (const p of fresh) {
			const k = pitch.packets[p]?.kind === "owner_exception" ? pitch.packets[p]!.packet : undefined;
			if (!k) throw refuse("partner_no_packet", p);
			const missing = PARTS.find(([, ok]) => !ok(k));
			if (missing) throw refuse("incomplete_packet", `${p}.${missing[0]}`);
			draft(p, k);
		}
		const { state, policy: money } = await stateOn(c, ctx.entity, at);
		const limits = { ...policy.provisioning, account_readers: accountReaders(), forecast_horizon_months: money.forecast_horizon_months, max_owner_minutes_per_launch: policy.provisioning.max_owner_minutes_per_launch - pitch.owner_minutes };
		const problem = check({ id: pitch.id, business: idea.id, stack_budget_cents: Number(pitch.stack_budget_cents), steps: fresh.map((p) => ({ ...pitch.packets[p]!, id: p })) }, limits)[0];
		if (problem) throw refuse(problem.code, problem.step ?? "packets");
		// Spec 10's order: every new vendor's packet before any partner's manifest and recovery date.
		const inventory: Recoverable[] = [];
		for (const p of fresh) inventory.push(await pending(c, ctx.entity, p, pitch.packets[p]!));
		for (const p of pitch.partners) if (!fresh.includes(p)) inventory.push(recoverable(p, manifestOf(p), at));
		const tranche = Number(decision.tranche_cents);
		if (tranche > derive(state, money).envelopes.pilot) throw refuse("tranche_over_pilot", "tranche_cents");
		const opened = await openVenture(c, { entity: ctx.entity, name: pitch.name, by: ctx.role, at });
		if (!opened.ok) throw refuse(opened.reason);
		const business = opened.business;
		const ceiling = newId("ceiling");
		const set = await within(c, ctx.entity, ctx.role).post({ type: "ceiling.set", id: `${business}/tranche` as EventKey, ceiling: ceiling as unknown as CeilingKey, limit: tranche, at, links: { business, kind: "tranche" } });
		if (set.outcome.kind !== "applied") throw refuse("ceiling_refused", set.outcome.kind === "rejected" ? set.outcome.reason : set.outcome.kind);
		for (const i of inventory)
			await c.query("insert into recovery_inventory (business, provider, owner_login, recovery_email, recovery, verified_at, recorded_at) values ($1, $2, $3, $4, $5, $6, $7)", [business, i.provider, i.owner_login, i.recovery_email, i.recovery, i.verified_at, at]);
		await c.query("update idea set stage = 'incubate', business = $2 where id = $1", [idea.id, business]);
		await append(c, ctx, "idea.moved", business, { idea: idea.id, from: "pitch", to: "incubate", reason: null, business, ceiling, partners: pitch.partners, gm: opened.gm });
		return { business, ceiling };
	});
}
