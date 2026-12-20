// The mail cycles and the heartbeat write (build plan PR-09a), without a database or a network.
//   node --test packages/control/loop/mail.unit.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectorId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { GraphError } from "../../connectors/m365-mail/transport.ts";
import { type Fetch, heartbeats, STORAGE_VERSION } from "./heartbeat.ts";
import { type Folder, type Inbound, isolationTest, type Kept, keepSubscriptions, type Report } from "./mail.ts";

const AT = "2026-12-09T12:00:00.000Z" as Instant;
const hours = (h: number) => new Date(Date.parse(AT) + h * 3_600_000).toISOString() as Instant;
const C1 = "connector_1" as ConnectorId;
const C2 = "connector_2" as ConnectorId;
const kept = (id: string, folder: string, expires_at: Instant, connector = C1): Kept => ({ id, connector, mailbox: "support@a.example.com", folder, expires_at, client_state_sha256: "x" });
// The executor's folders are those of the mail connectors it serves, so by default every row's connector is served.
const foldersOf = (rows: Kept[]): Folder[] => rows.map((r) => ({ connector: r.connector, mailbox: r.mailbox, folder: r.folder }));

function inbound(rows: Kept[], watched: Folder[] = foldersOf(rows)) {
	const asked: string[] = [];
	const port: Inbound = {
		folders: async () => watched,
		subscriptions: async () => rows,
		renew: async (s: Kept) => asked.push(`renew ${s.id}`),
		subscribe: async (f: Folder) => asked.push(`subscribe ${f.connector}/${f.folder}`),
	};
	return { port, asked };
}

test("mail.subscriptions renews a folder's newest subscription within a day of expiry and replaces one that has expired", async () => {
	const { port, asked } = inbound([
		kept("fresh", "inbox", hours(72)),
		kept("due", "archive", hours(23)),
		kept("old-archive", "archive", hours(-5)),
		kept("gone", "inbox", hours(-1), C2),
		kept("edge", "sent", hours(24)),
	]);
	assert.deepEqual(await keepSubscriptions(port, AT), { renewed: 2, created: 1 });
	assert.deepEqual(asked, ["renew due", "subscribe connector_2/inbox", "renew edge"]);
});

test("PR-17: mail.subscriptions creates the first subscription of each watched folder that has none, and none for a folder that has one", async () => {
	const box = "support@a.example.com";
	const { port, asked } = inbound([kept("a", "inbox", hours(72))], [{ connector: C1, mailbox: box, folder: "inbox" }, { connector: C2, mailbox: box, folder: "inbox" }]);
	assert.deepEqual(await keepSubscriptions(port, AT), { renewed: 0, created: 1 });
	assert.deepEqual(asked, ["subscribe connector_2/inbox"]);
});

test("mail.subscriptions asks for nothing when every folder's subscription has more than a day left", async () => {
	const { port, asked } = inbound([kept("a", "inbox", hours(25)), kept("b", "archive", hours(160))]);
	assert.deepEqual(await keepSubscriptions(port, AT), { renewed: 0, created: 0 });
	assert.deepEqual(asked, []);
});

test("mail.subscriptions makes a new subscription for a folder whose renewal Graph answers 404, since Graph holds that subscription no longer, and lets any other refusal fail the run", async () => {
	const { port, asked } = inbound([kept("lost", "inbox", hours(23)), kept("due", "archive", hours(20))]);
	const renew = port.renew;
	port.renew = async (s) => (s.id === "lost" ? Promise.reject(new GraphError(404, "ResourceNotFound")) : renew(s));
	assert.deepEqual(await keepSubscriptions(port, AT), { renewed: 1, created: 1 });
	assert.deepEqual(asked, ["subscribe connector_1/inbox", "renew due"]);

	port.renew = async () => Promise.reject(new GraphError(403, "ExtensionError"));
	await assert.rejects(keepSubscriptions(port, AT), /403 ExtensionError/, "a refusal that is no 404 is the run's failure");
});

