// The audit job's entry choices: its store by environment, and its clock from the rehearsal's offset file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clockOf, storeFor } from "./job.ts";
import { Refused } from "./store.ts";

const RETENTION = { accounting_retention_days: 2557, general_retention_days: 365, transcript_retention_days: 30 };

test("outside production the trail is a file store that refuses an overwrite, and production keeps the Azure store", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-store-"));
	const store = storeFor({ OFFICE_ENV: "development", AUDIT_STORE_DIR: dir }, RETENTION, () => new Date());
	await store.create("general", "segments/general/a.json", Buffer.from("{}"));
	await assert.rejects(store.create("general", "segments/general/a.json", Buffer.from("{}")), (e) => e instanceof Refused && e.code === "exists");
	assert.throws(() => storeFor({ OFFICE_ENV: "development" }, RETENTION, () => new Date()), /AUDIT_STORE_DIR/);
	assert.throws(() => storeFor({ OFFICE_ENV: "staging", AUDIT_STORE_DIR: dir }, RETENTION, () => new Date()), /production or development/);
	// The Azure store makes no call until it is used, so choosing it needs no account.
	for (const env of [{ OFFICE_ENV: "production", AUDIT_STORE_DIR: dir }, {}]) {
		let called = "";
		const real = globalThis.fetch;
		globalThis.fetch = (async (url: string) => {
			called = String(url);
			throw new Error("no network in this test");
		}) as typeof fetch;
		try {
			await assert.rejects(storeFor(env, RETENTION, () => new Date()).get("general", "segments/general/a.json"));
		} finally {
			globalThis.fetch = real;
		}
		assert.ok(!called.startsWith(dir), `production never reads the file store, got ${called}`);
	}
});

test("the job's clock runs the offset file's seconds ahead of the wall", () => {
	const file = join(mkdtempSync(join(tmpdir(), "audit-clock-")), "offset");
	writeFileSync(file, "+86400s\n");
	const ahead = clockOf({ OFFICE_CLOCK_FILE: file })().getTime() - Date.now();
	assert.ok(ahead > 86_399_000 && ahead <= 86_400_000, `ahead by ${ahead} ms`);
	assert.ok(Math.abs(clockOf({})().getTime() - Date.now()) < 1000);
	writeFileSync(file, "tomorrow");
	assert.throws(() => clockOf({ OFFICE_CLOCK_FILE: file })(), /not an offset/);
});

// The job as its Container Apps job starts it, with only `env`: its exit code and what it prints.
function start(env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
	const job = new URL("./job.ts", import.meta.url).pathname;
	const r = spawnSync(process.execPath, [job, "segments"], { env, encoding: "utf8", timeout: 30_000 });
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("the job refuses to start, naming every variable it needs that is unset, before it connects anywhere", () => {
	const production = ["AUDIT_ENTITY", "AUDIT_ACCOUNT_URL", "TRANSCRIPTS_ACCOUNT_URL", "AZURE_CLIENT_ID", "IDENTITY_ENDPOINT", "IDENTITY_HEADER"];
	assert.deepEqual(start({}), { status: 2, stdout: "", stderr: `audit: unset: DATABASE_URL, ${production.join(", ")}\n` });
	// With everything else set, a missing DATABASE_URL is refused, rather than pg's default of localhost:5432.
	const set = (names: string[]) => Object.fromEntries(names.map((n) => [n, `https://${n.toLowerCase()}.example.com`]));
	assert.deepEqual(start(set(production)), { status: 2, stdout: "", stderr: "audit: unset: DATABASE_URL\n" });
	const development = { OFFICE_ENV: "development", AUDIT_ENTITY: "ent_a", AUDIT_STORE_DIR: mkdtempSync(join(tmpdir(), "audit-store-")) };
	assert.deepEqual(start(development), { status: 2, stdout: "", stderr: "audit: unset: DATABASE_URL\n" });
	assert.deepEqual(start({ OFFICE_ENV: "development" }), { status: 2, stdout: "", stderr: "audit: unset: DATABASE_URL, AUDIT_ENTITY, AUDIT_STORE_DIR\n" });
});
