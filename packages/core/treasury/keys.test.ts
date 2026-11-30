import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInstant } from "./keys.ts";

const accepted = (raw: string) => parseInstant(raw, "at").ok;

test("an instant that names a real UTC time is accepted", () => {
	for (const raw of ["2026-12-01T00:00:00.000Z", "2026-12-01T23:59:59Z", "2028-02-29T12:00:00.5Z"]) assert.ok(accepted(raw), raw);
});

test("an instant on a day or hour that does not exist is refused", () => {
	for (const raw of ["2026-02-31T00:00:00Z", "2026-04-31T12:00:00Z", "2026-12-01T24:00:00Z", "2026-02-29T00:00:00Z"]) assert.ok(!accepted(raw), raw);
});

test("an instant not written as ISO 8601 UTC is refused", () => {
	for (const raw of ["2026-12-01T00:00:00+00:00", "2026-12-01", "Tue, 01 Dec 2026 00:00:00 GMT", "next week"]) assert.ok(!accepted(raw), raw);
});
