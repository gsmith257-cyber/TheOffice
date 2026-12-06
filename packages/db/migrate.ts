// Apply each pending migration in packages/db/migrations in one transaction, and record it in
// schema_migration with its SHA-256. A rerun applies nothing, and an applied migration that has
// changed since is an error. Then apply grants.sql on every run, even with nothing pending: a dump
// restored without --create carries no database privileges, so PUBLIC has TEMP again until it does.
// Runs on one cluster wait for each other, since roles belong to the cluster, not to a database.
//
// The URL's user needs no superuser. Azure Database for PostgreSQL Flexible Server's server admin is enough: LOGIN,
// CREATEDB and CREATEROLE, membership in azure_pg_admin, which owns the public schema, and ownership of the database.
// It needs ADMIN OPTION on office_owner and the process roles, which PostgreSQL 16 gives the role that creates them.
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

// A failure that says what happened and what to do. `node migrate.ts` prints its message alone.
class Stopped extends Error {}

const LIFT = "Run migrate again with PGOPTIONS='-c statement_timeout=0' to lift the timeout for that run only.";

// statement_timeout, which a server, database or role may set, cancels a statement with 57014 and rolls its
// transaction back. Each step runs in a transaction of its own, so the steps before it stay applied.
function run(url: string, step: string, sql: string): string {
	const r = psql(url, `\\set VERBOSITY verbose\n${sql}`);
	if (r.status === 0) return r.stdout;
	const timeout = /ERROR: {2}57014:/.test(r.stderr) ? psql(url, "show statement_timeout;").stdout.trim() : "0";
	if (timeout !== "0") throw new Stopped(`${step} ran longer than statement_timeout (${timeout}) and was rolled back; the steps before it are applied. ${LIFT} Or run it once nothing holds the tables it changes.`);
	throw new Error(r.stderr.trim());
}

// One run at a time per cluster. Two runs at once, even on two databases, update the same pg_authid rows and one fails
// with "tuple concurrently updated", and two on one database apply a migration twice. An advisory lock belongs to one
// database, so every run takes the same one in the server's `postgres` database, which initdb and Flexible Server both
// create; a role that is not a superuser may not lock pg_authid. The lock's session holds it outside any transaction
// and turns off the idle timeout a role may set. A server that still ends that session only ends the lock early: each
// migration commits on its own, so the run goes on.
export async function migrate(url: string): Promise<string[]> {
	// A libpq URI may have no host (a socket in ?host=), which WHATWG URL refuses, so swap the database by pattern.
	const m = /^([a-z]+:\/\/[^/?]*)(?:\/([^?]*))?(.*)$/s.exec(url);
	if (!m) throw new Error("the database URL must be a postgresql:// URL");
	const [, server, db = "", query] = m;
	const lock = new pg.Client({ connectionString: `${server}/postgres${query}`, application_name: `migrate ${decodeURIComponent(db)}` });
	lock.on("error", (e) => console.error(`migrate: the lock's session ended: ${e.message}`));
	await lock.connect();
	try {
		await lock.query("set idle_session_timeout = 0");
		try {
			await lock.query("select pg_advisory_lock(hashtext('theoffice migrate'))");
		} catch (e) {
			if ((e as { code?: string }).code !== "57014") throw e;
			const timeout = (await lock.query("show statement_timeout")).rows[0].statement_timeout;
			throw new Stopped(`waited longer than statement_timeout (${timeout}) for another migrate run on this server, and applied nothing. ${LIFT} Or run it once the other run ends.`);
		}
		return apply(url);
	} finally {
		await lock.end();
	}
}

// A role that is not a superuser acts as office_owner, which owns the schema, through a membership it gives itself for
// the run with its ADMIN OPTION, and takes back at the end: it creates the role first when the cluster has none.
const ENTER = `do $$ begin
	if not exists (select from pg_roles where rolname = 'office_owner') then create role office_owner nologin noinherit; end if;
	if not (select rolsuper from pg_roles where rolname = current_user) then execute format('grant office_owner to %I with inherit true, set true', current_user); end if;
end $$;`;
const LEAVE = `do $$ begin
	if not (select rolsuper from pg_roles where rolname = current_user) then execute format('revoke office_owner from %I', current_user); end if;
end $$;`;

function apply(url: string): string[] {
	run(url, "the run's start", ENTER);
	try {
		run(url, "schema_migration", "create table if not exists schema_migration (version text primary key, sha256 text not null, applied_at timestamptz not null default now());");
		const applied = new Map(run(url, "schema_migration", "select version, sha256 from schema_migration;").split("\n").filter(Boolean).map((l) => l.split("|") as [string, string]));
		const done: string[] = [];
		for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
			const version = file.slice(0, -4);
			const sql = readFileSync(join(dir, file), "utf8");
			const sha = createHash("sha256").update(sql).digest("hex");
			const was = applied.get(version);
			if (was === sha) continue;
			if (was) throw new Error(`${file} changed after it was applied`);
			run(url, file, `begin;\n${sql}\nreset role;\ninsert into schema_migration (version, sha256) values ('${version}', '${sha}');\ncommit;\n`);
			done.push(version);
		}
		run(url, "grants.sql", `begin;\n${readFileSync(join(dir, "../grants.sql"), "utf8")}\ncommit;\n`);
		return done;
	} finally {
		run(url, "the run's end", LEAVE);
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const done = await migrate(process.env.DATABASE_URL ?? DEFAULT_URL);
		console.log(done.length ? `applied ${done.join(", ")}` : "up to date");
	} catch (e) {
		if (!(e instanceof Stopped)) throw e;
		console.error(`migrate: ${e.message}`);
		process.exit(1);
	}
}
