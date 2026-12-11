// The adhoc rules: what counts as the same work, and when its repeats file an improvement item.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ADHOC_REPEATS, adhocKey, borrowable, filesImprovement } from "./adhoc.ts";
import type { TaskType } from "./registry.ts";

test("the same adhoc work is the same role, skill and description, apart from ids, numbers, dates and case", () => {
	const a = adhocKey("worker", "support", "Reconcile Stripe payout po_1Q2w3E for 2026-12-01");
	assert.equal(adhocKey("worker", "support", "reconcile  stripe payout po_9Z8y7X for 2026-12-02."), a);
	assert.notEqual(adhocKey("worker", "support", "Reconcile PayPal payout po_1Q2w3E for 2026-12-01"), a);
	assert.notEqual(adhocKey("worker", "accounting-clerk", "Reconcile Stripe payout po_1Q2w3E for 2026-12-01"), a);
	assert.notEqual(adhocKey("gm", "support", "Reconcile Stripe payout po_1Q2w3E for 2026-12-01"), a);
	assert.match(a ?? "", /^[0-9a-f]{64}$/);
});

test("a hyphen joins a word, and a description of punctuation alone has no key (punctuation is set aside)", () => {
	assert.equal(adhocKey("worker", "support", "Answer the customer's e-mail"), adhocKey("worker", "support", "answer the customer's email"));
	assert.equal(adhocKey("worker", "support", "!!!"), null);
	assert.equal(adhocKey("worker", "support", "??? --"), null);
});

test("Unit: the third repeat of the same adhoc work files an improvement item, and each later repeat files again", () => {
	assert.equal(ADHOC_REPEATS, 3);
	assert.deepEqual([1, 2, 3, 4, 5].map(filesImprovement), [false, false, true, true, true]);
});

test("adhoc borrows the evaluation of a registered task type of its skill only when that type covers what the run loads (G-36, option B)", () => {
	const base = { skill: "gm", tier: "strong", sandbox: false, opens_with: null, tools: ["query", "report", "propose_improvement"], touches: { money: false, customer_data: false, data_classes: ["business_internal"] } };
	const adhoc = { ...base, name: "adhoc", adhoc: true } as unknown as TaskType;
	const type = (name: string, o: Record<string, unknown> = {}) => ({ ...base, name, adhoc: false, ...o }) as unknown as TaskType;
	const types = [
		type("gm.same"),
		type("gm.more_tools", { tools: ["query", "report", "propose_improvement", "consult"] }),
		type("gm.fewer_tools", { tools: ["query", "report"] }),
		type("gm.other_tier", { tier: "frontier" }),
		type("gm.sandboxed", { sandbox: true }),
		type("gm.opens", { opens_with: "/pstack:poteto-mode" }),
		type("gm.public_only", { touches: { money: false, customer_data: false, data_classes: ["public"] } }),
		type("ceo.same", { skill: "ceo" }),
	];
	assert.deepEqual(borrowable(adhoc, types).map((t) => t.name), ["gm.same", "gm.more_tools"]);
});
