// The Send seam's provider.called row (build plan PR-17, G-70): `direct` records each call before it sends it, sends
// nothing whose record failed, and under an owner stop neither records nor sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Disallowed, requestDigest } from "../connector.ts";
import { COMPUTE, direct, OwnerStopped } from "./send.ts";

const PARAMS = { subscription: "00000000-0000-4000-8000-00000000000a", group: "rg-office-tools", vm: "vm-gitlab" };
const start = { operation: "vm.start", params: PARAMS, query: {}, body: null, key: null };

function seam(o: { stopped?: boolean; recordFails?: boolean } = {}) {
	const log: string[] = [];
	const send = direct(
		COMPUTE,
		{
			send: async (r) => {
				log.push(`sent ${requestDigest(r)}`);
				return {};
			},
		},
		{
			credential: () => "arm-token-a",
			stopped: () => o.stopped === true,
			record: async (r, c) => {
				if (o.recordFails) throw new Error("the database is unreachable");
				log.push(`recorded ${requestDigest(r)} ${c.operation}`);
			},
		},
	);
	return { send, log };
}

test("each call is recorded before it is sent, with the digest of the request that leaves", async () => {
	const s = seam();
	await s.send(start);
	assert.equal(s.log.length, 2);
	const digest = s.log[1]?.slice("sent ".length);
	assert.deepEqual(s.log, [`recorded ${digest} vm.start`, `sent ${digest}`]);
});

test("a call whose record fails is not sent", async () => {
	const s = seam({ recordFails: true });
	await assert.rejects(s.send(start), /unreachable/);
	assert.deepEqual(s.log, []);
});

test("B2: a check that refuses through a Promise leaves the call unrecorded and unsent", async () => {
	const log: string[] = [];
	const send = direct(COMPUTE, { send: async () => (log.push("sent"), {}) }, {
		credential: () => "arm-token-a",
		stopped: () => false,
		check: async () => {
			throw new Disallowed("refused once the database answered");
		},
		record: async () => void log.push("recorded"),
	});
	await assert.rejects(send(start), Disallowed);
	assert.deepEqual(log, []);
});

test("under an owner stop a call is neither recorded nor sent", async () => {
	const s = seam({ stopped: true });
	await assert.rejects(s.send(start), OwnerStopped);
	assert.deepEqual(s.log, []);
});
