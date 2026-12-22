// Standing authorizations on Postgres (build plan PR-07a). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/authority/standing.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "../../db/db-test.ts";
import { type RoleTitle } from "../../core/authority/kinds.ts";
import { canonical } from "../../core/authority/digest.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type LegalEntityId, newId, type OwnerExceptionId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { authority } from "./authority.ts";
import { type ProposalInput, proposeStanding, standingView } from "./standing.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const ceoKey = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

let s: Scratch;
before(async () => {
	s = await scratch("standing");
});
after(async () => {
	await s.drop();
});

const T0 = "2026-12-01T00:00:00.000Z" as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller"];
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
// G-13: a $28 a month plan with a 12-month term commits 33,600 cents, above the CEO's $250 limit.
const PLAN = { period: "month", unit_cents: 2800, min_term_months: 12, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 } as const;

// One entity with a funded treasury, one business, a role per title, an owner-signed spend delegation for every
// agent approver, the hosting vendor's monthly plan and a mail vendor's one-off price.
async function world(opts: { cents?: number; policy?: unknown } = {}) {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	const task = newId("task") as TaskId;
	const tty = newId("task_type");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, opts.policy ?? vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" || t === "worker" ? business : null, t]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role.worker]);
	await openTreasury(s.control, entity);
	const t = treasury(s.control, entity);
	await fund({ entity, t } as World, opts.cents ?? 2_000_000, T0);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const title of ["gm", "director", "ceo"] as const) ok(await a.delegate(signDocument({ role: role[title], kind: "spend", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const hosting = "example-hosting" as VendorKey;
	const mail = "example-mail" as VendorKey;
	ok(await a.registerVendor({ vendor: hosting, merchant: "Example Hosting", checkout_domain: "billing.example.com", payment_ref: "card-on-file-1", at: T0 }));
	ok(await a.recordQuote({ vendor: hosting, quoted_at: T0, ...PLAN, source: "billing page" }));
	ok(await a.registerVendor({ vendor: mail, merchant: "Example Mail", checkout_domain: "pay.example.org", payment_ref: "card-on-file-2", at: T0 }));
	ok(await a.recordQuote({ vendor: mail, quoted_at: T0, period: "once", unit_cents: 2000, min_term_months: 0, source: "price API" }));
	const purchase = (over: Record<string, unknown> = {}) => ({ kind: "purchase", entity, business, vendor: hosting, account: "5400", category: "tools", ceilings: [], experiment: null, terms: PLAN, expires_at: WEEK, ...over });
	const oneOff = { vendor: mail, terms: { ...PLAN, period: "once", unit_cents: 2000, min_term_months: 0 } };
	// What the owner signs: by default, the hosting plan's renewals for 90 days, at most two of them in 30 days.
	const standing = (over: Record<string, unknown> = {}, key = owner.privateKey) =>
		signDocument(
			{
				entity,
				owner: role.owner,
				kind: "purchase",
				business,
				counterparty: hosting,
				caps: { per_action_cents: 33_600, period_cents: 67_200, period_days: 30 },
				conditions: [{ condition: "plan", period: "month", unit_cents: 2800, min_term_months: 12 }],
				signed_at: T0,
				expires_at: hoursAfter(T0, 24 * 90),
				...over,
			},
			key,
		);
	const submit = (draft: Record<string, unknown>, at: Instant = T1) => a.submit({ requester: role.worker, task, draft, at });
	const reserved = async (req: string) => (await s.admin.query("select count(*)::int as months, coalesce(sum(amount_cents), 0)::int as cents, array_agg(distinct approver) as approvers from reservation where action_request = $1", [req])).rows[0];
	return { entity, business, role, a, t, hosting, purchase, oneOff, standing, submit, reserved };
}

test("Result: a renewal above the CEO's limit, covered by a standing authorization, is approved without an owner exception, and its decision cites the sta_ id", async () => {
	const w = await world();
	const before = ok(await w.submit(w.purchase()));
	assert.deepEqual([before.state, before.approvers, before.standing], ["pending_approval", ["owner"], null], "with no authorization the renewal waits for the owner");
	const sta = ok(await w.a.signStanding(w.standing()));
	assert.match(sta, /^sta_/);
	const sub = ok(await w.submit(w.purchase()));
	assert.deepEqual([sub.state, sub.approvers, sub.owner_exception, sub.standing], ["approved", ["owner"], null, sta]);
	const dec = await s.admin.query("select approver, outcome, standing_authorization, expires_at from decision where action_request = $1", [sub.request]);
	assert.deepEqual(dec.rows, [{ approver: w.role.owner, outcome: "approved", standing_authorization: sta, expires_at: new Date(WEEK) }]);
	assert.equal((await s.admin.query("select count(*)::int as n from owner_exception where action_request = $1", [sub.request])).rows[0].n, 0);
	const events = await s.admin.query("select type, payload ->> 'standing_authorization' as sta from event where payload ->> 'action_request' = $1 order by chain, seq", [sub.request]);
	assert.deepEqual(events.rows, [
		{ type: "action.requested", sta: null },
		{ type: "approval.requested", sta: null },
		{ type: "approval.decided", sta },
	]);
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'standing_authorization.signed' and payload ->> 'standing_authorization' = $1", [sta])).rows[0].n, 1);
});

test("Unit: replaying a signed standing authorization returns its id and keeps its period cap", async () => {
	const w = await world();
	const doc = w.standing();
	const sta = ok(await w.a.signStanding(doc));
	assert.equal(ok(await w.a.signStanding(doc)), sta, "the same document");
	// The same terms with the signature in another base64 spelling Buffer accepts are the same authorization.
	const { signature, ...terms } = JSON.parse(doc);
	const respelled = canonical({ ...terms, signature: Buffer.from(signature, "base64").toString("base64url") });
	assert.equal(ok(await w.a.signStanding(respelled)), sta, "the same terms, respelled");
	const count = async (sql: string) => (await s.admin.query(sql, [w.entity])).rows[0].n;
	assert.equal(await count("select count(*)::int as n from standing_authorization where entity = $1"), 1);
	assert.equal(await count("select count(*)::int as n from event e join standing_authorization a on a.id = e.payload ->> 'standing_authorization' where e.type = 'standing_authorization.signed' and a.entity = $1"), 1);
	const states = [];
	for (let i = 0; i < 4; i++) states.push(ok(await w.submit(w.purchase())).state);
	assert.deepEqual(states, ["approved", "approved", "pending_approval", "pending_approval"], "a period cap of two renewals approves two");
});

test("Unit: a request above the per-action or period cap routes to the owner", async () => {
	const w = await world();
	ok(await w.a.signStanding(w.standing({ caps: { per_action_cents: 33_599, period_cents: 67_200, period_days: 30 } })));
	assert.deepEqual(ok(await w.submit(w.purchase())).state, "pending_approval", "one cent above the per-action cap");
	// The vendor drops its price to $27: the renewal fits the per-action cap, but not the "existing plan" condition.
	ok(await w.a.recordQuote({ vendor: w.hosting, quoted_at: T1, ...PLAN, unit_cents: 2700, source: "billing page" }));
	assert.deepEqual(ok(await w.submit(w.purchase({ terms: { ...PLAN, unit_cents: 2700 } }))).state, "pending_approval", "a renewal off the existing plan is the owner's");
	const v = await world();
	const sta = ok(await v.a.signStanding(v.standing({ caps: { per_action_cents: 33_600, period_cents: 67_199, period_days: 30 } })));
	assert.equal(ok(await v.submit(v.purchase())).standing, sta);
	const later = (h: number) => v.submit(v.purchase({ expires_at: hoursAfter(T1, h + 24) }), hoursAfter(T1, h));
	const second = ok(await later(24 * 29));
	assert.deepEqual([second.state, second.standing], ["pending_approval", null], "the second renewal in 30 days is one cent above the period cap");
	const exact = ok(await later(24 * 30));
	assert.deepEqual([exact.state, exact.standing], ["pending_approval", null], "an approval made exactly a period ago still counts");
	assert.equal(ok(await later(24 * 30 + 1)).standing, sta, "the first one has left the period");
});

test("Unit: at the launch policy a covered renewal is approved, treasury rejects it on the velocity cap, and the period cap still counts it", async () => {
	// The launch velocity cap is $100 in 24 hours, below the $336 renewal, so a covered spend over $100 is approved and
	// then rejected.
	const w = await world();
	const sta = ok(await w.a.signStanding(w.standing({ caps: { per_action_cents: 33_600, period_cents: 67_199, period_days: 30 } })));
	const first = ok(await w.submit(w.purchase()));
	assert.deepEqual([first.state, first.standing], ["approved", sta]);
	assert.deepEqual(await w.a.reserve({ request: first.request, at: T1 }), { ok: false, reason: "treasury_rejected", treasury: "velocity_cap" });
	const second = ok(await w.submit(w.purchase()));
	assert.deepEqual([second.state, second.standing], ["pending_approval", null], "the rejected renewal still fills the period cap");
});

test("Unit: when several live authorizations cover a request, the one that expires first approves it", async () => {
	const w = await world();
	ok(await w.a.signStanding(w.standing()));
	const first = ok(await w.a.signStanding(w.standing({ expires_at: hoursAfter(T0, 24 * 30) })));
	ok(await w.a.signStanding(w.standing({ expires_at: hoursAfter(T0, 24 * 60) })));
	assert.equal(ok(await w.submit(w.purchase())).standing, first);
});

test("Unit: a standing authorization covers a request only when its first route is to the owner alone", async () => {
	// A $20 purchase routes to the GM.
	const w = await world();
	ok(await w.a.signStanding(w.standing({ counterparty: "example-mail", conditions: [] })));
	const small = ok(await w.submit(w.purchase(w.oneOff)));
	assert.deepEqual([small.state, small.approvers, small.standing], ["pending_approval", ["gm"], null]);
	// With less free cash than the $336 renewal, nobody is within limits, so it routes to an owner exception.
	const v = await world({ cents: 30_000 });
	ok(await v.a.signStanding(v.standing()));
	const big = ok(await v.submit(v.purchase()));
	assert.deepEqual([big.state, big.approvers, big.standing], ["pending_approval", ["owner"], null]);
	assert.match(big.owner_exception ?? "", /^ox_/);
});

test("Unit: an expired authorization covers nothing", async () => {
	const w = await world();
	const sta = ok(await w.a.signStanding(w.standing({ expires_at: hoursAfter(T0, 2) })));
	assert.equal(ok(await w.submit(w.purchase(), T1)).standing, sta);
	const lapsed = ok(await w.submit(w.purchase(), hoursAfter(T0, 2)));
	assert.deepEqual([lapsed.state, lapsed.standing], ["pending_approval", null], "it lapses at its expires_at");
	const decision = (at: Instant, expires: Instant) =>
		s.control.query(
			`insert into decision (id, action_request, requester, digest, approver, outcome, decided_at, expires_at, policy_version, standing_authorization)
			select $1, q.id, q.requester, q.digest, $2, 'approved', $3, $4, (select id from policy_version where entity = $5), $6 from action_request q where q.id = $7`,
			[newId("decision"), w.role.owner, at, expires, w.entity, sta, lapsed.request],
		);
	await assert.rejects(decision(hoursAfter(T0, 2), hoursAfter(T0, 2)), { code: "23514", constraint: "standing_cover" }, "the database refuses a decision under a lapsed authorization");
	await assert.rejects(decision(T1, WEEK), { code: "23514", constraint: "standing_cover" }, "and an approval that outlives its authorization");
});

test("Unit: signing an authorization for an excluded act, such as account creation, a policy change or a hold release, fails", async () => {
	const w = await world();
	for (const kind of ["account.create", "policy.change", "hold.release", "vendor.update_payment_details", "card.create"]) assert.equal(reason(await w.a.signStanding(w.standing({ kind }))), "excluded_act", kind);
	assert.equal(reason(await w.a.signStanding(w.standing({ expires_at: hoursAfter(T0, 24 * 90 + 1) }))), "expiry_over_90_days");
	assert.equal(reason(await w.a.signStanding(w.standing({}, ceoKey.privateKey))), "owner_signature_required");
	assert.equal(reason(await w.a.signStanding(w.standing({ owner: w.role.ceo }))), "owner_signature_required", "the owner's key signs for the owner's role only");
	const insert = (over: Record<string, unknown>) => {
		const row = { id: newId("standing_authorization"), entity: w.entity, owner: w.role.owner, kind: "purchase", business: w.business, counterparty: w.hosting, caps: { per_action_cents: 1, period_cents: 1, period_days: 1 }, conditions: [], signed_at: T0, expires_at: hoursAfter(T0, 24), signature: "x", ...over };
		const cols = Object.keys(row);
		return s.control.query(`insert into standing_authorization (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row).map((v) => (typeof v === "object" ? JSON.stringify(v) : v)));
	};
	await assert.rejects(insert({ kind: "card.create" }), { code: "23514", constraint: "standing_cover_kind" });
	await assert.rejects(insert({ owner: w.role.ceo }), { code: "23514", constraint: "standing_signer" });
	await assert.rejects(insert({ expires_at: hoursAfter(T0, 24 * 90 + 1) }), { code: "23514", constraint: "standing_lifetime" });
	await assert.rejects(insert({ caps: { per_action_cents: 2, period_cents: 1, period_days: 1 } }), { code: "23514", constraint: "standing_caps" });
	const valid: Record<string, number> = { per_action_cents: 1, period_cents: 1, period_days: 1 };
	for (const missing of Object.keys(valid)) {
		const { [missing]: _, ...caps } = valid;
		await assert.rejects(insert({ caps }), { code: "23514", constraint: "standing_caps" }, `caps without ${missing}`);
		await assert.rejects(insert({ caps: { ...caps, [missing]: null } }), { code: "23514", constraint: "standing_caps" }, `caps with a null ${missing}`);
	}
	await insert({});
	await assert.rejects(s.control.query("update standing_authorization set expires_at = expires_at + interval '1 day'"), { code: "42501" }, "a change is a new authorization");
});

test("Unit: treasury still rejects a covered request when its envelope is empty", async () => {
	const w = await world();
	const { state } = await w.t.snapshot(T1);
	assert.equal((await w.t.post({ type: "envelope.moved", id: `${w.entity}/drain`, from: "tools", to: "unallocated", amount: state.envelopes.tools, approver: "owner", at: T1 } as never)).kind, "applied");
	assert.equal((await w.t.snapshot(T1)).state.envelopes.tools, 0);
	ok(await w.a.signStanding(w.standing()));
	const sub = ok(await w.submit(w.purchase()));
	assert.equal(sub.state, "approved");
	assert.deepEqual(await w.a.reserve({ request: sub.request, at: T1 }), { ok: false, reason: "treasury_rejected", treasury: "category_exhausted" });
	assert.deepEqual(await w.reserved(sub.request), { months: 0, cents: 0, approvers: null });
});

test("G-09: the velocity cap counts decisions approved under a standing authorization, and the approver comes from the signed decision row", async () => {
	// The launch cap is $100 in 24 hours. Raise it to $350, so one $336 renewal fits and a $20 purchase after it does not.
	const policy = { ...(vectors.policy as Record<string, unknown>), velocity_cap: { window_hours: 24, max_cents: 35_000 } };
	const w = await world({ policy });
	assert.equal(reason(await w.submit({ ...w.purchase(), approver: "owner" })), "invalid_draft", "a request cannot name its approver");
	ok(await w.a.signStanding(w.standing()));
	const renewal = ok(await w.submit(w.purchase()));
	ok(await w.a.reserve({ request: renewal.request, at: T1 }));
	assert.deepEqual(await w.reserved(renewal.request), { months: 12, cents: 33_600, approvers: ["standing"] });
	const after = ok(await w.submit(w.purchase(w.oneOff)));
	ok(await w.a.decide({ request: after.request, approver: w.role.gm, outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	assert.deepEqual(await w.a.reserve({ request: after.request, at: T1 }), { ok: false, reason: "treasury_rejected", treasury: "velocity_cap" });

	// The same renewal approved by the owner in person does not count, and the same $20 purchase reserves.
	const v = await world({ policy });
	const owned = ok(await v.submit(v.purchase()));
	ok(await v.a.decide({ request: owned.request, approver: v.role.owner, outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await v.a.reserve({ request: owned.request, at: T1 }));
	assert.deepEqual(await v.reserved(owned.request), { months: 12, cents: 33_600, approvers: ["owner"] });
	const small = ok(await v.submit(v.purchase(v.oneOff)));
	ok(await v.a.decide({ request: small.request, approver: v.role.gm, outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await v.a.reserve({ request: small.request, at: T1 }));
});

test("L148: the CEO proposes to the owner only terms that some of what went to the owner would have met, once at a time, and the proposal carries what they would have covered", async () => {
	const w = await world();
	const ctx = { entity: w.entity, role: w.role.ceo, task: newId("task"), policyVersion: (await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id as string, at: T1 };
	const terms: ProposalInput = { kind: "purchase", business: w.business, counterparty: w.hosting, per_action_cents: 33_600, period_cents: 67_200, period_days: 30, days: 90, reason: "the plan renews each month and you approved each one", plan: { unit_cents: 2800, min_term_months: 12 } };
	const propose = async (over: Partial<ProposalInput> = {}) => {
		const c = await s.control.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const r = await proposeStanding(c, ctx, { ...terms, ...over });
			await c.query("commit");
			return r;
		} finally {
			c.release();
		}
	};
	const opened = async () => (await s.admin.query("select o.business, o.act, e.payload, e.actor, o.cleared_at from owner_exception o join event e on e.payload ->> 'owner_exception' = o.id where e.entity = $1 and e.payload ? 'standing'", [w.entity])).rows;
	// Nothing went to the owner yet. The CEO's own approvals are none of the owner's, so a proposal cannot replace them.
	ok(await w.submit(w.purchase(w.oneOff)));
	assert.deepEqual([reason(await propose()), reason(await propose({ counterparty: "example-mail", plan: undefined }))], ["covers_nothing", "covers_nothing"]);
	const asked = [];
	for (let i = 0; i < 4; i++) asked.push(ok(await w.submit(w.purchase())).request);
	// The first of them went to the owner 40 days before the rest, outside the 30-day period.
	const c = await s.admin.connect();
	await c.query("set session_replication_role = replica");
	await c.query("update event set at = at - interval '40 days' where type = 'action.requested' and payload ->> 'action_request' = $1", [asked[0]]);
	await c.query("reset session_replication_role");
	c.release();
	// A request that nobody below the owner could approve opened an exception of its own, which no authorization answers.
	const alone = ok(await w.submit(w.purchase())).request;
	await s.admin.query("insert into owner_exception (id, business, deadline, act, action_request) values ($1, $2, now(), 'approve purchase: nobody below the owner can approve it', $3)", [newId("owner_exception"), w.business, alone]);
	const other = await world();
	ok(await other.submit(other.purchase()));
	// Terms the owner could not sign, and terms none of the four would have met.
	assert.equal(reason(await propose({ kind: "staffing.request" })), "excluded_act");
	assert.equal(reason(await propose({ days: 91 })), "expiry_over_90_days");
	assert.equal(reason(await propose({ per_action_cents: 70_000 })), "invalid_standing");
	const none = await propose({ per_action_cents: 33_599 });
	assert.deepEqual([reason(none), (none as { message?: string }).message], ["covers_nothing", "of 4 such requests that went to the owner in the last 90 days, these terms would have covered none"]);
	assert.equal(reason(await propose({ plan: { unit_cents: 2900, min_term_months: 12 } })), "covers_nothing");
	assert.deepEqual(await opened(), []);
	// The period cap takes two of the last three, and the one before them counts toward an earlier period.
	const first = ok((await propose()) as { ok: true; value: { owner_exception: OwnerExceptionId; past: { requests: number; cents: number; missed: number; instances: { request: string }[] } } });
	assert.deepEqual([first.past.requests, first.past.cents, first.past.missed, first.past.instances.map((p) => p.request)], [3, 100_800, 1, asked.slice(0, 3)]);
	const [ox] = await opened();
	assert.deepEqual([ox.business, ox.act, ox.actor, ox.payload.standing.caps, ox.payload.standing.conditions, ox.payload.standing.days], [w.business, "Decide the CEO's proposed standing authorization: purchase from example-hosting", `${w.role.ceo}@office_control`, { per_action_cents: 33_600, period_cents: 67_200, period_days: 30 }, [{ condition: "plan", period: "month", unit_cents: 2800, min_term_months: 12 }], 90]);
	assert.equal(reason(await propose({ period_cents: 100_800 })), "already_proposed");
	assert.equal(ok(await w.submit(w.purchase())).state, "pending_approval", "a proposal approves nothing");

	// What the CEO reads: the five that still go to the owner, the proposal that waits, and then what the owner did.
	const view = async () => standingView(s.control, w.entity, T1);
	const v = await view();
	assert.deepEqual(v.to_owner.map(({ first: _, last: __, ...g }) => g), [{ kind: "purchase", business: w.business, counterparty: w.hosting, requests: 5, approved_by_authorization: 0, cents: 168_000, largest_cents: 33_600 }]);
	assert.deepEqual([v.authorizations, v.proposals.map((p) => p.state), v.kinds], [[], ["waiting"], ["purchase", "refund", "mail.send"]]);
	ok(await w.a.clearException({ exception: first.owner_exception, owner: w.role.owner, minutes: 2, at: T1 }));
	assert.deepEqual((await view()).proposals.map((p) => p.state), ["not_signed"]);
	// The owner's signature, later than the proposal, answers it. An earlier one for the same thing does not.
	const now = new Date().toISOString() as Instant;
	ok((await propose()) as never);
	const early = ok(await w.a.signStanding(w.standing()));
	assert.deepEqual((await view()).proposals.map((p) => p.state).sort(), ["not_signed", "waiting"]);
	const sta = ok(await w.a.signStanding(w.standing({ signed_at: hoursAfter(now, 1), expires_at: hoursAfter(now, 24 * 90) })));
	const covered = ok(await w.submit(w.purchase()));
	assert.equal(covered.standing, early, "the one that expires first");
	const after = await view();
	assert.deepEqual(after.proposals.map((p) => p.state), ["signed", "signed"]);
	assert.deepEqual(after.authorizations.map((x) => [x.standing_authorization, x.requests, x.used_cents]), [[early, 1, 33_600], [sta, 0, 0]]);
	assert.deepEqual([after.to_owner[0]?.requests, after.to_owner[0]?.approved_by_authorization], [6, 1]);
	assert.deepEqual((await standingView(s.control, w.entity, hoursAfter(now, 24 * 95))).to_owner, [], "what is older than 90 days is not repeated");
});
