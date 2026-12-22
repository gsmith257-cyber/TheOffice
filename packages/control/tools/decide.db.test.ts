// `decide` on a routed action request through the agent tools, against Postgres: passing it up a level, the claims an
// approval cites, the challenge control finds for it, and a returned request sent again (docs/spec/04-authority.md,
// escalation, returns and independent challenge; G-29). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/decide.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type LegalEntityId, type MemoryClaimId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { authority } from "../authority/authority.ts";
import { fund, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { toolServer } from "./server.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const now = () => new Date().toISOString() as Instant;
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString() as Instant;
const VENDOR = "example-hosting" as VendorKey;
const TITLES = ["owner", "ceo", "director", "gm", "worker", "independent_reviewer"] as const satisfies readonly RoleTitle[];
type Title = (typeof TITLES)[number];
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));

let s: Scratch;
let a: ReturnType<typeof authority>;
let server: ReturnType<typeof toolServer>;
const entity = newId("legal_entity") as LegalEntityId;
const business = newId("business") as BusinessId;
const type = newId("task_type");
const role = Object.fromEntries(TITLES.map((t) => [t, newId("role")])) as Record<Title, RoleId>;
const runs = {} as Record<Title, { run: string; key: string }>;
// The brain's claims, as control's main passes them: one current, one past its review date.
const [current, stale] = [newId("memory_claim"), newId("memory_claim")] as MemoryClaimId[];

