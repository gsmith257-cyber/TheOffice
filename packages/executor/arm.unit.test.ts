// The Azure Resource Manager transport and the managed identity's token (build plan PR-17), against a fake Resource
// Manager and a fake identity endpoint on local HTTP servers: the request as Azure receives it, an error answer thrown
// as {status, code}, a lost answer as NoResponse, and a token kept only until shortly before it expires.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ArmError, armTransport } from "./arm.ts";
import { NoResponse, requestFor } from "./connector.ts";
import { ARM_RESOURCE, managedIdentity, REFRESH_BEFORE_MS } from "./identity.ts";
import { COMPUTE } from "./infra/send.ts";

type Seen = { method: string; url: string; auth: string | undefined; body: string; headers: IncomingMessage["headers"] };

async function server(answer: (s: Seen, res: ServerResponse) => void) {
	const seen: Seen[] = [];
	const srv = createServer((req, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (c: string) => {
			body += c;
		});
		req.on("end", () => {
			const s = { method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body, headers: req.headers };
			seen.push(s);
			answer(s, res);
		});
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const port = (srv.address() as AddressInfo).port;
	return { port, seen, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

// fetch, with every https URL sent to the local server instead.
const local = (port: number): typeof fetch => (url, init) => fetch(String(url).replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${port}`), init);

const PARAMS = { subscription: "00000000-0000-4000-8000-00000000000a", group: "rg-office-tools", vm: "vm-gitlab" };

test("ARM receives the request with the identity's token, and its answer comes back", async () => {
	const s = await server((_, res) => res.writeHead(202).end());
	try {
		const answer = await armTransport({ fetchFn: local(s.port) }).send(requestFor(COMPUTE, { operation: "vm.start", params: PARAMS, query: {}, body: null, key: null }, "arm-token-a"));
		assert.deepEqual(answer, {}, "a 202 with no body answers an empty object");
		assert.equal(s.seen[0]?.method, "POST");
		assert.equal(s.seen[0]?.url, `/subscriptions/${PARAMS.subscription}/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab/start?api-version=2024-07-01`);
		assert.equal(s.seen[0]?.auth, "Bearer arm-token-a");
	} finally {
		await s.close();
	}
});

test("an ARM error answer throws its status and Resource Manager's code", async () => {
	const s = await server((x, res) =>
		x.method === "GET" ? res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "ResourceNotFound", message: "no vm" } })) : res.writeHead(502).end("<html>bad gateway</html>"),
	);
	try {
		const arm = armTransport({ fetchFn: local(s.port) });
		const view = requestFor(COMPUTE, { operation: "vm.instance_view", params: PARAMS, query: {}, body: null, key: null }, "arm-token-a");
		const e = await arm.send(view).then(
			() => assert.fail("a 404 answered"),
			(x: unknown) => x,
		);
		assert.ok(e instanceof ArmError);
		assert.deepEqual({ status: e.status, code: e.code }, { status: 404, code: "ResourceNotFound" });
		const start = requestFor(COMPUTE, { operation: "vm.start", params: PARAMS, query: {}, body: null, key: null }, "arm-token-a");
		await assert.rejects(arm.send(start), (x: unknown) => x instanceof ArmError && x.status === 502 && x.code === "", "a gateway's page carries only its status");
	} finally {
		await s.close();
	}
});

test("an ARM answer that never arrives is NoResponse", async () => {
	const arm = armTransport({ fetchFn: async () => Promise.reject(new TypeError("fetch failed")) });
	await assert.rejects(arm.send(requestFor(COMPUTE, { operation: "vm.start", params: PARAMS, query: {}, body: null, key: null }, "arm-token-a")), NoResponse);
});

test("the ARM body goes as JSON", async () => {
	const s = await server((_, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "cmd-a", properties: { provisioningState: "Creating" } })));
	try {
		const call = { operation: "vm.run_command", params: { ...PARAMS, command: "cmd-a" }, query: {}, body: { location: "eastus", properties: { source: { script: "echo a" } } }, key: null };
		const answer = await armTransport({ fetchFn: local(s.port) }).send(requestFor(COMPUTE, call, "arm-token-a"));
		assert.deepEqual(answer, { name: "cmd-a", properties: { provisioningState: "Creating" } });
		assert.equal(s.seen[0]?.headers["content-type"], "application/json");
		assert.deepEqual(JSON.parse(s.seen[0]?.body ?? ""), call.body);
	} finally {
		await s.close();
	}
});

test("the managed identity's token is read with its header and client id, and kept until shortly before it expires", async () => {
	let now = Date.parse("2026-12-17T09:00:00Z");
	let issued = 0;
	const s = await server((_, res) => {
		issued++;
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: `mi-token-${issued}`, expires_on: String(now / 1000 + 3600), resource: ARM_RESOURCE, token_type: "Bearer" }));
	});
	try {
		const env = { AZURE_CLIENT_ID: "client-a", IDENTITY_ENDPOINT: `http://127.0.0.1:${s.port}/msi/token`, IDENTITY_HEADER: "header-a" };
		const token = managedIdentity({ resource: ARM_RESOURCE, now: () => now, env });
		assert.deepEqual(await Promise.all([token(), token()]), ["mi-token-1", "mi-token-1"], "callers share one read");
		const q = new URL(s.seen[0]?.url ?? "", "http://x").searchParams;
		assert.deepEqual([q.get("resource"), q.get("api-version"), q.get("client_id"), s.seen[0]?.headers["x-identity-header"]], [ARM_RESOURCE, "2019-08-01", "client-a", "header-a"]);
		now += 3600_000 - REFRESH_BEFORE_MS - 1;
		assert.equal(await token(), "mi-token-1", "kept while it has more than the margin left");
		now += 2;
		assert.equal(await token(), "mi-token-2", "read again once it is within the margin of its expiry");
		assert.equal(issued, 2);
	} finally {
		await s.close();
	}
});

test("a missing identity refuses before any request", async () => {
	const token = managedIdentity({ resource: ARM_RESOURCE, now: () => 0, env: {}, fetchFn: async () => assert.fail("a request left") });
	await assert.rejects(token(), /no managed identity/);
});