// L74: one business's mail connector never stops another's renewals. The executor serves a venture's m365-mail connector
// only while the lifecycle lets it, so a subscription of a connector it no longer serves gets no call, and the run's own
// output records the skip once, with the connector and its business.
test("L74: mail.subscriptions skips a due subscription whose connector the executor no longer serves, records it once with its business, and renews the other business's", async () => {
	const a = { ...kept("a-inbox", "inbox", hours(20), C1), business: "business_a" };
	const b = [{ ...kept("b-inbox", "inbox", hours(10), C2), business: "business_b" }, { ...kept("b-old", "archive", hours(-2), C2), business: "business_b" }];
	const fresh = { ...kept("b-fresh", "sent", hours(90), C2), business: "business_b" };
	const { port, asked } = inbound([a, ...b, fresh], foldersOf([a]));
	port.renew = async (s) => (s.connector === C2 ? Promise.reject(new Error("500 no_connector")) : (asked.push(`renew ${s.id}`), undefined));
	port.subscribe = async (f) => (f.connector === C2 ? Promise.reject(new Error("500 no_connector")) : (asked.push(`subscribe ${f.connector}/${f.folder}`), undefined));
	assert.deepEqual(await keepSubscriptions(port, AT), { renewed: 1, created: 0, skipped: [{ connector: C2, business: "business_b" }] });
	assert.deepEqual(asked, ["renew a-inbox"], "the served business's renewal goes on, and the unserved connector gets no call");
});

test("L74: a served subscription that fails still fails the run, after the other served folders' renewals", async () => {
	const { port, asked } = inbound([kept("c1", "inbox", hours(20), C1), kept("c2", "inbox", hours(20), C2)]);
	const renew = port.renew;
	port.renew = async (s) => (s.id === "c1" ? Promise.reject(new GraphError(403, "ExtensionError")) : renew(s));
	await assert.rejects(keepSubscriptions(port, AT), /403 ExtensionError/, "the run is not completed");
	assert.deepEqual(asked, ["renew c2"], "the other folder's renewal still ran");
});

test("G-27: a failed isolation check holds every mail connector the test covers; a pass holds none", async () => {
	const held: ConnectorId[] = [];
	const hold = async (c: ConnectorId) => held.push(c);
	const pass: Report = { code: 0, checks: [{ check: "scope", pass: true, detail: "" }] };
	assert.equal(await isolationTest(async () => pass, hold, [C1, C2]), pass);
	assert.deepEqual(held, []);
	const fail: Report = { code: 1, checks: [{ check: "owner mailbox", pass: false, detail: "readable" }] };
	assert.equal(await isolationTest(async () => fail, hold, [C1, C2]), fail);
	assert.deepEqual(held, [C1, C2]);
});

test("G-27: a refused or unknown isolation test has no output, so its run is recorded missed and nothing is held", async () => {
	const held: ConnectorId[] = [];
	for (const code of [2, 3] as const) {
		await assert.rejects(
			isolationTest(async () => ({ code, checks: [{ check: "graph", pass: null, detail: "throttled" }] }), async (c) => held.push(c), [C1]),
			/isolation test .*: graph/,
		);
	}
	assert.deepEqual(held, []);
});

test("dead-man's switch: each heartbeat is a Put Blob of its own name with an Entra token, and any answer but 201 throws", async () => {
	const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
	let status = 201;
	const f: Fetch = async (url, init) => {
		seen.push({ url, ...init });
		return { status };
	};
	const beat = heartbeats(f, "https://deadman.blob.core.windows.net/heartbeats", async () => "fixture-token");
	await beat("watchdog", AT);
	await beat("daily-report", AT);
	assert.deepEqual(
		seen.map((s) => [s.method, s.url]),
		[
			["PUT", "https://deadman.blob.core.windows.net/heartbeats/watchdog"],
			["PUT", "https://deadman.blob.core.windows.net/heartbeats/daily-report"],
		],
	);
	assert.equal(seen[0]?.headers.authorization, "Bearer fixture-token");
	assert.equal(seen[0]?.headers["x-ms-blob-type"], "BlockBlob");
	assert.equal(seen[0]?.headers["x-ms-version"], STORAGE_VERSION);
	assert.deepEqual(JSON.parse(seen[0]?.body ?? ""), { beat: "watchdog", at: AT });
	status = 403;
	await assert.rejects(beat("watchdog", AT), /Put Blob answered 403/);
});
