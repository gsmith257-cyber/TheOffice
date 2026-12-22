// The account directory on Postgres (docs/spec/07-security.md#provider-accounts-belong-to-the-owner). Each run creates
// its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/authority/accounts.db.test.ts
import assert from "node:assert/strict";
import { after, before, test } from "../../db/db-test.ts";
import { type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { accountDirectory, type Confirmation } from "./accounts.ts";

let s: Scratch;
before(async () => {
	s = await scratch("accounts");
});
after(async () => {
	await s.drop();
});

const T0 = "2026-12-20T10:00:00.000Z" as Instant;
const T1 = "2026-12-21T10:00:00.000Z" as Instant;
const SESSION = { id: "s1", oid: "owner-oid", signed_in_at: T0 };

async function world() {
	const entity = newId("legal_entity") as LegalEntityId;
	const [business, other] = [newId("business"), newId("business")];
	const [owner, ceo] = [newId("role") as RoleId, newId("role") as RoleId];
	await s.admin.query("insert into entity (id, name) values ($1, 'Example Co')", [entity]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Alpha', 'operating'), ($2, $3, 'Beta', 'operating')", [business, other, entity]);
	await s.admin.query("insert into role values ($1, null, 'owner'), ($2, null, 'ceo')", [owner, ceo]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, '{}', 'fixture')", [newId("policy_version"), entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $3, 'stripe', 'live'), ($2, $4, 'stripe', 'approved')", [newId("connector"), newId("connector"), business, other]);
	const d = accountDirectory({ pool: s.control, entity });
	const confirm = (x: Partial<Confirmation>) => d.confirm({ provider: "stripe", business: null, recoverable: true, renews_on: null, owner, at: T0, session: SESSION, ...x });
	const stripe = async () => (await d.list()).find((a) => a.provider === "stripe");
	const date = async () => ((await d.manifests())("stripe") as { account: { owner_recoverable_verified_at: string | null } }).account.owner_recoverable_verified_at;
	return { entity, business, other, owner, ceo, d, confirm, stripe, date };
}

test("G-24: the owner confirms a provider login once, which dates its manifest for incubation and every business's account under it, and their later word replaces it", async () => {
	const w = await world();
	assert.deepEqual((await w.d.list()).map((a) => [a.provider, a.state, a.businesses.length]).filter(([, , n]) => n), [["stripe", "waiting", 2]]);
	assert.equal(await w.date(), null, "no venture that needs Stripe can start");
	assert.deepEqual(await w.confirm({ renews_on: "2027-01-31" }), { ok: true, value: null });
	assert.equal(await w.date(), T0);
	const said = await w.stripe();
	assert.deepEqual([said?.state, said?.said_at, said?.renews_on, said?.businesses.map((b) => [b.name, b.state])], ["recoverable", T0, "2027-01-31", [["Alpha", "recoverable"], ["Beta", "recoverable"]]]);

	assert.equal((await w.confirm({ business: w.other, recoverable: false, at: T1 })).ok, true);
	assert.deepEqual((await w.stripe())?.businesses.map((b) => b.state), ["recoverable", "lost"], "one business's account");
	assert.equal(await w.date(), T0, "the login stands");
	assert.equal((await w.confirm({ recoverable: false, at: T1 })).ok, true);
	assert.deepEqual((await w.stripe())?.businesses.map((b) => b.state), ["lost", "lost"]);
	assert.equal(await w.date(), null);

	const events = (await s.admin.query("select business, split_part(actor, '@', 1) as role, payload from event where entity = $1 and type = 'account.confirmed' order by seq", [w.entity])).rows;
	assert.deepEqual(events[0], { business: null, role: w.owner, payload: { provider: "stripe", business: null, recoverable: true, renews_on: "2027-01-31", session: SESSION } });
	assert.deepEqual(events.map((e) => [e.payload.business, e.payload.recoverable]), [[null, true], [w.other, false], [null, false]]);
	const kept = (await s.admin.query("select owner_login, machine_identity, vault_refs from account_directory where entity = $1 order by seq limit 1", [w.entity])).rows[0];
	assert.match(kept.owner_login, /Stripe login/);
	assert.ok(kept.machine_identity && kept.vault_refs.length > 0, "how the machines sign in, and where the vault keeps it");
});

test("G-24: only the owner confirms, only an account the company can have, and a refusal records nothing", async () => {
	const w = await world();
	const no = async (x: Partial<Confirmation>) => ((r) => (r.ok ? "ok" : r.reason))(await w.confirm(x));
	assert.equal(await no({ owner: w.ceo }), "not_owner");
	assert.equal(await no({ provider: "acme" }), "unknown_provider");
	assert.equal(await no({ provider: "azure-compute" }), "unknown_provider", "the subscription is confirmed as azure");
	assert.equal(await no({ provider: "gitlab-releases" }), "unknown_provider", "public pages, no account");
	assert.equal(await no({ provider: "sendgrid", business: w.business }), "no_connector");
	for (const renews_on of ["soon", "2027-02-31", "2027-13-01"]) assert.equal(await no({ renews_on }), "bad_date", renews_on);
	assert.equal((await s.admin.query("select from account_directory where entity = $1", [w.entity])).rowCount, 0);
	assert.equal((await s.admin.query("select from event where entity = $1 and type = 'account.confirmed'", [w.entity])).rowCount, 0);
	assert.ok((await w.d.list()).some((a) => a.provider === "azure"));

	const insert = (by: string, business: string | null) =>
		s.control.query("insert into account_directory (entity, provider, business, recoverable, owner_login, recovery_email, machine_identity, vault_refs, confirmed_by, confirmed_at) values ($1, 'stripe', $2, true, 'x', 'x', 'x', '{}', $3, now())", [w.entity, business, by]);
	await assert.rejects(insert(w.ceo, null), { code: "23514" }, "the table refuses a row no owner confirmed");
	await assert.rejects(insert(w.owner, (await world()).business), { code: "23514" }, "and another company's business");
	await insert(w.owner, null);
	await assert.rejects(s.admin.query("update account_directory set recoverable = false where entity = $1", [w.entity]), { code: "55000" });
	await assert.rejects(s.admin.query("delete from account_directory where entity = $1", [w.entity]), { code: "55000" });
});
