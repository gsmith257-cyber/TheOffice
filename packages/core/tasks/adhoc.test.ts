// The adhoc rules: what counts as the same work, and when its repeats file an improvement item.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ADHOC_REPEATS, adhocKey, filesImprovement } from "./adhoc.ts";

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

test("Unit: the third repeat of the same adhoc work files an improvement item, once", () => {
	assert.equal(ADHOC_REPEATS, 3);
	assert.deepEqual([1, 2, 3, 4, 5].map(filesImprovement), [false, false, true, false, false]);
});
