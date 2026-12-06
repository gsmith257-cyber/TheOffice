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

// console.js as the page runs it, with the browser's objects it uses faked: once the authenticator creates a passkey, the
// page shows the record enrollmentRecord builds from the enroll form.
test("once the authenticator creates a passkey, the Passkey page shows the record enrollmentRecord builds", async () => {
	const form = enrollForm([]);
	const rawId = randomBytes(16);
	const publicKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" });
	let submit = async (_: { preventDefault: () => void }) => {};
	const shown = { textContent: "" };
	const box = { hidden: true, querySelector: () => shown };
	const enroll = { dataset: form, querySelector: () => ({ textContent: "" }), addEventListener: (_: string, f: typeof submit) => void (submit = f) };
	const found: Record<string, object> = { "form[data-enroll]": enroll, "[data-record]": box };
	Object.assign(globalThis, { document: { querySelectorAll: () => [], querySelector: (s: string) => found[s] ?? null }, location: { origin: "http://localhost:5173" } });
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: { credentials: { create: async () => ({ rawId, response: { getPublicKey: () => publicKey } }) } } });
	await import(new URL("./static/console.js", import.meta.url).href);
	await submit({ preventDefault: () => {} });
	assert.equal(shown.textContent, enrollmentRecord(form, "http://localhost:5173", rawId, publicKey));
	assert.equal(box.hidden, false);
});
