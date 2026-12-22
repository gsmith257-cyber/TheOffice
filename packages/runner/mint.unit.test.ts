// control's mint port as the runner reads it (L30, L79): a token, control's `no_project` as itself, and any other
// refusal or an unsigned answer as an error, so the task waits.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BusinessId } from "../core/ids.ts";
import { MAC_HEADER, macOf } from "../core/mac.ts";
import { controlMint, controlRelay } from "./main.ts";

const KEY = "internal-key-a";
const BUSINESS = "business_a" as BusinessId;
const answering = (body: unknown, status = 200, key = KEY): typeof fetch =>
	(async () => {
		const text = JSON.stringify(body);
		return new Response(text, { status, headers: { "content-type": "application/json", [MAC_HEADER]: macOf(key, "/runner/mint", text) } });
	}) as typeof fetch;

test("L79: the runner reads control's no_project as itself, and every other refusal of the mint as an error", async () => {
	const mint = (body: unknown, status?: number, key?: string) => controlMint("http://control.invalid", KEY, answering(body, status, key))(BUSINESS, "task_a");
	assert.deepEqual(await mint({ ok: false, reason: "no_project", message: "business_a has no GitLab project yet" }), { ok: false, reason: "no_project" });
	await assert.rejects(mint({ ok: false, reason: "not_due", message: "no run is due" }), /refused task_a's sandbox token: not_due/);
	await assert.rejects(mint({ ok: false, reason: "no_project" }, 200, "another-key"), /does not carry the key/);
	await assert.rejects(mint({ error: "boom" }, 500), /control answered 500/);
	const token = { project: "ventures/business_a", value: "glpat-sandbox-a", expires_at: "2026-12-31" };
	assert.deepEqual(await mint(token), token);
});

test("L139: a sandboxed session's call goes to control as it came, with no key of the runner's, and control's answer comes back as it was", async () => {
	const sent: [string, RequestInit][] = [];
	const relay = controlRelay("http://control.invalid/", (async (u: string, i: RequestInit) => (sent.push([u, i]), new Response('{"ok":false}', { status: 409 }))) as typeof fetch);
	const body = '{"run":"run_a","key":"the run\'s own"}';
	assert.deepEqual(await relay("/tool", body), { status: 409, body: '{"ok":false}' });
	assert.deepEqual(sent, [["http://control.invalid/tool", { method: "POST", headers: { "content-type": "application/json" }, body }]]);
});
