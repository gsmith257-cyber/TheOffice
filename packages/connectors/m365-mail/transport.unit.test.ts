// The Graph transport (build plan PR-17) against a local HTTP server on a port the OS assigns, which plays the token
// endpoint and Graph: the fetch the transport is given sends each https URL to that server, so the request leaves
// through the real fetch with the URL urlOf builds and nothing leaves the machine. Then the effects feed's window read,
// against the server and against the fake Graph. TLS and the real tenant are the operator's.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { ConnectorId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, type FeedEffect, requestFor } from "../../executor/connector.ts";
import { FakeGraph } from "./fake.ts";
import { deltaRound, syncReset } from "./inbound.ts";
import { KEY_PROPERTY, MANIFEST, m365Mail } from "./mail.ts";
import { GraphError, graphTransport, LOGIN, TOKEN_MARGIN_MS } from "./transport.ts";

const A = "support@a.example.com";
const TENANT = "tenant-a.example.com";
// The vault's client secret: a fake, never a real one.
const SECRET = "fixture-client-secret-a";
const DEV = { environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };
// Business A's connector holds mailbox A; the executor holds no mailbox for any other connector.
const CONNECTOR_A = "con_fixture_a" as ConnectorId;
const adapter = m365Mail({ body: () => null, footer: () => null, unsubscribe: { base: "https://mail.example.com/unsubscribe", key: Buffer.from("fixture key") }, manifest: DEV, mailboxOf: (c) => (c === CONNECTOR_A ? A : null) });

type Seen = { method: string; host: string; path: string; query: URLSearchParams; headers: Record<string, string | string[] | undefined>; body: string };
const seen: Seen[] = [];
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
// What the server answers next on a host, in order; the token endpoint mints tok-1, tok-2, ... when nothing is queued.
const queued: Record<string, Answer[]> = { [LOGIN]: [], "graph.microsoft.com": [] };
let minted = 0;
const server = createServer((req, res) => {
	let body = "";
	req.setEncoding("utf8");
	req.on("data", (c: string) => (body += c));
	req.on("end", () => {
		const url = new URL(req.url ?? "/", "http://x");
		const [, host = "", ...rest] = url.pathname.split("/");
		seen.push({ method: req.method ?? "", host, path: `/${rest.join("/")}`, query: url.searchParams, headers: req.headers, body });
		const a = queued[host]?.shift() ?? (host === LOGIN ? { status: 200, body: { token_type: "Bearer", expires_in: 3599, access_token: `tok-${++minted}` } } : { status: 404, body: { error: { code: "ResourceNotFound" } } });
		res.writeHead(a.status, { "content-type": "application/json", ...a.headers }).end(a.body === undefined ? "" : JSON.stringify(a.body));
	});
});
let base = "";
before(async () => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((done) => server.close(() => done())));

// Every https request goes to the local server, its host the path's first segment.
const local: typeof fetch = (input, init) => fetch(String(input).replace(/^https:\/\/([^/]+)/, (_, host: string) => `${base}/${host}`), init);
let clock = Date.parse("2026-12-17T09:00:00Z");
function fresh() {
	seen.length = 0;
	queued[LOGIN] = [];
	queued["graph.microsoft.com"] = [];
	return graphTransport({ tenant: TENANT, clientId: "client-a", now: () => clock, fetchFn: local, pageSize: 25 });
}
const get = (c: Call) => requestFor(adapter.parsed, c, SECRET);
const delta: Call = { operation: "messages.delta", params: { mailbox: A, folder: "inbox" }, query: {}, body: null, key: null };
const tokens = () => seen.filter((s) => s.host === LOGIN);
const graphCalls = () => seen.filter((s) => s.host === "graph.microsoft.com");

test("a token is minted once from the request's credential and reused until shortly before it expires", async () => {
	const t = fresh();
	queued["graph.microsoft.com"] = [{ status: 200, body: { value: [] } }, { status: 200, body: { value: [] } }, { status: 200, body: { value: [] } }];
	await t.send(get(delta));
	clock += 3599_000 - TOKEN_MARGIN_MS - 1;
	await t.send(get(delta));
	assert.equal(tokens().length, 1, "the second call reuses the token");
	const form = new URLSearchParams(tokens()[0]!.body);
	assert.deepEqual(
		[tokens()[0]!.path, form.get("grant_type"), form.get("client_id"), form.get("client_secret"), form.get("scope")],
		[`/${TENANT}/oauth2/v2.0/token`, "client_credentials", "client-a", SECRET, "https://graph.microsoft.com/.default"],
	);
	const [first, second] = graphCalls();
	assert.equal(first!.headers.authorization, second!.headers.authorization);
	assert.match(String(first!.headers.authorization), /^Bearer tok-\d+$/);
	assert.equal(first!.headers.prefer, "odata.maxpagesize=25", "a GET asks for Graph's page size");
	clock += 2;
	await t.send(get(delta));
	assert.equal(tokens().length, 2, "a token within the margin of its expiry is minted again");
	assert.notEqual(graphCalls()[2]!.headers.authorization, first!.headers.authorization);
});

