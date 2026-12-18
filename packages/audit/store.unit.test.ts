// The fake audit store refuses what Azure's locked immutability policies refuse (docs/spec/17-audit-and-transcripts.md#
// where-the-records-live): an overwrite, a delete before retention or under a legal hold, and deleting the account.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeBlobService } from "./blob-service.fake.ts";
import { azureStore, type Fetch, fileStore, Refused } from "./store.ts";

const refused = async (p: Promise<unknown>, code: string) => assert.rejects(p, (e) => e instanceof Refused && e.code === code);

test("a blob is created once, deleted only after its container's retention, never under a legal hold, and the account stays while any is protected", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-store-"));
	let now = new Date("2026-12-01T00:00:00Z");
	const store = fileStore(dir, { accounting: 2557, general: 365, "insights-activity-logs": 365, runs: 30 }, () => now);
	try {
		await store.create("general", "segments/general/000000000001-000000000005.json", Buffer.from("a"));
		await refused(store.create("general", "segments/general/000000000001-000000000005.json", Buffer.from("b")), "exists");
		assert.equal((await store.get("general", "segments/general/000000000001-000000000005.json"))?.toString(), "a", "the overwrite changed nothing");
		await refused(store.remove("general", "segments/general/000000000001-000000000005.json"), "retained");
		await store.create("runs", "transcripts/run_A.jsonl", Buffer.from("t"));
		now = new Date("2026-12-11T00:00:00Z");
		await refused(store.remove("runs", "transcripts/run_A.jsonl"), "retained");
		await store.legalHold("runs", "transcripts/run_A.jsonl", true);
		now = new Date("2027-02-01T00:00:00Z");
		await refused(store.remove("runs", "transcripts/run_A.jsonl"), "held");
		await refused(store.deleteAccount(), "retained");
		await store.legalHold("runs", "transcripts/run_A.jsonl", false);
		await store.remove("runs", "transcripts/run_A.jsonl");
		assert.equal(await store.get("runs", "transcripts/run_A.jsonl"), null);
		await refused(store.deleteAccount(), "retained");
		assert.deepEqual((await store.list("general", "segments/")).map((b) => b.name), ["segments/general/000000000001-000000000005.json"]);
		now = new Date("2028-01-01T00:00:00Z");
		await store.deleteAccount();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("azureStore lists each blob's legal hold, so a hold the job set is seen and a released one is seen to go", async () => {
	const { store, lists } = fakeBlobService();
	await store.create("runs", "transcripts/run_A.jsonl", Buffer.from("t"));
	await store.legalHold("runs", "transcripts/run_A.jsonl", true);
	assert.deepEqual((await store.list("runs", "transcripts/")).map((b) => [b.name, b.legal_hold]), [["transcripts/run_A.jsonl", true]]);
	await refused(store.remove("runs", "transcripts/run_A.jsonl"), "held");
	await store.legalHold("runs", "transcripts/run_A.jsonl", false);
	assert.deepEqual((await store.list("runs", "transcripts/")).map((b) => b.legal_hold), [false]);
	assert.ok(lists.every((q) => new URLSearchParams(q).get("include")?.split(",").includes("legalhold")), lists.join(" "));
});

test("a transcript stays listed while any version of it is stored: a hold reaches a version a stalled remove left, and the next remove deletes it", async () => {
	const { store, versions } = fakeBlobService({ stallVersionDelete: true });
	const name = "transcripts/run_A.jsonl";
	await store.create("runs", name, Buffer.from("t"));
	await assert.rejects(store.remove("runs", name), (e) => (e as Error).name === "TimeoutError");
	assert.deepEqual(versions("runs", name).map((v) => v.current), [false], "the stalled remove left the previous version");
	assert.deepEqual((await store.list("runs", "transcripts/")).map((b) => [b.name, b.legal_hold]), [[name, false]]);
	await store.legalHold("runs", name, true);
	assert.deepEqual((await store.list("runs", "transcripts/")).map((b) => b.legal_hold), [true]);
	await refused(store.remove("runs", name), "held");
	await store.legalHold("runs", name, false);
	await store.remove("runs", name);
	assert.deepEqual(versions("runs", name), []);
	assert.deepEqual(await store.list("runs", "transcripts/"), []);
	await refused(store.remove("runs", name), "missing");
});

test("an azureStore call that the service never answers ends at its timeout", async () => {
	// A request in flight holds the event loop open, as its socket would; AbortSignal.timeout's own timer does not.
	const stalled: Fetch = (_url, init) =>
		new Promise((_, reject) => {
			init.signal.addEventListener("abort", () => {
				clearInterval(socket);
				reject(init.signal.reason);
			});
			const socket = setInterval(() => {}, 1_000);
		});
	const store = azureStore(stalled, { audit: "https://audit.example", transcripts: "https://transcripts.example" }, async () => "token", 50);
	const t0 = Date.now();
	await assert.rejects(store.list("runs", "transcripts/"), (e) => (e as Error).name === "TimeoutError");
	await assert.rejects(store.remove("runs", "transcripts/run_A.jsonl"), (e) => (e as Error).name === "TimeoutError");
	assert.ok(Date.now() - t0 < 5_000);
});

test("azureStore reads a 403 as an error, not as a retention, and a policy's 409 as one", async () => {
	const forbidden = fakeBlobService({ deleteAs: [403, "AuthorizationPermissionMismatch"] }).store;
	await forbidden.create("runs", "transcripts/run_A.jsonl", Buffer.from("t"));
	await assert.rejects(forbidden.remove("runs", "transcripts/run_A.jsonl"), (e) => !(e instanceof Refused) && /403/.test((e as Error).message));
	const retained = fakeBlobService({ deleteAs: [409, "BlobImmutableDueToPolicy"] }).store;
	await retained.create("general", "segments/general/000000000001-000000000005.json", Buffer.from("s"));
	await refused(retained.remove("general", "segments/general/000000000001-000000000005.json"), "retained");
});
