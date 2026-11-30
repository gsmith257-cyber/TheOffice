import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCents } from "./cents.ts";

test("parseCents accepts signed safe integers", () => {
	for (const n of [0, 1, -500, 30_000, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) assert.deepEqual(parseCents(n), { ok: true, value: n });
});

test("parseCents refuses fractions, NaN, unsafe values and non-numbers", () => {
	for (const n of [1.5, 0.1, NaN, Infinity, -Infinity, 2 ** 53, -(2 ** 53)]) assert.deepEqual(parseCents(n), { ok: false, errors: ["cents must be a safe integer"] }, String(n));
	for (const v of ["100", "", null, undefined, 100n, {}, [100], true]) assert.deepEqual(parseCents(v), { ok: false, errors: ["cents must be a number"] }, String(v));
	assert.deepEqual(parseCents("1", "reserve.floor_cents"), { ok: false, errors: ["reserve.floor_cents must be a number"] });
});