test("a token is kept for its own secret only: a rotated secret mints its own", async () => {
	const t = fresh();
	queued["graph.microsoft.com"] = [{ status: 200, body: { value: [] } }, { status: 200, body: { value: [] } }];
	await t.send(get(delta));
	await t.send(requestFor(adapter.parsed, delta, "fixture-client-secret-b"));
	assert.deepEqual(
		tokens().map((s) => new URLSearchParams(s.body).get("client_secret")),
		[SECRET, "fixture-client-secret-b"],
	);
});

test("a 401 drops the token and sends the request again once with a fresh one; a second 401 is the answer", async () => {
	const t = fresh();
	queued["graph.microsoft.com"] = [{ status: 401, body: { error: { code: "InvalidAuthenticationToken" } } }, { status: 200, body: { value: [{ id: "m-1" }] } }];
	assert.deepEqual(await t.send(get(delta)), { value: [{ id: "m-1" }] });
	assert.equal(tokens().length, 2, "one refresh");
	assert.notEqual(graphCalls()[0]!.headers.authorization, graphCalls()[1]!.headers.authorization);

	queued["graph.microsoft.com"] = [{ status: 401, body: { error: { code: "InvalidAuthenticationToken" } } }, { status: 401, body: { error: { code: "InvalidAuthenticationToken" } } }];
	seen.length = 0;
	await assert.rejects(t.send(get(delta)), (e: unknown) => e instanceof GraphError && e.status === 401 && e.code === "InvalidAuthenticationToken");
	assert.deepEqual([tokens().length, graphCalls().length], [1, 2], "never a third send");
});

test("a 429 surfaces with its Retry-After and is not sent again", async () => {
	const t = fresh();
	queued["graph.microsoft.com"] = [{ status: 429, headers: { "retry-after": "7" }, body: { error: { code: "ApplicationThrottled", innererror: { code: "MailboxConcurrency" } } } }];
	await assert.rejects(t.send(get(delta)), (e: unknown) => e instanceof GraphError && e.status === 429 && e.code === "ApplicationThrottled" && e.retryAfter === 7 && (e.innererror as { code: string }).code === "MailboxConcurrency");
	assert.equal(graphCalls().length, 1);
});

test("a token the endpoint refuses throws before the request leaves", async () => {
	const t = fresh();
	queued[LOGIN] = [{ status: 401, body: { error: "invalid_client", error_description: "AADSTS7000215" } }];
	await assert.rejects(t.send(get(delta)), (e: unknown) => e instanceof GraphError && e.status === 401 && e.code === "invalid_client");
	assert.equal(graphCalls().length, 0);
});

test("a nested syncStateNotFound reaches the delta round's restart, which starts a full sync", async () => {
	const t = fresh();
	const gone = { error: { code: "BadRequest", message: "x", innererror: { code: "ErrorSyncFolderNotFound", innererror: { code: "syncStateNotFound" } } } };
	queued["graph.microsoft.com"] = [{ status: 400, body: gone }, { status: 200, body: { value: [], "@odata.deltaLink": `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(A)}/mailFolders/inbox/messages/delta?$deltatoken=round-2` } }];
	const io = { record: async () => {}, send: (c: Call) => t.send(get(c)) };
	const round = await deltaRound(adapter.parsed, io, { mailbox: A, folder: "inbox", deltatoken: "round-1", skiptoken: null }, "2026-12-17T09:00:00.000Z" as Instant);
	assert.equal(round.cursor.deltatoken, "round-2", "the round restarted and closed");
	assert.deepEqual(
		graphCalls().map((s) => s.query.get("$deltatoken")),
		["round-1", null],
		"the second call is the full sync",
	);
	queued["graph.microsoft.com"] = [{ status: 400, body: gone }];
	await assert.rejects(t.send(get(delta)), (e: unknown) => syncReset(e), "the thrown error keeps the nested code");
});

// The feed's window read, page by page, as the executor's readEffects sends it.
async function readWindow(send: (c: Call) => Promise<unknown>, since: string, until: string): Promise<{ effects: FeedEffect[]; calls: Call[] }> {
	const feed = adapter.effects;
	assert.ok(feed);
	const out: FeedEffect[] = [];
	const calls: Call[] = [];
	for (let c: Call | null = feed.window(since, until, CONNECTOR_A); c; ) {
		calls.push(c);
		const page = feed.read(c, await send(c));
		out.push(...page.effects);
		c = page.next;
	}
	return { effects: out, calls };
}

