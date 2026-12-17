// Routing by host (build plan PR-17): each request reaches its host's transport, and a host with none is refused
// before any transport sees it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Disallowed, errorStatus, type Request, type Transport } from "./connector.ts";
import { publicRead, routeByHost } from "./route.ts";

const req = (host: string, method: Request["method"] = "GET"): Request => ({ method, host, path: "/v1/a", query: {}, body: null, key: null, credential: "fixture-a" });

function recording(name: string, log: string[]): Transport {
	return { send: async (r) => (log.push(`${name} ${r.host}`), { from: name }) };
}

test("each request reaches its host's transport", async () => {
	const log: string[] = [];
	const t = routeByHost({ "api.stripe.com": recording("stripe", log), "management.azure.com": recording("arm", log) });
	assert.deepEqual(await t.send(req("management.azure.com")), { from: "arm" });
	assert.deepEqual(await t.send(req("api.stripe.com")), { from: "stripe" });
	assert.deepEqual(log, ["arm management.azure.com", "stripe api.stripe.com"]);
});

test("a host with no transport is refused before anything leaves", async () => {
	const log: string[] = [];
	const t = routeByHost({ "api.stripe.com": recording("stripe", log) });
	for (const host of ["evil.example.com", "constructor", "__proto__", "API.STRIPE.COM"]) await assert.rejects(t.send(req(host)), Disallowed, host);
	assert.deepEqual(log, []);
});

test("a public read sends no credential and throws an error answer's status", async () => {
	const seen: { url: string; init: RequestInit | undefined }[] = [];
	const t = publicRead(async (url, init) => (seen.push({ url: String(url), init }), new Response(seen.length === 1 ? "[]" : "gone", { status: seen.length === 1 ? 200 : 404 })));
	assert.deepEqual(await t.send({ ...req("gitlab.com"), query: { per_page: "100" } }), []);
	assert.equal(seen[0]?.url, "https://gitlab.com/v1/a?per_page=100");
	assert.equal(new Headers(seen[0]?.init?.headers).get("authorization"), null);
	assert.equal(errorStatus(await t.send(req("gitlab.com")).catch((e: unknown) => e)), 404);
	await assert.rejects(t.send(req("gitlab.com", "POST")), Disallowed);
});
