import assert from "node:assert/strict";
import { test } from "node:test";
import { type BusinessId, type LegalEntityId, newId, type StandingAuthorizationId } from "../ids.ts";
import type { Instant, VendorKey } from "../treasury/keys.ts";
import type { ActionOf } from "./action.ts";
import { ACTION_KINDS, checkRegistry, type KindRule } from "./kinds.ts";
import { coverMiss, parseStanding, type StandingAuthorization } from "./standing.ts";

const entity = newId("legal_entity") as LegalEntityId;
const business = newId("business") as BusinessId;
const T0 = "2026-12-01T00:00:00.000Z" as Instant;
const days = (n: number) => new Date(Date.parse(T0) + n * 86_400_000).toISOString() as Instant;
const body = (over: Record<string, unknown> = {}) => ({
	entity,
	owner: newId("role"),
	kind: "purchase",
	business,
	counterparty: "example-hosting",
	caps: { per_action_cents: 40_000, period_cents: 80_000, period_days: 30 },
	conditions: [{ condition: "plan", period: "month", unit_cents: 2800, min_term_months: 12 }],
	signed_at: T0,
	expires_at: days(90),
	...over,
});
const sta = (over: Record<string, unknown> = {}): StandingAuthorization => {
	const p = parseStanding(body(over));
	return p.ok ? { ...p.value, id: newId("standing_authorization") as StandingAuthorizationId } : assert.fail(p.errors.join("; "));
};
const reason = (over: Record<string, unknown>) => {
	const p = parseStanding(body(over));
	return p.ok ? "ok" : p.reason;
};
const renewal = (over: Partial<ActionOf<"purchase">> = {}): ActionOf<"purchase"> =>
	({
		kind: "purchase",
		entity,
		business,
		vendor: "example-hosting" as VendorKey,
		account: "5400",
		category: "tools",
		ceilings: [],
		experiment: null,
		terms: { period: "month", unit_cents: 2800, min_term_months: 12, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 },
		expires_at: days(7),
		merchant: "Example Hosting",
		checkout_domain: "billing.example.com",
		payment_details: "card-on-file-1",
		quoted_at: T0,
		amount_cents: 33_600,
		currency: "USD",
		...over,
	}) as ActionOf<"purchase">;

test("Unit: signing an authorization for an excluded act, such as account creation, a policy change or a hold release, fails", () => {
	for (const kind of ["account.create", "policy.change", "hold.release", "bank.transfer", "vendor.update_payment_details", "card.raise_limit", "connector.grant_scope", "billing.pause", "ledger.correction", "venture.wind_down", 7])
		assert.equal(reason({ kind }), "excluded_act", String(kind));
	for (const kind of ["purchase", "refund", "mail.send"]) assert.equal(ACTION_KINDS[kind as "purchase"].standingCover, true, kind);
	assert.equal(reason({}), "ok");
});

test("Unit: an authorization lives at most 90 days, and its per-action cap is within its period cap", () => {
	assert.equal(reason({ expires_at: days(90) }), "ok");
	assert.equal(reason({ expires_at: new Date(Date.parse(days(90)) + 1).toISOString() }), "expiry_over_90_days");
	assert.equal(reason({ expires_at: T0 }), "expiry_over_90_days");
	assert.equal(reason({ caps: { per_action_cents: 90_000, period_cents: 80_000, period_days: 30 } }), "invalid_standing");
	assert.equal(reason({ caps: { per_action_cents: 0, period_cents: 80_000, period_days: 30 } }), "invalid_standing");
	assert.equal(reason({ caps: { per_action_cents: 1, period_cents: 80_000, period_days: 91 } }), "invalid_standing");
	assert.equal(reason({ extra: 1 }), "invalid_standing");
});

test("Unit: a request above the per-action or period cap is not covered, and an expired authorization covers nothing", () => {
	const s = sta();
	assert.equal(coverMiss(s, renewal(), days(1), 0), null);
	assert.equal(coverMiss(s, renewal(), days(1), 80_000 - 33_600), null, "exactly at the period cap");
	assert.equal(coverMiss(s, renewal(), days(1), 80_000 - 33_600 + 1), "period_cap");
	assert.equal(coverMiss(sta({ caps: { per_action_cents: 33_599, period_cents: 80_000, period_days: 30 } }), renewal(), days(1), 0), "per_action_cap");
	assert.equal(coverMiss(s, renewal(), days(90), 0), "not_live", "it lapses at its expires_at");
	assert.equal(coverMiss(s, renewal(), days(-1), 0), "not_live", "and covers nothing before it is signed");
	assert.equal(coverMiss(s, renewal({ vendor: "other-hosting" as VendorKey }), days(1), 0), "counterparty");
	assert.equal(coverMiss(s, renewal({ business: newId("business") as BusinessId }), days(1), 0), "business");
	assert.equal(coverMiss(s, renewal({ terms: { ...renewal().terms, unit_cents: 2900 as never } }), days(1), 0), "condition", "only on the existing plan");
	assert.equal(coverMiss(s, renewal({ entity: newId("legal_entity") as LegalEntityId }), days(1), 0), "entity");
});

test("G-19: a kind that standing authorizations may cover is a routed spend or data kind", () => {
	assert.deepEqual(checkRegistry(), []);
	const planted: Record<string, KindRule> = {
		...ACTION_KINDS,
		"policy.edit": { ...ACTION_KINDS.purchase, permission: "policy", rail: null },
		"hold.lift": { ...ACTION_KINDS.purchase, permission: "hold.release", rail: null },
		"ads.pause": { ...ACTION_KINDS["ads.pause"], standingCover: true },
	};
	assert.deepEqual(checkRegistry(planted), [
		{ kind: "ads.pause", problem: "standing_cover_excluded" },
		{ kind: "policy.edit", problem: "standing_cover_excluded" },
		{ kind: "hold.lift", problem: "standing_cover_excluded" },
	]);
});
