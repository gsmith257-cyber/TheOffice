import assert from "node:assert/strict";
import { test } from "node:test";
import { commitmentCents, type Terms } from "./treasury.ts";

const terms = (t: Partial<Terms>): Terms => ({ period: "month", unit_cents: 0, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0, ...t });

test("G-13: the commitment counts fees, tax, the usage cap and the longer of the horizon and the minimum term", () => {
	assert.equal(commitmentCents(terms({ unit_cents: 2_800, min_term_months: 12 }), 3), 33_600);
	assert.equal(commitmentCents(terms({ unit_cents: 2_500 }), 3), 7_500);
	assert.equal(commitmentCents(terms({ unit_cents: 1_000, tax_cents: 80, usage_cap_cents: 500, fees_cents: 2_000 }), 3), 2_000 + 3 * 1_580);
	assert.equal(commitmentCents(terms({ period: "once", unit_cents: 1_000, tax_cents: 80, fees_cents: 300, min_term_months: 12 }), 3), 1_380);
});
