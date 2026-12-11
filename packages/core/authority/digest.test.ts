import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cents } from "../cents.ts";
import type { BusinessId, DecisionId, LegalEntityId, PolicyVersionId, RoleId, ActionRequestId, CeilingId } from "../ids.ts";
import type { Instant, VendorKey } from "../treasury/keys.ts";
import { type Action, type ActionOf, type LedgerAccount, parseDraft } from "./action.ts";
import { approvalState, type Decision } from "./decision.ts";
import { digestOf } from "./digest.ts";

const c = (n: number) => n as Cents;
const purchase: ActionOf<"purchase"> = {
	kind: "purchase",
	entity: "ent_01JDQ0000000000000000000AA" as LegalEntityId,
	business: "biz_01JDQ0000000000000000000AA" as BusinessId,
	vendor: "example-hosting" as VendorKey,
	account: "5400" as LedgerAccount,
	category: "tools",
	ceilings: ["cel_01JDQ0000000000000000000AA" as CeilingId],
	experiment: null,
	terms: { period: "month", unit_cents: c(2800), min_term_months: 12, fees_cents: c(0), tax_cents: c(0), usage_cap_cents: c(0) },
	expires_at: "2026-12-08T00:00:00.000Z" as Instant,
	merchant: "Example Hosting",
	checkout_domain: "billing.example.com",
	payment_details: "pd-1",
	quoted_at: "2026-11-30T00:00:00.000Z" as Instant,
	amount_cents: c(33_600),
	currency: "USD",
};

// Every leaf of a JSON value, as a path and a changed copy of the whole value.
function* variants(v: unknown, path: string[] = []): Generator<[string, unknown]> {
	if (Array.isArray(v)) {
		for (let i = 0; i < v.length; i++) for (const [p, x] of variants(v[i], [...path, String(i)])) yield [p, v.map((y, j) => (j === i ? x : y))];
		yield [`${path.join(".")}[+]`, [...v, v[0] ?? "extra"]];
	} else if (typeof v === "object" && v !== null) {
		for (const [k, x] of Object.entries(v)) for (const [p, y] of variants(x, [...path, k])) yield [p, { ...v, [k]: y }];
	} else yield [path.join("."), typeof v === "number" ? v + 1 : typeof v === "boolean" ? !v : v === null ? "x" : `${String(v)}x`];
}

const approval = (a: Action): Decision & { outcome: "approved" } => ({
	id: "dec_01JDQ0000000000000000000AA" as DecisionId,
	request: "req_01JDQ0000000000000000000AA" as ActionRequestId,
	requester: "role_01JDQ0000000000000000000AA" as RoleId,
	digest: digestOf(a),
	by: { via: "role", role: "role_01JDQ0000000000000000000AB" as RoleId, title: "owner" },
	policy_version: "pol_01JDQ0000000000000000000AA" as PolicyVersionId,
	decided_at: "2026-11-30T00:00:00.000Z" as Instant,
	challenger: null,
	citations: [],
	outcome: "approved",
	expires_at: "2026-12-01T00:00:00.000Z" as Instant,
});

test("Unit: changing any field of an approved request changes its digest, and the old approval does not cover it", () => {
	const approved = approval(purchase);
	assert.deepEqual(approvalState(["owner"], digestOf(purchase), [approved]), { state: "approved", expires_at: approved.expires_at });
	const seen = new Set([digestOf(purchase)]);
	let n = 0;
	for (const [path, changed] of variants(purchase)) {
		const d = digestOf(changed as Action);
		assert.ok(!seen.has(d), `changing ${path} kept a digest already seen`);
		seen.add(d);
		assert.deepEqual(approvalState(["owner"], d, [approved]), { state: "pending", missing: ["owner"] }, path);
		n++;
	}
	assert.ok(n >= 20, `only ${n} fields were changed`);
});

test("the digest is the SHA-256 of the canonical JSON, independent of key order", () => {
	const reordered = Object.fromEntries(Object.entries(purchase).reverse()) as Action;
	assert.equal(digestOf(reordered), digestOf(purchase));
	assert.match(digestOf(purchase), /^[0-9a-f]{64}$/);
});

test("a draft is parsed at the boundary: registry ids only, and every field typed", () => {
	const { merchant, checkout_domain, payment_details, quoted_at, amount_cents, currency, ...draft } = purchase;
	assert.deepEqual(parseDraft(draft), { ok: true, value: draft });
	assert.equal(parseDraft({ ...draft, merchant }).ok, false, "a draft cannot carry a resolved destination");
	assert.equal(parseDraft({ ...draft, kind: "bank.transfer" }).ok, false);
	assert.equal(parseDraft({ ...draft, account: "54" }).ok, false);
	assert.equal(parseDraft({ ...draft, terms: { ...draft.terms, unit_cents: -1 } }).ok, false);
	assert.equal(parseDraft({ ...draft, terms: { ...draft.terms, period: "once" } }).ok, false, "a one-off purchase has no minimum term");
	// A purchase for a provisioning plan's step names the plan and the step. Left out, the field is absent, so the digest
	// of a purchase that names none is as before.
	const ref = { plan: "prv_01JDQ0000000000000000000AA", step: "data_plan" };
	assert.deepEqual(parseDraft({ ...draft, provisioning: ref }), { ok: true, value: { ...draft, provisioning: ref } });
	assert.equal(parseDraft({ ...draft, provisioning: { plan: "biz_01JDQ0000000000000000000AA", step: "data_plan" } }).ok, false);
	assert.equal(parseDraft({ ...draft, provisioning: { plan: ref.plan } }).ok, false);
	const parsed = parseDraft(draft);
	assert.ok(parsed.ok && !Object.hasOwn(parsed.value, "provisioning"));
	void [checkout_domain, payment_details, quoted_at, amount_cents, currency];
});
