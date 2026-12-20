import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { entra } from "../packages/console/entra.ts";
import { fakeEntra } from "../packages/console/fake-entra.ts";
import { consoleServer } from "../packages/console/server.ts";
import { consoleOwner } from "./owner.ts";

const OPERATING = JSON.parse(readFileSync(new URL("../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const OID = "00000000-0000-4000-8000-0000000000a1";
const HOST = "console.rehearsal.example.com";

// The console's own server, with its real Entra sign-in against the console's fake Entra, and a results port that
// stands in for control's /console routes: it lists `waiting` and records each accept it is sent.
async function console_(waiting: { task: string; run: string }[]) {
	const f = await fakeEntra({ oid: OID, name: "Rehearsal owner" });
	const accepted: Record<string, unknown>[] = [];
	const rows = waiting.map((w) => ({ ...w, business: null, businessName: "Rehearsal venture", taskType: "mail.inbound", recordedAt: "2027-01-01T00:00:00.000Z", fields: [], next: "Accepting closes the task." }));
	const server = consoleServer({
		entity: "ent_a",
		owner: "role_owner",
		reads: { stops: async () => [] },
		entra: entra({ authority: f.authority, tenantId: f.tenantId, clientId: f.clientId, clientSecret: f.clientSecret, redirectUri: `https://${HOST}/auth/callback`, ownerObjectId: OID }),
		rpId: HOST,
		secureCookies: true,
		operating: OPERATING,
		tz: "UTC",
		results: {
			waiting: async () => rows.filter((r) => !accepted.some((a) => a.task === r.task)),
			accept: async (x: Record<string, unknown>) => (accepted.push(x), { ok: true }),
		},
	} as never);
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url, accepted, close: async () => (await new Promise<void>((ok) => server.close(() => ok())), await f.close()) };
}

test("I4: the owner signs in through the console's Entra sign-in and accepts with the Results page's form and its CSRF token, so the console's accept names the run the page showed and the owner's session", async () => {
	const c = await console_([
		{ task: "task_a", run: "run_a" },
		{ task: "task_b", run: "run_b" },
	]);
	try {
		const owner = consoleOwner({ url: () => c.url, host: HOST });
		const a = await owner.accept("task_b");
		assert.equal(a.run, "run_b", "with no run named, the owner accepts the run the page shows");
		assert.match(a.notice, /^Accepted the mail\.inbound result for Rehearsal venture\./);
		await owner.accept("task_a", "run_a");
		assert.deepEqual(
			c.accepted.map((x) => [x.task, x.run, x.by, x.accepted, x.reason]),
			[
				["task_b", "run_b", "role_owner", true, null],
				["task_a", "run_a", "role_owner", true, null],
			],
		);
		const sessions = c.accepted.map((x) => x.session as { id: string; oid: string; signed_in_at: string });
		assert.ok(sessions.every((s) => s.oid === OID && s.id.length > 0 && !Number.isNaN(Date.parse(s.signed_in_at))), "each accept carries the signed-in owner's session");
		assert.notEqual(sessions[0]!.id, sessions[1]!.id, "each acceptance signs in afresh, so a console restart loses nothing");
		await assert.rejects(owner.accept("task_c"), /lists no result of task_c/);
		await assert.rejects(owner.accept("task_a", "run_a"), /lists no result of task_a/, "an accepted result no longer waits");
	} finally {
		await c.close();
	}
});
