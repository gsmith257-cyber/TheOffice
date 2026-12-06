// The record the Passkey page's browser code builds from the enroll form the page renders is the one control enrolls:
// it names the console's entity, and parsePasskey reads it. The live script runs the same code in Chromium.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import { ENROLLMENT_KEYS, parsePasskey } from "../core/authority/owner-key.ts";
import { canonical } from "../core/treasury/signed-policy.ts";
import { passkeyPage } from "./page.ts";
import { enrollmentRecord } from "./static/passkey.js";

const ENTITY = "ent_01JDZZZZZZZZZZZZZZZZZZZZZZ";
// The enroll form's dataset, as the browser reads it from the page's data- attributes.
function enrollForm(credentials: string[]): Record<string, string> {
	const form = /<form data-enroll ([^>]*)>/.exec(passkeyPage({ rpId: "localhost", credentials }, "owner@example.com", ENTITY, "csrf", "2026-12-06T00:00:00.000Z").html)?.[1];
	assert.ok(form, "the page renders an enroll form");
	return Object.fromEntries([...form.matchAll(/data-([a-z-]+)="([^"]*)"/g)].map(([, k, v]) => [(k as string).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), v as string]));
}

test("the passkey record the browser builds from the Passkey page names the console's entity, and parsePasskey reads it", () => {
	for (const credentials of [[], ["AAAA"]]) {
		const publicKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" });
		const text = enrollmentRecord(enrollForm(credentials), "http://localhost:5173", randomBytes(16), publicKey);
		const record = JSON.parse(text);
		assert.deepEqual(Object.keys(record), [...ENROLLMENT_KEYS]);
		assert.equal(text, canonical(record), "the body a signature covers");
		assert.equal(record.entity, ENTITY);
		const parsed = parsePasskey(record);
		assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
	}
});
