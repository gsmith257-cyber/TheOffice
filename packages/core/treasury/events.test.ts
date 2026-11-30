import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parsePolicy } from "./policy.ts";
import { apply, emptyState, parseEvent } from "./treasury.ts";

const vectors = JSON.parse(readFileSync(new URL("../../../spec/treasury/vectors.json", import.meta.url), "utf8")) as { policy: unknown };
const parsed = parsePolicy(vectors.policy);
const policy = parsed.ok ? parsed.value : assert.fail(parsed.errors.join("; "));
const at = "2026-12-01T00:00:00.000Z";
const request = (ceilings: string[]) => ({
	type: "reservation.requested",
	id: "e1",
	reservation: "r1",
	category: "research",
	ceilings,
	amount: 600,
	approver: "director",
	business: "b1",
	vendor: "v1",
	at,
});

test("a request that lists a ceiling twice is refused when parsed", () => {
	assert.deepEqual(parseEvent(request(["c1", "c1"])), { ok: false, errors: ["ceilings must not list a ceiling twice"] });
	assert.ok(parseEvent(request(["c1", "c2"])).ok);
});

test("an amount of 2^53 cents or more is rejected as invalid_amount", () => {
	const e = parseEvent({ type: "deposit.cleared", id: "e1", amount: 2 ** 53, at });
	assert.ok(e.ok);
	assert.deepEqual(apply(emptyState(), policy, e.value).outcome, { kind: "rejected", reason: "invalid_amount" });
});
