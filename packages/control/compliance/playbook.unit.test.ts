// Unit (build plan PR-14): each launch-gate check fails on a fixture that breaks it, under its playbook's tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Instant } from "../../core/treasury/keys.ts";
import { dayAfter } from "./cases.ts";
import { CHECK_IDS, CHECKS } from "./checks.ts";
import { COUNSEL_PATH, loadLibrary, placeholders, render, sha256, sourceConfirmed, TemplateError, templateConfirmed } from "./library.ts";
import { decides, evaluate, LAUNCH, lint, loadPlaybooks, mergePatch, passedUnder, ref, runCheck } from "./playbook.ts";
import { offerDigest, type Venture } from "./venture.ts";

const lib = loadLibrary();
const pbs = loadPlaybooks();
const base = (name: string) => pbs.bases[name] as Venture;

test("every playbook test holds, every reason of every check has a failing fixture, and every base venture passes", () => {
	assert.deepEqual(lint(pbs, lib), []);
});

test("each check fails on the fixtures named in the build plan", () => {
	const noConsent = mergePatch(base("digital"), { checkout: { consent: "terms_link_only" } }) as Venture;
	assert.deepEqual(runCheck("automatic_renewal", noConsent, lib, { required_notices: ["acknowledgment"] }), ["no_express_consent"]);
	const noAddress = mergePatch(base("digital"), { email: { footer: { postal_address: "" } } }) as Venture;
	assert.deepEqual(runCheck("commercial_email", noAddress, lib, {}), ["postal_address_missing"]);
});

test("a check that does not apply to the offer's kind is not run", () => {
	assert.deepEqual(
		evaluate(base("digital"), lib, pbs).applied.map((a) => a.check),
		CHECK_IDS.filter((c) => !["shipping", "product_safety", "sales_tax", "service_terms"].includes(c)),
	);
	assert.ok(evaluate(base("physical"), lib, pbs).applied.some((a) => a.check === "sales_tax"));
	assert.ok(!CHECKS.automatic_renewal.applies(base("physical").offer));
});

test("lint catches a playbook whose test no longer fails, a reason no test covers, and an unknown source", () => {
	const launch = pbs.launch.map((p) => (p.check === "reviews" ? { ...p, cites: [...p.cites, "nowhere"], tests: p.tests.filter((t) => !t.fails.includes("review_suppression")) } : p));
	const broken = { ...pbs, launch: [...launch.filter((p) => p.check !== "privacy"), { ...pbs.launch.find((p) => p.check === "privacy")!, tests: [{ name: "wrong", base: "digital", patch: {}, fails: ["undeclared_data"] }] }] };
	const problems = lint(broken, lib);
	assert.ok(problems.includes("launch.reviews cites unknown source nowhere"), problems.join("\n"));
	assert.ok(problems.includes("launch.reviews: no test fails with review_suppression"), problems.join("\n"));
	assert.ok(problems.includes('launch.privacy "wrong": expected [undeclared_data], got []'), problems.join("\n"));
});

test("a template renders only with exactly its named variables, and each template file uses exactly the variables it declares", () => {
	for (const t of lib.templates.values()) assert.deepEqual(placeholders(t.text), [...t.variables].sort(), t.id);
	assert.equal(render(lib, { template: "ai-disclosure", vars: { business_name: "Example Co" } }).trim(), "You are talking with an AI agent of Example Co, not a person.");
	assert.throws(() => render(lib, { template: "ai-disclosure", vars: {} }), TemplateError);
	assert.throws(() => render(lib, { template: "ai-disclosure", vars: { business_name: "x", extra: "y" } }), TemplateError);
	assert.throws(() => render(lib, { template: "ai-disclosure", vars: { business_name: "{{contact}}" } }), TemplateError);
	assert.throws(() => render(lib, { template: "nope", vars: {} }), TemplateError);
});

test("G-49: the offer digest changes with the refund window, the price, the renewal and the published text, and not with the business", () => {
	const o = base("digital").offer;
	const d = offerDigest(lib, o);
	assert.equal(offerDigest(lib, { ...o, business: "biz_other" as never }), d);
	for (const changed of [{ refund_window_days: 14 }, { price_cents: 2900 }, { renewal: null }, { documents: { ...o.documents, privacy_notice: { template: "privacy-notice", vars: { ...o.documents.privacy_notice.vars, contact: "privacy@example.com" } } } }])
		assert.notEqual(offerDigest(lib, { ...o, ...changed }), d, JSON.stringify(changed));
});

// Counsel's records land one by one through reviewed pull requests, so this tests the rule, not which are confirmed today.
test("Live: a source or template is confirmed exactly while counsel's record hashes its current text", () => {
	const unconfirmed = { counsel: null };
	for (const s of lib.sources.values()) {
		assert.equal(sourceConfirmed({ ...s, ...unconfirmed }), false, `${s.id}: no record, no confirmation`);
		assert.equal(s.quote === null, s.read_on === null, `${s.id}: a quote needs the day it was read`);
		if (s.quote === null) {
			assert.equal(sourceConfirmed({ ...s, counsel: { confirmed_by: "Counsel Fixture", confirmed_on: "2026-12-08", sha256: sha256("") } }), false, `${s.id}: a source nobody read has nothing to confirm`);
			continue;
		}
		const record = { confirmed_by: "Counsel Fixture", confirmed_on: "2026-12-08", sha256: sha256(s.quote) };
		assert.equal(sourceConfirmed({ ...s, counsel: record }), true, s.id);
		assert.equal(sourceConfirmed({ ...s, quote: `${s.quote} (amended)`, counsel: record }), false, `${s.id}: a changed quote is unconfirmed again`);
		if (s.counsel) assert.equal(sourceConfirmed(s), s.counsel.sha256 === sha256(s.quote), s.id);
	}
	for (const t of lib.templates.values()) {
		const record = { confirmed_by: "Counsel Fixture", confirmed_on: "2026-12-08", sha256: sha256(t.text) };
		assert.equal(templateConfirmed({ ...t, ...unconfirmed }), false, t.id);
		assert.equal(templateConfirmed({ ...t, counsel: record }), true, t.id);
		assert.equal(templateConfirmed({ ...t, text: `${t.text}\nAmended.`, counsel: record }), false, `${t.id}: a changed template is unconfirmed again`);
	}
});

