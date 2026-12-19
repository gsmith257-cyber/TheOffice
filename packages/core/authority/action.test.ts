import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDraft } from "./action.ts";

const base = { entity: "ent_01JDQ0000000000000000000AA", expires_at: "2026-12-20T00:00:00.000Z" };
const business = "biz_01JDQ0000000000000000000AA";

test("gitlab.create_project's draft names only its business: control resolves the project and the license exceptions", () => {
	const draft = { kind: "gitlab.create_project", ...base, business };
	assert.deepEqual(parseDraft(draft), { ok: true, value: draft });
	// The digest covers the exceptions control read from its decided cases, so a draft that names its own is refused.
	assert.equal(parseDraft({ ...draft, exceptions: ["left-pad@1.0.0"] }).ok, false);
	assert.equal(parseDraft({ ...draft, project: "biz_01jdq0000000000000000000ab" }).ok, false);
	assert.equal(parseDraft({ ...draft, business: null }).ok, false, "a venture's project names its venture");
});

test("library.publish's draft names a library item and its semantic version, with the item's business or none", () => {
	const draft = { kind: "library.publish", ...base, business: null, item: "lib_01JDQ0000000000000000000AA", version: "1.2.0" };
	assert.deepEqual(parseDraft(draft), { ok: true, value: draft });
	assert.deepEqual(parseDraft({ ...draft, business }), { ok: true, value: { ...draft, business } });
	for (const version of ["1.2", "01.2.0", "1.2.0-rc1", "v1.2.0", 120]) assert.equal(parseDraft({ ...draft, version }).ok, false, String(version));
	assert.equal(parseDraft({ ...draft, item: business }).ok, false);
	assert.equal(parseDraft({ ...draft, commit: "a".repeat(40) }).ok, false, "control reads the commit from the approved version");
});
