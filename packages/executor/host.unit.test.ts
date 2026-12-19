// serve(), the HTTP listener in front of mailHost: a body over MAX_BODY_BYTES is refused before the host sees it, and
// the answer leaves before the host's after() runs, so a slow wake never holds Graph's notification past its 10 s. A
// venture's signup form reaches the host's signup handle with its body (A1).
//   node --test packages/executor/host.unit.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Instant } from "../core/treasury/keys.ts";
import { type HostRequest, MAX_BODY_BYTES, mailHost, type Page, serve } from "./host.ts";

type Handle = (req: HostRequest) => Promise<{ page: Page; after: () => Promise<void> }>;
const accepted: Page = { status: 202, contentType: "text/plain; charset=utf-8", body: "" };

async function listening(handle: Handle, failed: unknown[]): Promise<Server> {
	const server = serve(handle as Parameters<typeof serve>[0], (e) => failed.push(e));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server;
}

const post = (server: Server, body: string) =>
	new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
		const r = request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", path: "/graph/notify" }, (res) => {
			let got = "";
			res.on("data", (d) => (got += d));
			res.on("end", () => resolve({ status: res.statusCode, body: got }));
		});
		r.on("error", reject);
		r.end(body);
	});

test("a body over MAX_BODY_BYTES is answered 413 and never reaches the host; one at the cap does", { timeout: 10_000 }, async () => {
	const seen: HostRequest[] = [];
	const failed: unknown[] = [];
	const server = await listening(async (req) => (seen.push(req), { page: accepted, after: async () => {} }), failed);
	try {
		assert.deepEqual(await post(server, "x".repeat(MAX_BODY_BYTES + 1)), { status: 413, body: "too large" });
		assert.equal(seen.length, 0);
		assert.equal((await post(server, "x".repeat(MAX_BODY_BYTES))).status, 202);
		assert.deepEqual(seen.map((r) => [r.method, r.url, r.body.length]), [["POST", "/graph/notify", MAX_BODY_BYTES]]);
		assert.deepEqual(failed, []);
	} finally {
		server.close();
	}
});

test("A1: POST /signup/<business> forwards its method, url and body to the signup handle and serves its page, and no other path reaches it", { timeout: 10_000 }, async () => {
	const forwarded: { method: string; url: string; body: string }[] = [];
	const page: Page = { status: 200, contentType: "text/html; charset=utf-8", body: "signed up" };
	const host = mailHost({
		notifyPath: "/graph/notify",
		unsubscribePath: "/unsubscribe",
		subscriptions: async () => [],
		wake: async () => undefined,
		unsubscribe: async () => ({ status: 410, contentType: "text/plain; charset=utf-8", body: "unsubscribe" }),
		signup: { path: "/signup", handle: async (req) => (forwarded.push(req), page) },
		now: () => "2026-12-19T00:00:00.000Z" as Instant,
		failed: () => {},
	});
	const failed: unknown[] = [];
	const server = await listening(host, failed);
	try {
		const r = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
			const q = request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", path: "/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa", headers: { "content-type": "application/x-www-form-urlencoded" } }, (res) => {
				let got = "";
				res.on("data", (d) => (got += d));
				res.on("end", () => resolve({ status: res.statusCode, body: got }));
			});
			q.on("error", reject);
			q.end("email=ada%40customers.example.com");
		});
		assert.deepEqual(r, { status: 200, body: "signed up" });
		assert.deepEqual(forwarded, [{ method: "POST", url: "/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa", body: "email=ada%40customers.example.com" }]);
		for (const path of ["/signup", "/signups/biz_01jaaaaaaaaaaaaaaaaaaaaaaa"]) assert.equal((await host({ method: "POST", url: path, body: "email=x" })).page.status, 404);
		assert.equal(forwarded.length, 1, "only <path>/<business> reaches the handle");
		assert.deepEqual(failed, []);
	} finally {
		server.close();
	}
});

test("L61 B: POST /checkout/<business> reaches the checkout handle, a 303 is served with its Location, and no other path reaches it", { timeout: 10_000 }, async () => {
	const forwarded: { method: string; url: string; body: string }[] = [];
	const hosted = "https://checkout.stripe.com/c/pay/cs_test_h";
	const page: Page = { status: 303, contentType: "text/plain; charset=utf-8", body: hosted, location: hosted };
	const host = mailHost({
		notifyPath: "/graph/notify",
		unsubscribePath: "/unsubscribe",
		subscriptions: async () => [],
		wake: async () => undefined,
		unsubscribe: async () => ({ status: 410, contentType: "text/plain; charset=utf-8", body: "unsubscribe" }),
		checkout: { path: "/checkout", handle: async (req) => (forwarded.push(req), page) },
		now: () => "2026-12-19T00:00:00.000Z" as Instant,
		failed: () => {},
	});
	const failed: unknown[] = [];
	const server = await listening(host, failed);
	try {
		const r = await new Promise<{ status: number | undefined; location: string | undefined; body: string }>((resolve, reject) => {
			const q = request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", path: "/checkout/biz_01jaaaaaaaaaaaaaaaaaaaaaaa", headers: { "content-type": "application/x-www-form-urlencoded" } }, (res) => {
				let got = "";
				res.on("data", (d) => (got += d));
				res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location, body: got }));
			});
			q.on("error", reject);
			q.end("email=ada%40customers.example.com");
		});
		assert.deepEqual(r, { status: 303, location: hosted, body: hosted });
		assert.deepEqual(forwarded, [{ method: "POST", url: "/checkout/biz_01jaaaaaaaaaaaaaaaaaaaaaaa", body: "email=ada%40customers.example.com" }]);
		for (const path of ["/checkout", "/checkouts/biz_01jaaaaaaaaaaaaaaaaaaaaaaa"]) assert.equal((await host({ method: "POST", url: path, body: "email=x" })).page.status, 404);
		assert.equal(forwarded.length, 1, "only <path>/<business> reaches the handle");
		assert.deepEqual(failed, []);
	} finally {
		server.close();
	}
});

test("the answer leaves before the host's after() finishes", { timeout: 10_000 }, async () => {
	let release = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const order: string[] = [];
	const failed: unknown[] = [];
	const server = await listening(async () => ({ page: accepted, after: async () => (await gate, void order.push("after finished")) }), failed);
	try {
		const r = await post(server, "{}");
		order.push(`answered ${r.status}`);
		release();
		for (let i = 0; i < 100 && order.length < 2; i++) await new Promise((x) => setTimeout(x, 10));
		assert.deepEqual(order, ["answered 202", "after finished"]);
		assert.deepEqual(failed, []);
	} finally {
		server.close();
	}
});
