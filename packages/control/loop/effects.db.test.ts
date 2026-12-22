// The effects of approved internal requests (effects.ts), each in its decision's transaction, against Postgres.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/effects.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type JournalEntryId, type LegalEntityId, newId, type PolicyVersionId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { authority } from "../authority/authority.ts";
import { postEntry } from "../ledger/ledger.ts";
import { joinable } from "../tools/joined.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { openTreasury } from "../treasury/treasury.ts";
import { ventures } from "../ventures/ventures.ts";
import { decisionEffects } from "./effects.ts";

const OPERATING = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const TITLES = ["owner", "ceo", "gm", "controller", "independent_reviewer"] as const satisfies readonly RoleTitle[];
type Title = (typeof TITLES)[number];
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const now = () => new Date().toISOString() as Instant;
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString() as Instant;
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));

let s: Scratch;
let a: ReturnType<typeof authority>;
const entity = newId("legal_entity") as LegalEntityId;
const policyVersion = newId("policy_version") as PolicyVersionId;
const type = newId("task_type");
const role = Object.fromEntries(TITLES.map((t) => [t, newId("role")])) as Record<Title, RoleId>;
let notices: string[] = [];
before(async () => {
	s = await scratch("effects");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [policyVersion, entity, vectors.policy]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [type]);
	for (const t of TITLES) await s.admin.query("insert into role values ($1, null, $2)", [role[t], t]);
	await openTreasury(s.control, entity);
	const joined = joinable(s.control);
	a = authority({ pool: joined.pool, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: OPERATING, claims: async () => new Map() });
	for (const t of TITLES) if (t !== "owner") for (const kind of ["spend", "data", "scope"]) ok(await a.delegate(signDocument({ role: role[t], kind, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const v = ventures({ pool: joined.pool, policy: OPERATING.ventures, ownerKey: owner.publicKey, now, onWindingDown: async (_, x) => void notices.push(x.business) });
	decisionEffects({ joined, authority: a, ventures: v });
});
after(() => s.drop());

const taskOf = async (by: Title, business: string | null = null): Promise<TaskId> => {
	const id = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [id, business, type, role[by]]);
	return id;
};
const request = async (by: Title, draft: Record<string, unknown>, business: string | null = null) => ok(await a.submit({ requester: role[by], task: await taskOf(by, business), draft: { entity, business, expires_at: inDays(3), ...draft }, at: now() })).request;
const decide = (request: string, by: Title, outcome: "approved" | "rejected" = "approved") => a.decide({ request: request as never, approver: role[by], outcome: outcome === "approved" ? { outcome, expires_at: inDays(2) } : { outcome, reason: "no" }, at: now() });
const requestState = async (id: string) => (await s.admin.query("select state from action_request where id = $1", [id])).rows[0].state;

test("03, G-23: the owner's approval of new payment details records them, usable 72 hours later, and a rejection records none", async () => {
	const draft = { kind: "vendor.update_payment_details", vendor: "example-hosting", checkout_domain: "pay.example.net", payment_ref: "card-2", confirmed_via: "phone on file" };
	ok(await a.registerVendor({ vendor: "example-hosting" as never, merchant: "Example Hosting", checkout_domain: "billing.example.com", payment_ref: "card-1", at: inDays(-10) }));
	const details = async () => (await s.admin.query("select checkout_domain, extract(epoch from usable_from - (select decided_at from decision d where d.id = decision))::int as after from payment_details where entity = $1 and decision is not null", [entity])).rows;
	ok(await decide(await request("controller", draft), "owner", "rejected"));
	assert.deepEqual(await details(), []);
	const d = ok(await decide(await request("controller", draft), "owner"));
	assert.deepEqual(await details(), [{ checkout_domain: "pay.example.net", after: 72 * 3600 }]);
	assert.ok((d as { applied?: { usable_from?: string } }).applied?.usable_from);
});

test("03: an approved ledger correction posts the reversal and the replacement as its preparer's, once, and a refused one leaves the request undecided", async () => {
	const c = await s.control.connect();
	const ctx = { entity, policyVersion, role: role.controller };
	const legs = (account: string, amount: number) => [{ account, business: null, amount }, { account: "1000", business: null, amount: -amount }];
	const wrong = (await postEntry(c, ctx, { effectiveOn: "2026-11-03", memo: "tools", legs: legs("5300", 1000) } as never)) as JournalEntryId;
	c.release();
	const entries = async () => (await s.admin.query("select from journal_entry where entity = $1", [entity])).rows.length;
	const correction = (entry: string, amount = 1000) => request("controller", { kind: "ledger.correction", entry, replacement: { effectiveOn: "2026-11-04", memo: "hosting", legs: legs("5400", amount) } });
	const rejected = await correction(wrong);
	ok(await decide(rejected, "independent_reviewer", "rejected"));
	assert.equal(await entries(), 1);
	const id = await correction(wrong);
	assert.equal((await decide(id, "controller")).ok, false, "its preparer");
	ok(await decide(id, "independent_reviewer"));
	assert.equal(await entries(), 3);
	assert.deepEqual((await s.admin.query("select e.actor, e.payload ->> 'reviewer' as reviewer from journal_entry j join event e on e.id = j.source_event where j.reverses = $1", [wrong])).rows, [{ actor: `${role.controller}@office_control`, reviewer: role.independent_reviewer }]);
	// A second correction of one entry breaks the ledger's rule, so neither it nor its decision lands.
	const again = await correction(wrong);
	assert.deepEqual(await decide(again, "independent_reviewer"), { ok: false, reason: "correction_refused" });
	assert.equal(await requestState(again), "pending_approval");
	assert.equal(await entries(), 3);
});

test("03: the CEO's approved wind-down moves the venture from the state it is in, in the decision's transaction, and a rejection moves nothing", async () => {
	const seen: string[] = [];
	for (const [state, event] of [["incubating", "pilot_failed"], ["operating", "thesis_falsified"], ["watch", "no_testable_cause"], ["turnaround", "turnaround_failed"]] as const) {
		const business = newId("business") as BusinessId;
		await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture', $3)", [business, entity, state]);
		const ask = async () => {
			const id = await request("gm", { kind: "venture.wind_down", reason: "the thesis is false" }, business);
			ok(await a.recordChallenge({ request: id, challenge: { challenger: role.independent_reviewer, evidence_at: inDays(-0.5), conclusion_at: now(), challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false } }));
			return id;
		};
		const at = async () => (await s.admin.query("select state from business where id = $1", [business])).rows[0].state;
		if (state === "incubating") {
			ok(await a.decide({ request: await ask(), approver: role.ceo, outcome: { outcome: "rejected", reason: "one more week" }, challenger: role.independent_reviewer, at: now() }));
			assert.equal(await at(), "incubating");
		}
		const id = await ask();
		ok(await a.decide({ request: id, approver: role.ceo, outcome: { outcome: "approved", expires_at: inDays(2) }, challenger: role.independent_reviewer, at: now() }));
		assert.equal(await at(), "winding_down");
		seen.push(...(await s.admin.query("select event, decided_by, request from venture_transition where business = $1", [business])).rows.map((r) => (assert.deepEqual([r.decided_by, r.request], [role.ceo, id]), r.event)));
		assert.equal(seen.at(-1), event);
	}
	assert.equal(notices.length, 4, "each move opened its notice");
	// A venture already winding down has no such move, so the approval does not land.
	const closing = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture', 'winding_down')", [closing, entity]);
	const id = await request("gm", { kind: "venture.wind_down", reason: "again" }, closing);
	ok(await a.recordChallenge({ request: id, challenge: { challenger: role.independent_reviewer, evidence_at: inDays(-0.5), conclusion_at: now(), challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false } }));
	const r = await a.decide({ request: id, approver: role.ceo, outcome: { outcome: "approved", expires_at: inDays(2) }, challenger: role.independent_reviewer, at: now() });
	assert.deepEqual([r.ok, (r as { reason?: string }).reason, await requestState(id)], [false, "no_transition", "pending_approval"]);
});
