// The executor process's pieces that need no database (build plan PR-17): the egress list from live manifests (G-26),
// the internal port, which answers only a request with its key, and control's client, which refuses an answer that the
// key did not sign.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { parseManifest } from "../core/connector/manifest.ts";
import { MANIFEST as GITLAB } from "../connectors/gitlab/gitlab.ts";
import { MANIFEST as MAIL } from "../connectors/m365-mail/mail.ts";
import { COMPUTE, RELEASES } from "./infra/send.ts";
import type { ConnectorId } from "../core/ids.ts";
import { effectsRound, egressList, executorPorts, internalServer, MAC_HEADER, macOf } from "./main.ts";

const KEY = "internal-key-a";
const parsed = (m: unknown) => {
	const p = parseManifest(m);
	if (!p.ok) throw new Error(p.errors.join("; "));
	return p.value;
};

test("the egress list holds every host of the live manifests, once each", () => {
	assert.deepEqual(egressList([parsed(MAIL), parsed(GITLAB), COMPUTE, RELEASES, COMPUTE]), ["gitlab.com", "gitlab.office.internal", "graph.microsoft.com", "management.azure.com"]);
});

async function listening(key: string) {
	const calls: unknown[] = [];
	const server = internalServer(key, { "/effects": async (b) => (calls.push(b), [{ connector: "con_a", ok: true, effects: 2 }]) }, () => {});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { base, calls, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("the internal port answers only a request that carries its key", async () => {
	const s = await listening(KEY);
	try {
		for (const authorization of [undefined, "Bearer internal-key-b", `Bearer ${KEY}x`, KEY]) {
			const r = await fetch(`${s.base}/effects`, { method: "POST", headers: authorization ? { authorization } : {}, body: "{}" });
			assert.equal(r.status, 401, String(authorization));
			assert.equal(await r.text(), "");
		}
		assert.deepEqual(s.calls, [], "no route ran");
		const ports = executorPorts(s.base, async () => KEY);
		assert.deepEqual(await ports.effects("2026-12-16T00:00:00.000Z" as never, "2026-12-17T00:00:00.000Z" as never), [{ connector: "con_a", ok: true, effects: 2 }]);
		assert.deepEqual(s.calls, [{ since: "2026-12-16T00:00:00.000Z", until: "2026-12-17T00:00:00.000Z" }]);
	} finally {
		await s.close();
	}
});

test("control's client refuses an answer that the key did not sign", async () => {
	const answers: Record<string, (body: string) => Record<string, string>> = {
		"/versions": () => ({}),
		"/dispatch": (body) => ({ [MAC_HEADER]: macOf("internal-key-b", "/dispatch", body) }),
		"/backfill": (body) => ({ [MAC_HEADER]: macOf(KEY, "/versions", body) }),
	};
	const server = createServer((req, res) => {
		const body = "[]";
		res.writeHead(200, { "content-type": "application/json", ...answers[req.url ?? ""]?.(body) }).end(body);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	try {
		const ports = executorPorts(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, async () => KEY);
		await assert.rejects(ports.versions(), /does not carry the key/, "no signature");
		await assert.rejects(ports.dispatch(), /does not carry the key/, "another key's signature");
		await assert.rejects(ports.backfill(), /does not carry the key/, "another route's signature");
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test("one connector whose effects read throws is recorded as not read, and the round goes on with the rest", async () => {
	const [a, b, c] = ["con_a", "con_b", "con_c"] as [ConnectorId, ConnectorId, ConnectorId];
	const asked: string[] = [];
	const got = await effectsRound([a, b, c], async (id) => {
		asked.push(id);
		if (id === b) throw new Error("graph answered 503");
		return id === c ? { ok: false, reason: "blocked" } : { ok: true, effects: 2 };
	});
	assert.deepEqual(asked, [a, b, c]);
	assert.deepEqual(got, [
		{ connector: a, ok: true, effects: 2 },
		{ connector: b, ok: false, reason: "graph answered 503" },
		{ connector: c, ok: false, reason: "blocked" },
	]);
});
