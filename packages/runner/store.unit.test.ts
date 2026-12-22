// Where the deployed runner keeps each session's record (docs/spec/17-audit-and-transcripts.md#agent-transcripts, L136).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { transcriptStore } from "./main.ts";

const RUN = "run_00000000000000000000000001";

test("L136: a setup that names the transcripts account sends each session's record to its `runs` container once, with the runner's own identity, and a directory stays a directory", async () => {
	const blobs = new Map<string, string>();
	const f = (async (url: string, init: { method?: string; headers: Record<string, string>; body?: Buffer }) => {
		if (url.startsWith("http://identity/")) {
			const q = new URL(url).searchParams;
			assert.deepEqual([q.get("resource"), q.get("client_id"), init.headers["x-identity-header"]], ["https://storage.azure.com/", "runner-client", "header-a"]);
			return new Response(JSON.stringify({ access_token: "tok-a" }));
		}
		assert.deepEqual([init.method, init.headers.authorization, init.headers["if-none-match"]], ["PUT", "Bearer tok-a", "*"], "a create that never overwrites");
		if (blobs.has(url)) return new Response("", { status: 412 });
		blobs.set(url, String(init.body));
		return new Response("", { status: 201 });
	}) as unknown as typeof fetch;
	const store = await transcriptStore("https://transcripts.example/", { IDENTITY_ENDPOINT: "http://identity/token", IDENTITY_HEADER: "header-a", AZURE_CLIENT_ID: "runner-client" }, f);
	const w = await store.open(RUN);
	await w.write("one\n");
	await w.write("two\n");
	assert.equal((await w.finish()).bytes, 8);
	assert.deepEqual([...blobs], [[`https://transcripts.example/runs/transcripts/${RUN}.jsonl`, "one\ntwo\n"]]);
	const again = await store.open(RUN);
	await again.write("three\n");
	await assert.rejects(again.finish(), /exists/, "a run's record is written once, and the second run fails");

	const dir = mkdtempSync(join(tmpdir(), "transcripts-"));
	try {
		const local = await (await transcriptStore(dir, {})).open(RUN);
		await local.write("x");
		await local.finish();
		assert.ok(existsSync(join(dir, `${RUN}.jsonl`)));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
