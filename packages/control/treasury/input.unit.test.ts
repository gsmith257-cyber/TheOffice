// docs/spec/05-treasury.md: an unmatched item goes to suspense with an owner and a deadline. tsc checks this file in
// `pnpm test`, so a treasury input that lets a suspense item leave out either fails the build.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Input } from "./treasury.ts";

test("Unit: a suspense item is a treasury input only with an owner and a deadline", () => {
	const item = { type: "suspense.opened" as const, id: "open-1" as never, item: "bank-line-1" as never, amount: 100, at: "2026-12-01T00:00:00.000Z" as never };
	const owner = "rol_01JDZ0000000000000000000000" as never;
	const deadline = "2026-12-03T00:00:00.000Z" as never;
	const full: Input = { ...item, owner, deadline };
	// @ts-expect-error a suspense item needs an owner and a deadline
	const bare: Input = item;
	// @ts-expect-error a suspense item needs a deadline
	const noDeadline: Input = { ...item, owner };
	// @ts-expect-error a suspense item needs an owner
	const noOwner: Input = { ...item, deadline };
	assert.deepEqual([full, bare, noDeadline, noOwner].map((i) => i.type), Array(4).fill("suspense.opened"));
});
