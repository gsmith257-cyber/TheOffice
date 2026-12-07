// Unit (build plan PR-14): each launch-gate check fails on a fixture that breaks it, under its playbook's tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECK_IDS, CHECKS } from "./checks.ts";
import { loadLibrary, placeholders, render, sha256, sourceConfirmed, TemplateError, templateConfirmed } from "./library.ts";
import { evaluate, lint, loadPlaybooks, mergePatch, runCheck } from "./playbook.ts";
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

test("Live: every source is unconfirmed by counsel until counsel's record hashes its current quote, and every template likewise", () => {
	for (const s of lib.sources.values()) assert.equal(sourceConfirmed(s), false, s.id);
	for (const t of lib.templates.values()) assert.equal(templateConfirmed(t), false, t.id);
	const s = lib.sources.get("cfr-16-316.2p")!;
	const record = { confirmed_by: "Counsel Fixture", confirmed_on: "2026-12-08", sha256: sha256(s.quote!) };
	assert.equal(sourceConfirmed({ ...s, counsel: record }), true);
	assert.equal(sourceConfirmed({ ...s, quote: `${s.quote} (amended)`, counsel: record }), false, "a changed quote is unconfirmed again");
	assert.equal(sourceConfirmed({ ...lib.sources.get("usc-15-8403")!, counsel: record }), false, "a source nobody read has nothing to confirm");
	for (const s of lib.sources.values()) assert.equal(s.quote === null, s.read_on === null, `${s.id}: a quote needs the day it was read`);
});
