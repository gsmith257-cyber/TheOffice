// Standing authorizations (docs/spec/14-operating-loop.md#standing-authorizations): an owner-signed approval for a
// class of actions, with a per-action cap, a period cap and an expiry of at most 90 days. A request that would route
// to the owner, and that a live authorization covers, is approved under it. Treasury still checks the money.
import { type Cents, parseCents } from "../cents.ts";
import { type BusinessId, type LegalEntityId, parseId, type RoleId, type StandingAuthorizationId } from "../ids.ts";
import type { Parsed } from "../parse.ts";
import { type Instant, listOf, oneOf, type Parser, parseInstant, parseKey } from "../treasury/keys.ts";
import { type Action, nat, object } from "./action.ts";
import { ACTION_KINDS, type ActionKind, isActionKind } from "./kinds.ts";

export const STANDING_MAX_DAYS = 90;
const DAY_MS = 86_400_000;

export type Caps = { per_action_cents: Cents; period_cents: Cents; period_days: number };

// "Only on the existing plan": a covered purchase keeps this price and term.
export type Condition = { condition: "plan"; period: "once" | "month"; unit_cents: Cents; min_term_months: number };

// What the owner signs. `owner` is the owner's role, which the decisions under it name as their approver.
export type StandingTerms = {
	entity: LegalEntityId;
	owner: RoleId;
	kind: ActionKind;
	business: BusinessId;
	counterparty: string;
	caps: Caps;
	conditions: readonly Condition[];
	signed_at: Instant;
	expires_at: Instant;
};
export type StandingAuthorization = StandingTerms & { id: StandingAuthorizationId };

// The keys of the signed document, as verifyDocument takes them.
export const STANDING_KEYS = ["business", "caps", "conditions", "counterparty", "entity", "expires_at", "kind", "owner", "signed_at"] as const;

// A kind a standing authorization may cover. Every other act is excluded: the owner-only acts, which are owner
// exceptions and never action kinds, a policy change, a hold release, and each kind whose row says no.
export const isCoverable = (k: unknown): k is ActionKind => isActionKind(k) && ACTION_KINDS[k].standingCover;
export const COVERABLE: readonly ActionKind[] = (Object.keys(ACTION_KINDS) as ActionKind[]).filter(isCoverable);

// The end of the act that asks the owner to approve what nobody below the owner can. Such a request opens an exception
// instead of a route to the owner, so no authorization answers it.
export const NO_APPROVER = "nobody below the owner can approve it";

export type StandingRefusal = "excluded_act" | "expiry_over_90_days" | "invalid_standing";

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const positive: Parser<Cents> = (raw, path) => {
	const c = parseCents(raw, path);
	return c.ok && c.value <= 0 ? { ok: false, errors: [`${path} must be positive`] } : c;
};
const days: Parser<number> = (raw, path) => (Number.isSafeInteger(raw) && (raw as number) >= 1 && (raw as number) <= STANDING_MAX_DAYS ? ok(raw as number) : { ok: false, errors: [`${path} must be 1 to ${STANDING_MAX_DAYS} days`] });
const parseCaps = object({ per_action_cents: positive, period_cents: positive, period_days: days });
const parseCondition = object({ condition: oneOf(["plan"]), period: oneOf(["once", "month"]), unit_cents: (raw, path) => parseCents(raw, path), min_term_months: nat });

// The signed body, parsed. An excluded act or a lifetime over 90 days has its own refusal.
export function parseStanding(body: Record<string, unknown>): { ok: true; value: StandingTerms } | { ok: false; reason: StandingRefusal; errors: string[] } {
	const { kind, ...rest } = body;
	if (!isCoverable(kind)) return { ok: false, reason: "excluded_act", errors: [`${String(kind)} is not a kind a standing authorization may cover`] };
	const parsed = object({
		entity: (raw, path) => parseId("legal_entity", raw, path),
		owner: (raw, path) => parseId("role", raw, path),
		business: (raw, path) => parseId("business", raw, path),
		counterparty: (raw, path) => parseKey(raw, path),
		caps: parseCaps,
		conditions: listOf(parseCondition),
		signed_at: parseInstant,
		expires_at: parseInstant,
	})(rest, "standing");
	if (!parsed.ok) return { ok: false, reason: "invalid_standing", errors: parsed.errors };
	const t = { ...(parsed.value as Omit<StandingTerms, "kind">), kind };
	if (t.caps.per_action_cents > t.caps.period_cents) return { ok: false, reason: "invalid_standing", errors: ["standing.caps.per_action_cents must not exceed period_cents"] };
	if (t.conditions.length && kind !== "purchase") return { ok: false, reason: "invalid_standing", errors: ["standing.conditions: a plan condition applies to a purchase only"] };
	const life = Date.parse(t.expires_at) - Date.parse(t.signed_at);
	if (life <= 0 || life > STANDING_MAX_DAYS * DAY_MS) return { ok: false, reason: "expiry_over_90_days", errors: [`standing.expires_at must be after signed_at and at most ${STANDING_MAX_DAYS} days after it`] };
	return { ok: true, value: t };
}

// Who or what the action pays or reaches: the counterparty an authorization names.
export function counterpartyOf(a: Action): string | null {
	switch (a.kind) {
		case "purchase":
			return a.vendor;
		case "refund":
			return a.charge;
		case "mail.send":
			return "customer" in a.to ? a.to.customer : a.to.lead;
		default:
			return null;
	}
}

// The money an action commits, which the caps count. A data action commits none.
export function amountOf(a: Action): Cents {
	return (a.kind === "purchase" || a.kind === "refund" ? a.amount_cents : 0) as Cents;
}

export type CoverMiss = "kind" | "entity" | "business" | "counterparty" | "not_live" | "condition" | "per_action_cap" | "period_cap";

// Why `s` does not cover the action at `at`, or null when it does. `used` is what the requests approved under `s` in
// the period_days before `at` commit, an approval exactly period_days old included.
export function coverMiss(s: StandingAuthorization, a: Action, at: Instant, used: number): CoverMiss | null {
	if (a.kind !== s.kind) return "kind";
	if (a.entity !== s.entity) return "entity";
	if (a.business !== s.business) return "business";
	if (counterpartyOf(a) !== s.counterparty) return "counterparty";
	if (Date.parse(at) < Date.parse(s.signed_at) || Date.parse(at) >= Date.parse(s.expires_at)) return "not_live";
	for (const c of s.conditions)
		if (a.kind !== "purchase" || a.terms.period !== c.period || a.terms.unit_cents !== c.unit_cents || a.terms.min_term_months !== c.min_term_months) return "condition";
	const amount = amountOf(a);
	if (amount > s.caps.per_action_cents) return "per_action_cap";
	if (used + amount > s.caps.period_cents) return "period_cap";
	return null;
}
