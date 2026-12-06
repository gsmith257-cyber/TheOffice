// Apply each pending migration in packages/db/migrations in one transaction, and record it in
// schema_migration with its SHA-256. A rerun applies nothing, and an applied migration that has
// changed since is an error. Then apply grants.sql on every run, even with nothing pending: a dump
// restored without --create carries no database privileges, so PUBLIC has TEMP again until it does.
// Runs on one cluster wait for each other, since roles belong to the cluster, not to a database.
//   DATABASE_URL=postgresql://... node packages/db/migrate.ts
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const DEFAULT_URL = "postgresql://postgres@localhost:5432/office";
const dir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

export type Result = { status: number; stdout: string; stderr: string };

export function psql(url: string, sql: string): Result {
	const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", url], { input: sql, encoding: "utf8" });
	if (r.error) throw r.error;
	return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function run(url: string, sql: string): string {
	const r = psql(url, sql);
	if (r.status !== 0) throw new Error(r.stderr.trim());
	return r.stdout;
}

// One run at a time per cluster. Two runs at once, even on two databases, update the same pg_authid rows and one fails
// with "tuple concurrently updated", and two on one database apply a migration twice. An advisory lock is per
// database, so the run holds this self-conflicting lock on the shared role catalog in a transaction of its own until
// it ends. It does not conflict with the row locks an alter role or a login takes. The session sits idle in that
// transaction while psql applies the migrations, so it turns off the idle timeout a database may set, and a server
// that still ends it only ends the lock early: each migration commits on its own, so the run goes on.
export async function migrate(url: string): Promise<string[]> {
	const lock = new pg.Client({ connectionString: url });
	lock.on("error", (e) => console.error(`migrate: the lock's session ended: ${e.message}`));
	await lock.connect();
	try {
		await lock.query("set idle_in_transaction_session_timeout = 0");
		await lock.query("begin");
		await lock.query("lock table pg_catalog.pg_authid in share update exclusive mode");
		return apply(url);
	} finally {
		await lock.end();
	}
}

function apply(url: string): string[] {
	run(url, "create table if not exists schema_migration (version text primary key, sha256 text not null, applied_at timestamptz not null default now());");
	const applied = new Map(run(url, "select version, sha256 from schema_migration;").split("\n").filter(Boolean).map((l) => l.split("|") as [string, string]));
	const done: string[] = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
		const version = file.slice(0, -4);
		const sql = readFileSync(join(dir, file), "utf8");
		const sha = createHash("sha256").update(sql).digest("hex");
		const was = applied.get(version);
		if (was === sha) continue;
		if (was) throw new Error(`${file} changed after it was applied`);
		run(url, `begin;\n${sql}\nreset role;\ninsert into schema_migration (version, sha256) values ('${version}', '${sha}');\ncommit;\n`);
		done.push(version);
	}
	run(url, `begin;\n${readFileSync(join(dir, "../grants.sql"), "utf8")}\ncommit;\n`);
	return done;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const done = await migrate(process.env.DATABASE_URL ?? DEFAULT_URL);
	console.log(done.length ? `applied ${done.join(", ")}` : "up to date");
}
