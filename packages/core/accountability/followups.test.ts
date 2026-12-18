import assert from "node:assert/strict";
import { test } from "node:test";
import * as port from "./followups.ts";

// The model and its cases stay outside this package's type check: they are loaded by path, as the spec ships them.
const spec = (path: string) => import(new URL(`../../../spec/loop/${path}`, import.meta.url).href);

test("every case in spec/loop/check.ts passes against the port, the same cases the model passes", async () => {
	const { failures } = await spec("check.ts");
	const model = failures(await spec("followups.ts"));
	const ported = failures(port);
	assert.deepEqual(model.failures, []);
	assert.deepEqual(ported.failures, []);
	assert.equal(ported.cases, model.cases);
	assert.equal(ported.cases, 30);
});

test("each kind names the record its item is, which a follow-up stores as its source", () => {
	assert.deepEqual(port.SOURCES, {
		unassigned: "task",
		stalled: "task",
		capacity: "business",
		overdue_ticket: "ticket",
		objective_at_risk: "key_result",
		objective_no_data: "key_result",
		undecided_renewal: "subscription",
	});
});