test("G-71: the Sent Items window pages until a page has no next link, an empty page included, and names each message by its key", async () => {
	const t = fresh();
	const link = (skip: number) => `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(A)}/mailFolders/sentitems/messages?%24filter=x&%24select=id%2CsentDateTime&%24top=100&%24skip=${skip}`;
	const keyed = (id: string, key: string, at: string) => ({ id, sentDateTime: at, singleValueExtendedProperties: [{ id: KEY_PROPERTY.toLowerCase(), value: key }] });
	queued["graph.microsoft.com"] = [
		{ status: 200, body: { value: [], "@odata.nextLink": link(100) } },
		{ status: 200, body: { value: [keyed("s-1", "key-a", "2026-12-16T10:00:00Z")], "@odata.nextLink": link(200) } },
		{ status: 200, body: { value: [{ id: "s-2", sentDateTime: "2026-12-16T11:00:00Z" }, keyed("s-3", "key-b", "2026-12-16T12:00:00Z")] } },
	];
	const { effects, calls } = await readWindow((c) => t.send(get(c)), "2026-12-15T09:00:00Z", "2026-12-17T09:00:00.000Z");
	assert.deepEqual(effects, [
		{ kind: "sent", ref: "sent:key-a", at: "2026-12-16T10:00:00Z", amount_cents: null },
		{ kind: "sent", ref: "message:s-2", at: "2026-12-16T11:00:00Z", amount_cents: null },
		{ kind: "sent", ref: "sent:key-b", at: "2026-12-16T12:00:00Z", amount_cents: null },
	]);
	assert.equal(calls.length, 3, "an empty page with a next link is not the end");
	const first = graphCalls()[0]!;
	assert.equal(first.path, `/v1.0/users/${encodeURIComponent(A)}/mailFolders/sentitems/messages`);
	assert.equal(first.query.get("$filter"), "sentDateTime ge 2026-12-15T09:00:00.000Z and sentDateTime lt 2026-12-17T09:00:00.000Z", "the window's own bounds");
	assert.equal(first.query.get("$expand"), `singleValueExtendedProperties($filter=id eq '${KEY_PROPERTY}')`);
	assert.deepEqual([graphCalls()[1]!.query.get("$skip"), graphCalls()[2]!.query.get("$skip")], ["100", "200"]);
});

test("G-71: against the fake Graph, the window lists only what was sent in it, and a person's send carries no key", async () => {
	let now = Date.parse("2026-12-16T08:00:00Z");
	const fake = new FakeGraph(new Map([[SECRET, [A]]]), () => now);
	const at = (h: number) => new Date(Date.parse("2026-12-16T00:00:00Z") + h * 3_600_000).toISOString();
	const sent = (id: string, h: number, key?: string) => fake.sent.push({ mailbox: A, id, inReplyTo: "msg-1", to: ["pat@sender.example.net"], cc: [], bcc: [], content: "x", props: key ? { [KEY_PROPERTY]: key } : {}, sentDateTime: at(h) });
	sent("before", 7, "key-0");
	sent("first", 8, "key-a");
	sent("person", 9);
	sent("second", 10, "key-b");
	sent("third", 11, "key-c");
	sent("after", 12, "key-d");
	sent("other-mailbox", 9, "key-e");
	(fake.sent.at(-1) as { mailbox: string }).mailbox = "support@b.example.com";
	now = Date.parse(at(13));
	const { effects, calls } = await readWindow((c) => fake.send(get(c)), at(8), at(12));
	assert.deepEqual(
		effects.map((e) => [e.kind, e.ref, e.at]),
		[
			["sent", "sent:key-a", at(8)],
			["sent", "message:person", at(9)],
			["sent", "sent:key-b", at(10)],
			["sent", "sent:key-c", at(11)],
		],
	);
	assert.equal(calls.length, 2, "two messages to a page");
});

test("an adapter without a mailbox has no feed, and a window edge that is not a time is refused", () => {
	const none = m365Mail({ body: () => null, footer: () => null, unsubscribe: { base: "https://mail.example.com/unsubscribe", key: Buffer.from("k") }, manifest: DEV });
	assert.equal(none.effects, undefined);
	assert.throws(() => adapter.effects?.window("yesterday' or true", "2026-12-17T00:00:00Z", CONNECTOR_A), /is not a time/);
	// Each connector's feed reads its own mailbox, and a connector the executor holds no mailbox for reads none.
	assert.equal(adapter.effects?.window("2026-12-16T00:00:00Z", "2026-12-17T00:00:00Z", CONNECTOR_A).params.mailbox, A);
	assert.throws(() => adapter.effects?.window("2026-12-16T00:00:00Z", "2026-12-17T00:00:00Z", "con_fixture_b" as ConnectorId), /no mailbox is held for con_fixture_b/);
});
