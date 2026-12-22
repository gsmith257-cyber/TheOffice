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
// stands in for control's /console routes: it lists `waiting` and records each accept it is sent. Its Weekly batch,
// Accounts, Approvals, Cash and Audit pages list one item each, and control's stand-in records what they post.
async function console_(waiting: { task: string; run: string }[], refuse?: string) {
	const f = await fakeEntra({ oid: OID, name: "Rehearsal owner" });
	const accepted: Record<string, unknown>[] = [];
	const rows = waiting.map((w) => ({ ...w, business: null, businessName: "Rehearsal venture", taskType: "mail.inbound", recordedAt: "2027-01-01T00:00:00.000Z", fields: [], next: "Accepting closes the task." }));
	const acts: [string, Record<string, unknown>][] = [];
	const act = (name: string) => async (x: Record<string, unknown>) => (acts.push([name, x]), refuse ? { ok: false, reason: refuse } : { ok: true, value: null });
	const at = "2027-01-01T00:00:00.000Z";
	const exception = { exception: "oex_a", act: "Put the secrets in the vault", businessName: null, request: null, blockedCents: 0, openedAt: at, deadline: at, overdue: false, link: null, resumes: null, question: null, card: false, compliance: null, standing: null, capital: null };
	const request = { request: "req_a", kind: "refund", business: null, businessName: null, requester: "gm", counterparty: null, amountCents: null, hop: 1, expiresAt: at, digest: "a".repeat(64), action: { kind: "refund" }, message: null };
	const login = { provider: "stripe", vendor: "Stripe", owner_login: "the owner's login", recovery_email: "the owner's recovery address", businesses: [], state: "waiting", said_at: null, renews_on: null };
	const vendor = { vendor: "example-fonts", merchant: "Example Fonts", checkout_domain: "buy.fonts.example.com", payment_ref: "Rehearsal card", unit_cents: null, period: null, min_term_months: null, quoted_at: null, source: null };
	const cash = { at, policy: { id: "pol_a", version: 1 }, derived: { cleared: 0, reserveTarget: 0, obligations: 0, freeCash: 0, shortfall: 0, envelopes: {}, limits: {} }, feedAsOf: null, openSuspense: 0, businesses: [] };
	const server = consoleServer({
		entity: "ent_a",
		owner: "role_owner",
		reads: {
			stops: async () => [{ hold: "hold_stop", scope: "entity", ref: "ent_a", label: "the entity", placedAt: at }],
			holds: async () => [],
			batch: async () => [exception],
			inbox: async () => [request],
			deciders: async () => [],
			cash: async () => cash,
			audit: async () => ({ chains: [], open: { broken: [], unexplained: [] }, hold: { id: "hold_audit" }, runs: [] }),
		},
		control: { clearException: act("clear"), decide: act("decide"), stop: act("stop"), releaseHold: act("release") },
		accounts: { list: async () => [login], confirm: act("confirm") },
		vendors: { list: async () => (acts.some(([name]) => name === "vendor") ? [vendor] : []), record: act("vendor"), price: act("price") },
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
	return { url, accepted, acts, close: async () => (await new Promise<void>((ok) => server.close(() => ok())), await f.close()) };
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

test("W6: the owner clears an exception on the Weekly batch, confirms a login and records a vendor on the Accounts page, decides a request on the Approvals page, stops and resumes the entity on the Cash page and releases an audit hold on the Audit page, each with the page's own form in the owner's session", async () => {
	const c = await console_([]);
	try {
		const owner = consoleOwner({ url: () => c.url, host: HOST });
		assert.match(await owner.clear("oex_a"), /^Done\./);
		assert.notEqual(await owner.confirm("stripe"), "");
		assert.match(await owner.decide("req_a", "approved"), /^Approved refund/);
		const [clear, confirm, decide] = c.acts.map(([, x]) => x);
		assert.deepEqual(c.acts.map(([name]) => name), ["clear", "confirm", "decide"]);
		assert.deepEqual([clear!.exception, clear!.owner, clear!.minutes], ["oex_a", "role_owner", 1]);
		assert.deepEqual([confirm!.provider, confirm!.business, confirm!.recoverable, confirm!.owner], ["stripe", null, true, "role_owner"]);
		assert.deepEqual([decide!.request, decide!.approver, decide!.outcome], ["req_a", "role_owner", { outcome: "approved", expires_at: "2027-01-01T00:00:00.000Z" }]);
		assert.ok(c.acts.every(([, x]) => (x.session as { oid: string }).oid === OID), "each act carries the signed-in owner's session");
		await assert.rejects(owner.clear("oex_b"), /lists no owner exception oex_b to clear/);
		await assert.rejects(owner.confirm("azure"), /lists no azure login to confirm/);
		await assert.rejects(owner.decide("req_b", "approved"), /lists no request req_b to decide/);
		assert.equal(c.acts.length, 3, "nothing is posted that no page offers");
	} finally {
		await c.close();
	}
	const buying = await console_([]);
	try {
		const owner = consoleOwner({ url: () => buying.url, host: HOST });
		const v = { vendor: "example-fonts", merchant: "Example Fonts", checkout_domain: "buy.fonts.example.com", payment_ref: "Rehearsal card" };
		assert.match(await owner.vendor(v, { amount: "5.00", source: "fonts.example.com/pricing" }), /^Recorded: example-fonts charges \$5\.00 once\./);
		assert.match(await owner.clear("oex_a", { hand_outcome: "done", hand_reason: "" }), /recorded as done\.$/);
		const [added, priced, clear] = buying.acts.map(([, x]) => x);
		assert.deepEqual(buying.acts.map(([name]) => name), ["vendor", "price", "clear"]);
		assert.deepEqual([added!.vendor, added!.merchant, added!.checkout_domain, added!.payment_ref], Object.values(v));
		assert.deepEqual([priced!.vendor, priced!.period, priced!.unit_cents, priced!.min_term_months, priced!.source], ["example-fonts", "once", 500, 0, "fonts.example.com/pricing"]);
		assert.deepEqual(clear!.by_hand, { outcome: "done", reason: "" });
	} finally {
		await buying.close();
	}
	const stopping = await console_([]);
	try {
		const owner = consoleOwner({ url: () => stopping.url, host: HOST });
		assert.match(await owner.stop(), /^Stopped\./);
		assert.match(await owner.resume("hold_stop"), /^Resumed\./);
		assert.match(await owner.release("hold_audit"), /^Released\./);
		const [stop, resume, release] = stopping.acts.map(([, x]) => x);
		assert.deepEqual(stopping.acts.map(([name]) => name), ["stop", "release", "release"]);
		assert.deepEqual([stop!.scope, stop!.owner], [{ scope: "entity", entity: "ent_a" }, "role_owner"]);
		assert.deepEqual([resume!.hold, resume!.by, release!.hold, release!.by], ["hold_stop", "role_owner", "hold_audit", "role_owner"]);
		await assert.rejects(owner.resume("hold_audit"), /lists no stop hold_audit to resume/, "the Cash page resumes stops alone");
		await assert.rejects(owner.release("hold_stop"), /lists no audit hold hold_stop to release/, "the Audit page releases the audit hold alone");
		assert.equal(stopping.acts.length, 3, "nothing is posted that no page offers");
	} finally {
		await stopping.close();
	}
	const refusing = await console_([], "wrong_state");
	try {
		const owner = consoleOwner({ url: () => refusing.url, host: HOST });
		await assert.rejects(owner.decide("req_a", "approved"), /the console refused the request req_a to decide: /);
	} finally {
		await refusing.close();
	}
});
