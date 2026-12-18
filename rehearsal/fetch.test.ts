// fakeFetch between the real HTTPS transports and the fakes: what the transport put on the wire is what the fake reads,
// and the fake's answer or error comes back as the provider would send it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { stripeTransport } from "../packages/connectors/processor/transport.ts";
import { FakeStripe } from "../packages/connectors/processor/fake.ts";
import { GraphError } from "../packages/connectors/m365-mail/fake.ts";
import { NoResponse, type Request, type Transport } from "../packages/executor/connector.ts";
import { createServer } from "node:http";
import { fakeFetch, type Logged, unform, withControl } from "./fetch.ts";

test("the executor's calls to control's own origin go out on loopback, and every other request, another port on loopback too, goes to the fakes", async () => {
	const control = createServer((_req, res) => res.end("control"));
	await new Promise<void>((r) => control.listen(0, "127.0.0.1", () => r()));
	const url = `http://127.0.0.1:${(control.address() as { port: number }).port}`;
	try {
		const faked: string[] = [];
		const f = withControl(url, async (input) => (faked.push(String(input)), new Response("fake")));
		assert.equal(await (await f(`${url}/releases/recheck`, { method: "POST" })).text(), "control");
		assert.equal(await (await f("http://127.0.0.1:9/elsewhere")).text(), "fake");
		assert.equal(await (await f("https://api.stripe.com/v1/charges")).text(), "fake");
		assert.equal(await (await withControl(undefined, async () => new Response("fake"))(`${url}/releases/recheck`)).text(), "fake");
		assert.deepEqual(faked, ["http://127.0.0.1:9/elsewhere", "https://api.stripe.com/v1/charges"]);
	} finally {
		control.close();
	}
});

const request = (o: Partial<Request>): Request => ({ method: "POST", host: "api.stripe.com", path: "/v1/checkout/sessions", query: {}, body: null, key: null, credential: "rk_fixture", ...o });

test("Stripe's form body, key and idempotency key reach the fake Stripe as the transport built them", async () => {
	const stripe = new FakeStripe("whsec_fixture", () => Date.parse("2027-01-04T00:00:00Z"));
	const log: Logged[] = [];
	const t = stripeTransport(fakeFetch({ "api.stripe.com": stripe }, (e) => log.push(e), () => Date.parse("2027-01-04T00:00:00Z")));
	const answer = (await t.send(request({ key: "idem-a", body: { mode: "payment", payment_method_types: ["card"], metadata: { order: "ord_a" } } }))) as { id: string };
	assert.match(answer.id, /^cs_test_/);
	const got = stripe.received[0]!;
	assert.deepEqual(
		{ method: got.method, path: got.path, key: got.key, credential: got.credential, body: got.body },
		{ method: "POST", path: "/v1/checkout/sessions", key: "idem-a", credential: "rk_fixture", body: { mode: "payment", payment_method_types: ["card"], metadata: { order: "ord_a" } } },
	);
	assert.deepEqual(log.map((l) => [l.at, l.host, l.status]), [["2027-01-04T00:00:00.000Z", "api.stripe.com", 200]]);
});

test("a fake's error answer comes back with its status and Graph's code and innerError; a lost answer and an unknown host fail as the network would", async () => {
	const graph: Transport = {
		async send(r) {
			if (r.path === "/v1.0/lost") throw new NoResponse("lost");
			throw new GraphError(410, "syncStateNotFound", { code: "resyncRequired" });
		},
	};
	const log: Logged[] = [];
	const f = fakeFetch({ "graph.microsoft.com": graph }, (e) => log.push(e));
	const r = await f("https://graph.microsoft.com/v1.0/users/a/messages/delta?%24deltatoken=x", { headers: { authorization: "Bearer t" } });
	assert.equal(r.status, 410);
	assert.deepEqual(((await r.json()) as { error: unknown }).error, { code: "syncStateNotFound", message: "410 syncStateNotFound", innerError: { code: "resyncRequired" } });
	await assert.rejects(f("https://graph.microsoft.com/v1.0/lost"), (e) => e instanceof TypeError && (e as Error & { cause: unknown }).cause instanceof NoResponse);
	await assert.rejects(stripeTransport(f).send(request({})), NoResponse, "the Stripe transport reads an unrouted host as no answer");
	assert.deepEqual(log.map((l) => l.status), [410, "lost", "unrouted"]);
});

test("the request log keeps no secret: Entra's client_secret, a JSON token or key, a bearer token and a card number lose their values, while the fake still reads them", async () => {
	const seen: Request[] = [];
	const log: Logged[] = [];
	const f = fakeFetch({ "login.microsoftonline.com": { send: async (r) => (seen.push(r), { access_token: "a" }) }, "api.sendgrid.com": { send: async (r) => (seen.push(r), {}) } }, (e) => log.push(e));
	// Made as the night makes its vault's secrets (run.ts), so no secret-shaped literal sits in the repository.
	const secret = randomBytes(24).toString("hex");
	await f("https://login.microsoftonline.com/t/oauth2/v2.0/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `client_id=client-a&client_secret=${secret}&grant_type=client_credentials` });
	await f("https://api.sendgrid.com/v3/mail/send", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify({ personalizations: [{ refresh_token: secret, api_key: secret }], password: secret, note: `Bearer ${secret} card 4242 4242 4242 4242`, content: "ok" }) });
	assert.equal((seen[0]!.body as Record<string, unknown>).client_secret, secret, "the fake reads the request as sent");
	const text = log.map((l) => l.body).join("\n");
	assert.doesNotMatch(text, new RegExp(secret));
	assert.doesNotMatch(text, /4242 4242/);
	assert.match(log[0]!.body, /^client_id=client-a&client_secret=\[redacted:secret\]&grant_type=client_credentials$/);
	assert.equal(JSON.parse(log[1]!.body).content, "ok", "a field that names no secret is kept");
});

test("Stripe's bracketed form keys read back as nested objects and arrays", () => {
	assert.deepEqual(unform("a=1&b[c]=2&d[0][e]=3&d[1][e]=4"), { a: "1", b: { c: "2" }, d: [{ e: "3" }, { e: "4" }] });
});
