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
	assert.equal(ported.cases, 38);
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