test("A case decision names reviewed case playbooks at their versions in force, with the outcome the playbook states, and no case playbook decides a launch case", () => {
	const billing = { reason: "billing_country_outside_checkout_countries" };
	assert.equal(decides(pbs, billing, { outcome: "block", playbooks: ["case.billing_country@1"] }), true);
	assert.equal(decides(pbs, billing, { outcome: "allow", playbooks: ["case.billing_country@1"] }), false, "its playbook states block");
	assert.equal(decides(pbs, billing, { outcome: "allow_with_conditions", playbooks: ["case.billing_country@1"] }), false, "nor allow with conditions");
	assert.equal(decides(pbs, billing, { outcome: "block", playbooks: ["case.billing_country@2"] }), false, "a version not in force");
	assert.equal(decides(pbs, billing, { outcome: "block", playbooks: [] }), false, "no playbook named");
	assert.equal(decides(pbs, { reason: "refund_policy_question" }, { outcome: "block", playbooks: ["case.billing_country@1"] }), false, "another trigger");

	assert.equal(decides(pbs, billing, { outcome: "block", playbooks: pbs.launch.map(ref) }), false, "launch playbooks decide no case");
	for (const outcome of ["allow", "block"]) assert.equal(decides(pbs, { reason: LAUNCH }, { outcome, playbooks: pbs.launch.map(ref) }), false, "a launch case");
});

test("G-49: a gate run's record of the digest passes every playbook its checks ran under, at the version they name, and nothing when a check failed or the record is of another digest", () => {
	const { applied } = evaluate(base("digital"), lib, pbs);
	const record = { offer_digest: "d1", rehearsal: "rehearsal_1", checks: applied, failures: [] };
	assert.deepEqual(passedUnder(record, "d1"), applied.map((a) => ref({ id: a.playbook, version: a.version })));
	assert.deepEqual(passedUnder({ ...record, checks: applied.map((a) => ({ ...a, version: a.version + 1 })) }, "d1"), applied.map((a) => ref({ id: a.playbook, version: a.version + 1 })), "the versions it ran under, not today's");
	assert.deepEqual(passedUnder(record, "d2"), [], "a record of another digest");
	assert.deepEqual(passedUnder({ ...record, failures: [{ check: "refund_policy", reason: "processor_differs" }] }, "d1"), [], "a check failed");
	for (const failures of [null, "", "[]", { length: 0 }, undefined]) assert.deepEqual(passedUnder({ ...record, failures }, "d1"), [], `failures ${JSON.stringify(failures)} is no list`);
	for (const checks of [null, "all", undefined, [null, 1]]) assert.deepEqual(passedUnder({ ...record, checks }, "d1").filter((r) => pbs.launch.some((p) => ref(p) === r)), [], `checks ${JSON.stringify(checks)}`);
	assert.deepEqual(passedUnder(null, "d1"), []);
});

test("A review date is the local day the given number of days after the instant's day in the loop's time zone", () => {
	assert.equal(dayAfter("2026-12-07T23:30:00.000Z" as Instant, 7, "UTC"), "2026-12-14");
	assert.equal(dayAfter("2026-12-07T00:00:00.000Z" as Instant, 30, "UTC"), "2027-01-06");
	// 1 January local in each zone: 22:30 in New York, 20:00 in Los Angeles, 08:00 in Tokyo.
	assert.equal(dayAfter("2027-01-02T03:30:00.000Z" as Instant, 30, "America/New_York"), "2027-01-31");
	assert.equal(dayAfter("2027-01-02T04:00:00.000Z" as Instant, 30, "America/Los_Angeles"), "2027-01-31");
	assert.equal(dayAfter("2026-12-31T23:00:00.000Z" as Instant, 30, "Asia/Tokyo"), "2027-01-31");
});

test("the registry refuses a template file that migration 0039 would never take for counsel's confirmation, by 0039's own path rule (TEMPLATE-NAME-DRIFT)", () => {
	const registry = (file: string) => (path: string) =>
		({ "sources.json": JSON.stringify({ sources: [] }), "templates.json": JSON.stringify({ templates: [{ id: "terms", version: 2, file, variables: [], check: "service_terms", counsel: null }] }) })[path] ?? "The terms.";
	assert.throws(() => loadLibrary(registry("templates/Terms_v2.md")), (e) => e instanceof TemplateError && e.message.includes("templates/Terms_v2.md"));
	assert.throws(() => loadLibrary(registry("templates/Terms.md")), (e) => e instanceof TemplateError && e.message.includes("templates/Terms.md"));
	assert.equal(loadLibrary(registry("templates/terms-v2.md")).templates.get("terms")?.file, "templates/terms-v2.md");
	// playbooks/ itself loads at the top of this file; the rule's text is 0039's, character for character.
	const sql = readFileSync(new URL("../../db/migrations/0039_library.sql", import.meta.url), "utf8");
	assert.deepEqual([...sql.matchAll(/f ->> 'path' ~ '([^']*)'/g)].map((m) => m[1]), [COUNSEL_PATH]);
});
