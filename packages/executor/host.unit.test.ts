// serve(), the HTTP listener in front of mailHost: a body over MAX_BODY_BYTES is refused before the host sees it, and
// the answer leaves before the host's after() runs, so a slow wake never holds Graph's notification past its 10 s.
//   node --test packages/executor/host.unit.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type HostRequest, MAX_BODY_BYTES, type Page, serve } from "./host.ts";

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
