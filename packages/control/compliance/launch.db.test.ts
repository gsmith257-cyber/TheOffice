// A venture's own path through the launch gate (docs/spec/11-legal-compliance.md#a-ventures-own-offer, G-49, L133), on
// Postgres: what its GM files, what control writes from it, the run Compliance asks for on the site QA passed, and whom
// each step waits on.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/compliance/launch.db.test.ts
import assert from "node:assert/strict";
import pg from "pg";
import { after, before, test } from "../../db/db-test.ts";
import { type BusinessId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { poolAs, type Scratch, scratch, type World, world } from "../treasury/fixture.ts";
import { CaseRefused, type OfferRefusal, reopenDue, tx } from "./cases.ts";
import { launchBlockers, latestOffer } from "./gate.ts";
import { checkOffer, documentsOf, fileOffer, launches, type Terms } from "./launch.ts";

let s: Scratch;
let w: World;
let free: pg.Client;
let executor: pg.Pool;
let qa: string;
let gm: RoleId;
let compliance: RoleId;
before(async () => {
	s = await scratch("launch");
	w = await world(s);
	free = new pg.Client({ connectionString: s.url });
	await free.connect();
	await free.query("set session_replication_role = replica");
	executor = poolAs(s, "office_executor", 1);
	[qa, gm, compliance] = [newId("role"), newId("role") as RoleId, newId("role") as RoleId];
	await free.query("insert into role (id, business, name) values ($1, null, 'qa'), ($2, null, 'gm'), ($3, null, 'compliance')", [qa, gm, compliance]);
	await free.query("insert into entity_postal_address (entity, postal_address, recorded_at, recorded_by) values ($1, '100 Main Street, Suite 5, Springfield, IL 62701', now(), $2)", [w.entity, qa]);
});
after(async () => {
	await executor.end();
	await free.end();
	await s.drop();
});

const now = () => new Date().toISOString() as Instant;
const says = (name: string) => `You are talking with an AI agent of ${name}, not a person.`;
const NAME = "Quiet Hours";
const terms = (patch: Partial<Terms> = {}): Terms => ({
	offer_kind: "digital",
	name: "Focus Pack",
	price_cents: 1900,
	refund_window_days: 14,
	contact: "help@quiet.example.com",
	collects: ["contact details", "payment reference", "support conversations"],
	messages: [{ channel: "email", text: `${says(NAME)}\n\nThanks for your order.` }],
	...patch,
});
async function venture(state = "incubating"): Promise<BusinessId> {
	const b = newId("business") as BusinessId;
	await free.query("insert into business (id, entity, name, state) values ($1, $2, $3, $4)", [b, w.entity, NAME, state]);
	await free.query("insert into mail_identity (business, sender_email, sender_name, disclosure, set_at, set_by) values ($1, 'hello@quiet.example.com', $2, $3, now(), $4)", [b, NAME, says(NAME), gm]);
	return b;
}
const file = (b: BusinessId, t: Terms, entity = w.entity) => tx(s.control, (c) => fileOffer(c, { entity, policyVersion: w.policyId, role: gm, tz: "UTC" }, b, t, now()));
const run = (x: { case: string; preview_check: string; differs?: string[] }, entity = w.entity) => tx(s.control, (c) => checkOffer(c, { entity, policyVersion: w.policyId, role: compliance, tz: "UTC" }, x, now()));
// QA's release check of a revision, and the release or rollback that puts one live.
let n = 0;
async function checked(b: BusinessId, passed = true): Promise<{ check: string; revision: string }> {
	const commit = (++n).toString(16).padStart(40, "0");
	const revision = `site--${commit.slice(-12)}`;
	const id = (await free.query("insert into preview_check (business, commit_sha, revision, qa_role, passed, findings, checked_at) values ($1, $2, $3, $4, $5, '[]', now()) returning id", [b, commit, revision, qa, passed])).rows[0].id;
	return { check: String(id), revision };
}
const live = (b: BusinessId, revision: string, type = "release.deployed") =>
	executor.query("select append_event($1, $2, $3, $4, $5, $6)", [newId("event"), type, w.entity, b, w.policyId, type === "release.deployed" ? { app: "site", revision, at: now() } : { app: "site", from: "site--bad", to: revision, at: now() }]);
const waits = async (b: BusinessId) => (await launches(s.control, w.entity, b)).map((l) => [l.waits_on, l.why]);
const refused = (reason: OfferRefusal | CaseRefused["reason"]) => (e: unknown) => e instanceof CaseRefused && e.reason === reason;

test("Result: a venture sells nothing until its GM files the terms, QA passes the site and Compliance runs the gate on it (G-49)", async () => {
	const b = await venture();
	assert.deepEqual(await waits(b), [[null, null]], "no launch plan yet, so nothing to sell");
	await free.query("insert into provisioning_plan (id, entity, business, label, body, accepted_at) values ($1, $2, $3, 'launch', '{}', now())", [newId("provisioning_plan"), w.entity, b]);
	assert.deepEqual(await waits(b), [["gm", "no_offer"]]);
	assert.equal(await latestOffer(s.control, b), null);

	const filed = await file(b, terms());
	assert.deepEqual(await waits(b), [[null, "no_release_check"]], "Compliance has no site to judge yet");
	assert.equal(await latestOffer(s.control, b), null, "filing sells nothing");
	const bad = await checked(b, false);
	await assert.rejects(run({ case: filed.case, preview_check: bad.check }), refused("preview_not_passed"));
	assert.deepEqual(await waits(b), [[null, "no_release_check"]]);

	const first = await checked(b);
	assert.deepEqual(await waits(b), [["compliance", "not_run"]]);
	const differs = await run({ case: filed.case, preview_check: first.check, differs: ["the site shows $29.00"] });
	assert.deepEqual([differs.passed, differs.failures.map((f) => f.reason)], [false, ["site_differs: the site shows $29.00"]]);
	assert.deepEqual(await waits(b), [["gm", "blocked"]]);
	assert.equal(await latestOffer(s.control, b), null);

	// The site is fixed, so the same terms are judged again on the revision QA passed next.
	const second = await checked(b);
	assert.deepEqual(await waits(b), [["compliance", "site_changed"]]);
	await assert.rejects(run({ case: filed.case, preview_check: first.check }), refused("preview_replaced"));
	const pass = await run({ case: filed.case, preview_check: second.check });
	assert.deepEqual([pass.passed, pass.digest], [true, filed.digest], JSON.stringify(pass.failures));
	const sells = await latestOffer(s.control, b);
	assert.deepEqual([sells?.name, sells?.price_cents, sells?.refund_window_days], ["Focus Pack", 1900, 14]);
	assert.deepEqual(await launchBlockers(s.control, sells!, "development"), []);
	assert.ok((await launchBlockers(s.control, sells!, "production")).every((x) => /^unconfirmed_(source|template):/.test(x)), "in production only counsel's confirmations are left");
	assert.deepEqual(await waits(b), [[null, null]]);
	assert.equal((await s.admin.query("select payload -> 'launch' ->> 'rehearsal' as ran from event where type = 'case.decided' and payload ->> 'case' = $1 order by seq desc limit 1", [filed.case])).rows[0].ran, second.check, "the decision names the release check");
});

test("control writes every document from counsel's templates and the filed terms, and takes the sender and address from its records", async () => {
	const b = await venture();
	const service = terms({ offer_kind: "service", service: { deliverable: "a monthly receipt report", deadline_days: 5, remedy: "a full refund" } });
	const docs = documentsOf({ id: b, name: NAME }, service);
	assert.deepEqual(Object.keys(docs).sort(), ["ai_disclosure", "privacy_notice", "refund_policy", "service_terms", "terms"]);
	assert.match(docs.refund_policy!, /14/);
	assert.match(docs.privacy_notice!, /contact details, payment reference, support conversations/);
	assert.match(docs.privacy_notice!, /30/);
	assert.match(docs.service_terms!, /a monthly receipt report[\s\S]*5[\s\S]*a full refund/);
	const { check } = await checked(b);
	assert.ok((await run({ case: (await file(b, service)).case, preview_check: check })).passed);
	await assert.rejects(file(b, terms({ offer_kind: "service" })), refused("service_terms_mismatch"));
	await assert.rejects(file(b, { ...service, offer_kind: "digital" }), refused("service_terms_mismatch"));

	// What the GM states of its own messages and reviews is judged as filed.
	const pitch = await run({ case: (await file(b, terms({ messages: [{ channel: "chat", text: "50% off today." }] }))).case, preview_check: check });
	assert.deepEqual(pitch.failures.map((f) => f.reason), ["message_without_disclosure"]);
	const reviews = await run({ case: (await file(b, terms({ reviews: { shown: [{ written_by: "agent", verified_purchase: false }], incentive: "none", suppression: "none" } }))).case, preview_check: check });
	assert.deepEqual(reviews.failures.map((f) => f.reason), ["fake_review"]);

	// No sender on file, so no message could carry the disclosure.
	const mute = await venture();
	await free.query("delete from mail_identity where business = $1", [mute]);
	const silent = await run({ case: (await file(mute, terms())).case, preview_check: (await checked(mute)).check });
	assert.deepEqual(silent.failures.map((f) => f.reason), ["email_disclosure_differs"]);
	const address = (await free.query("delete from entity_postal_address returning entity, postal_address, recorded_at, recorded_by")).rows[0];
	const homeless = await run({ case: (await file(b, terms({ price_cents: 2100 }))).case, preview_check: check });
	assert.deepEqual(homeless.failures.map((f) => f.reason), ["postal_address_missing"]);
	await free.query("insert into entity_postal_address (entity, postal_address, recorded_at, recorded_by) values ($1, $2, $3, $4)", Object.values(address));
});

test("a pass is run again on the site a later release puts live, on terms filed since, and at its review date", async () => {
	const b = await venture("operating");
	const { case: id } = await file(b, terms());
	const one = await checked(b);
	await run({ case: id, preview_check: one.check });
	await live(b, one.revision);
	assert.deepEqual(await waits(b), [[null, null]], "the judged site is the live one");
	const two = await checked(b);
	assert.deepEqual(await waits(b), [[null, null]], "a preview changes nothing a customer sees");
	await live(b, two.revision);
	assert.deepEqual(await waits(b), [["compliance", "site_changed"]]);
	assert.deepEqual(await launchBlockers(s.control, (await latestOffer(s.control, b))!, "development"), [], "and checkout stays open meanwhile");
	const failed = await checked(b, false);
	await assert.rejects(run({ case: id, preview_check: failed.check }), refused("preview_not_passed"));
	await run({ case: id, preview_check: two.check });
	assert.deepEqual(await waits(b), [[null, null]], "the live revision may be judged though a later preview failed");
	await live(b, one.revision, "release.rolled_back");
	assert.deepEqual(await waits(b), [["compliance", "site_changed"]], "a rollback changes the site too");
	await run({ case: id, preview_check: one.check });

	await file(b, terms({ messages: [{ channel: "chat", text: says(NAME) }] }));
	assert.deepEqual(await waits(b), [["compliance", "not_run"]], "the same offer with other messages");
	await run({ case: id, preview_check: one.check });
	const later = new Date(Date.now() + 31 * 86_400_000).toISOString();
	assert.ok((await reopenDue(s.control, { entity: w.entity, policyVersion: w.policyId, role: compliance, tz: "UTC" }, now(), later.slice(0, 10), [])).includes(id));
	assert.deepEqual(await waits(b), [["compliance", "not_run"]]);
	await run({ case: id, preview_check: one.check });

	// A new price is another offer. The old one sells until the new one passes, and is still watched.
	const dearer = await file(b, terms({ price_cents: 2900 }));
	assert.deepEqual(await waits(b), [["compliance", "not_run"], [null, null]]);
	assert.equal((await latestOffer(s.control, b))?.price_cents, 1900);
	assert.equal((await run({ case: dearer.case, preview_check: one.check, differs: ["the site shows $19.00"] })).passed, false);
	assert.deepEqual(await waits(b), [["gm", "blocked"], [null, null]]);
	await live(b, two.revision);
	assert.deepEqual(await waits(b), [["compliance", "site_changed"], ["compliance", "site_changed"]]);
	assert.ok((await run({ case: dearer.case, preview_check: two.check })).passed);
	assert.equal((await latestOffer(s.control, b))?.price_cents, 2900);
	assert.deepEqual(await waits(b), [[null, null]], "the replaced offer waits on nobody");
	await assert.rejects(file(b, terms()), refused("offer_replaced"), "checkout would never sell it again");
});

test("a filing is refused for a venture that closes, another company's, and a case nobody filed terms for", async () => {
	const closing = await venture("winding_down");
	await assert.rejects(file(closing, terms()), refused("venture_closing"));
	assert.deepEqual(await waits(closing), []);
	const b = await venture();
	const elsewhere = newId("legal_entity") as typeof w.entity;
	await free.query("insert into entity values ($1, 'Other LLC')", [elsewhere]);
	await assert.rejects(file(b, terms(), elsewhere), refused("unknown_business"));
	const { case: id } = await file(b, terms());
	const { check } = await checked(b);
	await assert.rejects(run({ case: id, preview_check: check }, elsewhere), refused("no_offer_filed"));
	await assert.rejects(run({ case: newId("compliance_case"), preview_check: check }), refused("no_offer_filed"));
	await assert.rejects(run({ case: id, preview_check: (await checked(await venture())).check }), refused("unknown_preview_check"), "another venture's site");
	// The venture's name is in every document, so a new name is other terms.
	await free.query("update business set name = 'Quiet Hours Co' where id = $1", [b]);
	assert.deepEqual(await waits(b), [["gm", "terms_outdated"]]);
	await assert.rejects(run({ case: id, preview_check: check }), refused("terms_outdated"));
});
