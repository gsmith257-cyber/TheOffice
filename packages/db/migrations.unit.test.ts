// Every migration acts as office_owner, which owns the schema, from its first statement, so whatever it creates or
// replaces is office_owner's whichever role applies it (L87). Three cannot or need not: 0001 creates office_owner before
// its `set role`, 0002 is grants.ts's output and grants the process roles with the migrating role's ADMIN OPTION, and
// 0043 only inserts one action_kind row, and is applied on main, where an edit would change its checksum.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const DIR = new URL("migrations/", import.meta.url);
const EXEMPT = new Set(["0001_schema.sql", "0002_grants.sql", "0043_contact_change.sql"]);

test("L87: every migration but 0001, 0002 and 0043 starts with set role office_owner", () => {
	const files = readdirSync(DIR).filter((f) => f.endsWith(".sql"));
	assert.ok(files.length >= 48 && [...EXEMPT].every((f) => files.includes(f)), "the migrations folder and every exemption are found");
	const first = (f: string) => readFileSync(new URL(f, DIR), "utf8").split("\n").find((l) => l.trim() !== "" && !l.startsWith("--"));
	assert.deepEqual(files.filter((f) => !EXEMPT.has(f) && first(f) !== "set role office_owner;"), []);
});
