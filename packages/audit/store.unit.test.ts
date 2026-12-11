// The fake audit store refuses what Azure's locked immutability policies refuse (docs/spec/17-audit-and-transcripts.md#
// where-the-records-live): an overwrite, a delete before retention or under a legal hold, and deleting the account.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileStore, Refused } from "./store.ts";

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
