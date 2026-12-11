import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { consoleFiles, lintMetricReads } from "./lint.ts";
import { checkRegistry, METRICS } from "./registry.ts";

test("G-44: every registered metric has one complete definition, and the data dictionary's fields", () => {
	assert.deepEqual(checkRegistry(METRICS), []);
	const doc = readFileSync(new URL("../../../docs/spec/12-metrics-and-office.md", import.meta.url), "utf8");
	const fields = [...doc.slice(doc.indexOf("## Data dictionary entry"), doc.indexOf("## Views")).matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
	for (const m of METRICS) for (const f of fields) assert.ok(f! in m, `${m.name} declares ${f}`);
});

test("G-44: a metric sourced from the brain, an unknown source or a second definition is refused", () => {
	const good = METRICS[0]!;
	assert.deepEqual(checkRegistry([{ ...good, source: "brain" }]), [`${good.name}: brain_source`]);
	assert.deepEqual(checkRegistry([{ ...good, source: "memory" }]), [`${good.name}: unknown_source memory`]);
	assert.deepEqual(checkRegistry([good, good]), [`${good.name}: duplicate_name`]);
	assert.deepEqual(checkRegistry([{ ...good, sql: " " }]), [`${good.name}: missing sql`]);
	assert.deepEqual(checkRegistry([{ ...good, view: "board" }]), [`${good.name}: unknown_view board`]);
});

test("G-44: console code reads metrics only through the registry", () => {
	assert.deepEqual(lintMetricReads(consoleFiles()), []);
	assert.deepEqual(lintMetricReads([{ path: "packages/console/read.ts", text: "const x = 1;\nselect value from metric_reading where metric = $1" }]), [
		"packages/console/read.ts:2: names metric_reading; read metrics through packages/core/metrics (G-44)",
	]);
	assert.deepEqual(lintMetricReads([{ path: "packages/console/board/board.db.test.ts", text: "select value from metric_reading" }]), []);
});
