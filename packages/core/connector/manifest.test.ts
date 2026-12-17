// The manifest parser's query keys (docs/spec/08-connectors.md#manifest): a plain key, or one of Stripe's bracketed
// keys the parser names, `created[gte]` and `expand[]`. Any other bracketed key is refused, so one parameter has one
// spelling.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseManifest } from "./manifest.ts";

const stripe = JSON.parse(readFileSync(new URL("../../connectors/processor/manifest.json", import.meta.url), "utf8"));
const withQuery = (query: Record<string, string | null>) => ({
	...stripe,
	operations: { ...stripe.operations, balance_transactions: { ...stripe.operations.balance_transactions, query } },
});

test("a query takes Stripe's created[gte] and expand[], settable or fixed, and refuses every other bracketed key", () => {
	for (const query of [{ "created[gte]": null, "expand[]": null }, { limit: "100", "expand[]": "data.source" }]) {
		const r = parseManifest(withQuery(query));
		assert.ok(r.ok, `${JSON.stringify(query)}: ${r.ok ? "" : r.errors.join("; ")}`);
	}
	for (const key of ["expand[0]", "expand", "created[lt]", "metadata[order]", "expand[][]"]) {
		const r = parseManifest(withQuery({ [key]: null }));
		if (key === "expand") assert.ok(r.ok, "a plain key passes");
		else assert.ok(!r.ok && r.errors.some((e) => e.includes(JSON.stringify(key))), `${key} is refused`);
	}
});
