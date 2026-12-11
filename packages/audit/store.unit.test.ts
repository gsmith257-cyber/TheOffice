// The fake audit store refuses what Azure's locked immutability policies refuse (docs/spec/17-audit-and-transcripts.md#
// where-the-records-live): an overwrite, a delete before retention or under a legal hold, and deleting the account.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

// A Blob service that answers as Microsoft Learn documents it (read 11 December 2026): List Blobs returns <LegalHold>
// only when `include` names legalhold, and Delete Blob of a held blob is 409 BlobImmutableDueToLegalHold. `deleteAs`
// answers every other delete with that status and error code.
function fakeBlobService(deleteAs?: [number, string]) {
	const blobs = new Map<string, { hold: boolean }>();
	const lists: string[] = [];
	const answer = (status: number, body = "") => ({ status, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(Buffer.from(body)).buffer });
	const f: Fetch = async (url, init) => {
		const u = new URL(url);
		const key = u.pathname.slice(1);
		if (init.method === "PUT" && u.searchParams.get("comp") === "legalhold") {
			const b = blobs.get(key);
			if (!b) return answer(404);
			b.hold = init.headers["x-ms-legal-hold"] === "true";
			return answer(200);
		}
		if (init.method === "PUT") {
			if (blobs.has(key)) return answer(412);
			blobs.set(key, { hold: false });
			return answer(201);
		}
		if (init.method === "GET" && u.searchParams.get("comp") === "list") {
			lists.push(u.search);
			const include = (u.searchParams.get("include") ?? "").split(",");
			const container = key;
			const xml = [...blobs]
				.filter(([k]) => k.startsWith(`${container}/${u.searchParams.get("prefix") ?? ""}`))
				.map(([k, b]) => `<Blob><Name>${k.slice(container.length + 1)}</Name><Properties><Creation-Time>Mon, 02 Nov 2026 00:00:00 GMT</Creation-Time>${include.includes("legalhold") ? `<LegalHold>${b.hold}</LegalHold>` : ""}</Properties></Blob>`)
				.join("");
			return answer(200, `<EnumerationResults><Blobs>${xml}</Blobs><NextMarker /></EnumerationResults>`);
		}
		if (init.method === "DELETE") {
			const b = blobs.get(key);
			if (!b) return answer(404, "<Error><Code>BlobNotFound</Code></Error>");
			if (b.hold) return answer(409, "<Error><Code>BlobImmutableDueToLegalHold</Code></Error>");
			if (deleteAs) return answer(deleteAs[0], `<Error><Code>${deleteAs[1]}</Code></Error>`);
			blobs.delete(key);
			return answer(202);
		}
		return answer(400);
	};
	return { store: azureStore(f, { audit: "https://audit.example", transcripts: "https://transcripts.example" }, async () => "token"), lists };
}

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
	const forbidden = fakeBlobService([403, "AuthorizationPermissionMismatch"]).store;
	await forbidden.create("runs", "transcripts/run_A.jsonl", Buffer.from("t"));
	await assert.rejects(forbidden.remove("runs", "transcripts/run_A.jsonl"), (e) => !(e instanceof Refused) && /403/.test((e as Error).message));
	const retained = fakeBlobService([409, "BlobImmutableDueToPolicy"]).store;
	await retained.create("general", "segments/general/000000000001-000000000005.json", Buffer.from("s"));
	await refused(retained.remove("general", "segments/general/000000000001-000000000005.json"), "retained");
});
