import assert from "node:assert/strict";
import { test } from "node:test";
import * as port from "./library.ts";

// The model and its cases stay outside this package's type check: they are loaded by path, as the spec ships them.
const spec = (path: string) => import(new URL(`../../../spec/library/${path}`, import.meta.url).href);

test("every case in spec/library/check.ts passes against the port, the same cases the model passes", async () => {
	const { failures } = await spec("check.ts");
	const model = await failures(await spec("library.ts"));
	const ported = await failures(port);
	assert.deepEqual(model.failures, []);
	assert.deepEqual(ported.failures, []);
	assert.equal(ported.cases, model.cases);
	assert.equal(ported.cases, 41);
});

test("PR-13a: an infra template's Container Apps app carries the office-business tag set to the template's business parameter, or the item check refuses it app_untagged", () => {
	const app = (tags?: Record<string, string>) => ({ type: "Microsoft.App/containerApps", apiVersion: "2024-03-01", name: "[parameters('appName')]", ...(tags ? { tags } : {}), properties: {} });
	const both = { appName: { type: "string" }, business: { type: "string" } };
	const item = (resources: object[], parameters: object = both): port.Item => ({
		id: "lib_app",
		version: "1.0.0",
		kind: "infra",
		status: "draft",
		owner_role: "rol_platform",
		author: "rol_platform",
		license: "company-owned",
		files: [{ path: "template.json", sha256: "a".repeat(64) }],
		template: { parameters, resources },
	});
	const codes = (i: port.Item) => port.checkItem(i, []).map((p) => `${p.code} ${p.detail ?? ""}`);
	const tagged = { [port.VENTURE_TAG]: "[parameters('business')]" };
	assert.equal(port.VENTURE_TAG, "office-business");
	assert.deepEqual(codes(item([app(tagged)])), []);
	const untagged = ["app_untagged [parameters('appName')]"];
	assert.deepEqual(codes(item([app()])), untagged, "no tag");
	assert.deepEqual(codes(item([app({ [port.VENTURE_TAG]: "biz_01jbbbbbbbbbbbbbbbbbbbbbbb" })])), untagged, "a fixed business, which another venture's app would carry too");
	assert.deepEqual(codes(item([app({ "office-venture": "[parameters('business')]" })])), untagged, "another tag");
	assert.deepEqual(codes(item([app(tagged)], { appName: { type: "string" } })), untagged, "a template with no business parameter");
	assert.deepEqual(codes(item([{ ...app(), type: "microsoft.app/CONTAINERAPPS" }])), untagged, "Azure's resource types are case-insensitive");
	// Every other resource needs no tag, and only an infra item's template is read.
	assert.deepEqual(codes(item([{ type: "Microsoft.App/jobs", name: "job-a" }])), []);
	assert.deepEqual(codes({ ...item([app()]), kind: "code" }), []);
});

test("L156: an infra template that makes a CI runner job keeps every rule of G-77, or the item check refuses it runner_job_unsafe", () => {
	const job = (more: object = {}) => ({
		type: "Microsoft.App/jobs",
		apiVersion: "2025-01-01",
		name: "job-a",
		properties: { configuration: { triggerType: "Manual", secrets: [{ name: "runner-token" }], ...more }, template: { containers: [{ name: "runner", image: "acr/ci", args: ["run-single", "--max-builds", "1"] }] } },
	});
	const codes = (kind: port.Item["kind"], resource: object) =>
		port.checkItem({ id: "lib_job", version: "1.0.0", kind, status: "draft", owner_role: "rol_platform", author: "rol_platform", license: "company-owned", files: [{ path: "template.json", sha256: "a".repeat(64) }], template: { parameters: {}, resources: [resource] } }, []).map((p) => p.code);
	assert.ok(codes("infra", job()).length > 0 && codes("infra", job()).every((c) => c === "runner_job_unsafe"), "a runner job with no identity to pull its image");
	assert.deepEqual(codes("code", job()), []);
	// A job that takes no CI job is no runner.
	assert.deepEqual(codes("infra", { ...job(), properties: { configuration: { triggerType: "Schedule" }, template: { containers: [{ name: "audit", image: "acr/audit" }] } } }), []);
});

test("a search record is parsed at the boundary, and anything else is no record", () => {
	const decision = { kind: "reuse", item: "lib_x", version: "1.0.0" };
	assert.deepEqual(port.parseRecord({ query: "q", considered: ["lib_x"], decision }), { query: "q", considered: ["lib_x"], decision });
	for (const bad of [null, "x", { query: 1, considered: [], decision }, { query: "q", considered: [1], decision }, { query: "q", considered: [], decision: { kind: "copy", item: "lib_x", version: "1.0.0" } }, { query: "q", considered: [], decision: { kind: "new" } }])
		assert.equal(port.parseRecord(bad), undefined, JSON.stringify(bad));
});

test("each kind names who reviews it, and versions compare numerically", () => {
	const r = (title: port.Who["title"], business: string | null = null, skill: string | null = null): port.Who => ({ title, business, skill });
	assert.ok(port.REVIEWERS.design(r("worker", "biz_a", "designer"), r("worker"), null));
	assert.ok(!port.REVIEWERS.design(r("worker", "biz_a", "developer"), r("worker"), null));
	assert.ok(port.REVIEWERS.support(r("gm", "biz_a"), r("worker", "biz_a"), "biz_a"));
	assert.ok(!port.REVIEWERS.support(r("compliance"), r("worker", "biz_a"), "biz_a"));
	assert.ok(port.REVIEWERS.legal(r("independent_reviewer"), r("compliance"), null));
	assert.ok(!port.REVIEWERS.legal(r("compliance"), r("compliance"), null));
	assert.ok(port.REVIEWERS.brand(r("ceo"), r("worker"), null));
	assert.ok(!port.REVIEWERS.brand(r("gm", "biz_a"), r("worker"), null));
	assert.ok(port.REVIEWERS.brand(r("gm", "biz_a"), r("worker", "biz_a"), "biz_a"));
	assert.ok(!port.REVIEWERS.brand(r("gm", "biz_b"), r("worker", "biz_a"), "biz_a"));
	assert.ok(port.REVIEWERS.code(r("platform_lead"), r("worker", "biz_a"), null));
	assert.ok(!port.REVIEWERS.code(r("platform_lead"), r("platform_lead"), null));
	assert.ok(port.REVIEWERS.code(r("independent_reviewer"), r("platform_lead"), null));
	assert.ok(port.REVIEWERS.infra(r("controller"), r("platform_lead"), null));
	assert.ok(!port.REVIEWERS.vendor(r("independent_reviewer"), r("worker"), null));
	assert.ok(port.compareVersions("1.10.0", "1.9.0") > 0);
	assert.equal(port.SEMVER.test("01.0.0"), false);
	assert.equal(port.cardPath("brand", "kit", "biz_a"), "ventures/biz_a/library/brand/kit/ITEM.md");
});

test("a search record whose query holds no letter or decimal digit is no search, and a query in any script is one (N3)", () => {
	const record = (query: string) => ({ query, considered: [], decision: { kind: "new" as const, reason: "nothing fits" } });
	for (const query of [" ", " ", " - ", "²"]) assert.deepEqual(port.acceptResult(true, record(query), []), [{ code: "missing_search" }], JSON.stringify(query));
	for (const query of ["política", "7"]) assert.deepEqual(port.acceptResult(true, record(query), []), [], query);
});