before(async () => {
	s = await scratch("decidetool");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture', 'operating')", [business, entity]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [type]);
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" || t === "worker" ? business : null, t]);
	await openTreasury(s.control, entity);
	const claim = (id: MemoryClaimId, review_by: string) => [id, { id, status: "verified" as const, review_by: `${review_by}T00:00:00.000Z` as Instant }] as const;
	a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map([claim(current!, "2099-01-01"), claim(stale!, "2020-01-01")]) });
	for (const t of TITLES) if (t !== "owner") for (const kind of ["spend", "data", "scope"]) ok(await a.delegate(signDocument({ role: role[t], kind, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	// The wind-down's effect is control's (loop/effects.ts); here only the decision matters.
	a.onDecision("venture.wind_down", async () => ({ ok: true, value: {} }));
	ok(await a.registerVendor({ vendor: VENDOR, merchant: "Example Hosting", checkout_domain: "billing.example.com", payment_ref: "card-1", at: now() }));
	ok(await a.recordQuote({ vendor: VENDOR, quoted_at: now(), period: "once", unit_cents: 2000, min_term_months: 0, source: "price API" }));
	await fund({ entity, t: treasury(s.control, entity) } as World, 20_000_00, now());
	server = toolServer({ pool: s.control, authority: a, now });
	for (const t of TITLES) {
		const [task, run, key] = [await taskOf(t), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{decide,request_action}')", [run, task, role[t], entity, createHash("sha256").update(key).digest("hex")]);
		runs[t] = { run, key };
	}
});
after(() => s.drop());

async function taskOf(by: Title): Promise<TaskId> {
	const id = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [id, by === "gm" || by === "worker" ? business : null, type, role[by]]);
	return id;
}
const submit = async (by: Title, draft: Record<string, unknown>) => ok(await a.submit({ requester: role[by], task: await taskOf(by), draft: { entity, business, expires_at: inDays(5), ...draft }, at: now() })).request;
const purchase = () => submit("worker", { kind: "purchase", vendor: VENDOR, account: "5400", category: "tools", ceilings: [], experiment: null, terms: { period: "once", unit_cents: 2000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 } });
const decide = (by: Title, input: unknown) => server.call({ ...runs[by], tool: "decide", input });
const refusal = (r: { ok: boolean }) => (r.ok ? "ok" : (r as { refused?: string }).refused);
const approved = () => ({ outcome: "approved", expires_at: inDays(2) });
const stateOf = async (id: string) => (await s.admin.query("select state from action_request where id = $1", [id])).rows[0].state;

test("04: an approver passes a routed request up a level through decide, and one the request is not routed to cannot", async () => {
	const request = await purchase();
	assert.equal(refusal(await decide("ceo", { request, decision: { outcome: "escalated" } })), "not_routed");
	assert.equal(refusal(await decide("gm", { request, decision: { outcome: "escalated", reason: "too large" } })), "bad_input");
	assert.deepEqual(await decide("gm", { request, decision: { outcome: "escalated" } }), { ok: true, result: { escalated: ["director"], owner_exception: null } });
	assert.equal(refusal(await decide("gm", { request, decision: approved() })), "not_routed", "the decision is the director's now");
	assert.equal((await decide("director", { request, decision: approved() })).ok, true);
	assert.equal(await stateOf(request), "approved");
	const hops = (await s.admin.query("select approvers, reason from approval_hop where action_request = $1 order by hop", [request])).rows;
	assert.deepEqual(hops.map((h) => h.approvers), [["gm"], ["director"]]);
});

test("G-29: an approval through decide records the claims it cites, and a stale, unknown or malformed one is refused with nothing decided", async () => {
	const request = await purchase();
	for (const [citations, why] of [[[stale], "stale_citation"], [[newId("memory_claim")], "stale_citation"], [["claims/pricing.md"], "bad_input"], ["clm", "bad_input"]] as const)
		assert.equal(refusal(await decide("gm", { request, decision: approved(), citations })), why, JSON.stringify(citations));
	assert.equal(await stateOf(request), "pending_approval");
	assert.equal((await decide("gm", { request, decision: approved(), citations: [current] })).ok, true);
	const cited = (await s.admin.query("select c.claim from decision_citation c join decision d on d.id = c.decision where d.action_request = $1", [request])).rows;
	assert.deepEqual(cited, [{ claim: current }]);
});

test("04: an approval that needs an independent challenge finds the recorded one, and without one is refused", async () => {
	const request = await submit("gm", { kind: "venture.wind_down", reason: "the thesis is false" });
	assert.equal(refusal(await decide("ceo", { request, decision: approved() })), "challenge_missing");
	ok(await a.recordChallenge({ request, challenge: { challenger: role.independent_reviewer, evidence_at: inDays(-0.5), conclusion_at: now(), challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false } }));
	const r = await decide("ceo", { request, decision: approved() });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual((await s.admin.query("select challenger from decision where action_request = $1", [request])).rows, [{ challenger: role.independent_reviewer }]);
});

test("04: a role sends its returned request again once through request_action, and the second return for the field goes up a level", async () => {
	const draft = { entity, business, expires_at: inDays(5), kind: "purchase", instructions: "Buy one seat of the Starter plan.", vendor: VENDOR, account: "5400", category: "tools", ceilings: [], experiment: null, terms: { period: "once", unit_cents: 2000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 } };
	const send = (by: Title, resubmits?: unknown, d: object = draft) => server.call({ ...runs[by], tool: "request_action", input: { draft: d, ...(resubmits === undefined ? {} : { resubmits }) } }) as Promise<any>;
	const back = (request: string) => decide("gm", { request, decision: { outcome: "returned", fields: ["category"], reason: "name the tool" } });
	const first = await purchase();
	assert.equal(refusal(await send("worker", first)), "not_returned", "it still waits on its approver");
	assert.equal((await back(first)).ok, true);
	assert.equal(refusal(await send("worker", "first")), "bad_input");
	const { instructions: _, ...unsaid } = draft;
	assert.match(((await send("worker", undefined, unsaid)) as any).message, /instructions must say what the owner buys/, "L163: the owner makes it by hand");
	assert.equal(refusal(await send("gm", first)), "not_returned", "only its requester sends it again");
	assert.equal(refusal(await send("worker", first, { kind: "venture.wind_down", entity, business, expires_at: inDays(5), reason: "x" })), "not_returned", "as the same kind");
	const again = await send("worker", first);
	assert.equal(again.ok, true, again.message);
	assert.equal(refusal(await send("worker", first)), "not_returned", "once");
	const second = again.result.request as string;
	assert.equal((await s.admin.query("select resubmits from action_request where id = $1", [second])).rows[0].resubmits, first);
	const r = (await back(second)) as any;
	assert.deepEqual([r.ok, r.result?.state, r.result?.escalated], [true, "pending_approval", ["director"]], JSON.stringify(r));
});
