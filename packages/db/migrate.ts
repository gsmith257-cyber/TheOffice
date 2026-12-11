// Apply each pending migration in packages/db/migrations in one transaction, and record it in
// schema_migration with its SHA-256. A rerun applies nothing, and an applied migration that has
// changed since is an error. Then apply grants.sql on every run, even with nothing pending: a dump
// restored without --create carries no database privileges, so PUBLIC has TEMP again until it does.
// Runs on one cluster wait for each other, since roles belong to the cluster, not to a database.
//
// The URL's user needs no superuser. Azure Database for PostgreSQL Flexible Server's server admin is enough: LOGIN,
// CREATEDB and CREATEROLE, membership in azure_pg_admin, which owns the public schema, and ownership of the database.
// It needs ADMIN OPTION on office_owner and the process roles, which PostgreSQL 16 gives the role that creates them. A
// superuser's run takes it back, as it takes back every role's but its own.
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

// maxBuffer: the grant matrix test reads every cell of every table as JSON, which passed spawnSync's 1 MiB default once
// the batch's lanes together held 99 tables.
export function psql(url: string, sql: string): Result {
	const r = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", url], { input: sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (r.error) throw r.error;
	return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

// A failure that says what happened and what to do. `node migrate.ts` prints its message alone.
class Stopped extends Error {}

// 0001 and 0002 changed after main applied them at 79dda82: a role that is not a superuser may not name nosuperuser,
// noreplication or nobypassrls, so they now name them only to take one away. grants.sql, which every run applies, leaves
// the same roles and memberships after either version, so a database that recorded main's checksum counts the
// migration as applied while the file is still the version that replaced it: [main's checksum, this version's]. Any
// other change to an applied migration is an error (docs/spec/02-architecture.md).
const EARLIER: Record<string, [string, string]> = {
	"0001_schema": ["d17cfffc338afb47d814accb8c7a3b2b1153f6d87cf35e534ceca0e3c5b3fc3d", "f1d60d3fa28ac3cbd87fd479d7abd675bcf8d81ac3e5094d356907d1d9da41e4"],
	"0002_grants": ["7149dac0c587136aa54b6582ddbee2b0f4afb4482b28eb010f58fa902487b33b", "b28083ef2c1c6d28a2d45aa22bce22dddc49e4c030efd151dc5070672c4c81de"],
};

// The server cancels a statement, and rolls its transaction back, for statement_timeout or an operator's
// pg_cancel_backend, both 57014, or for lock_timeout, 55P03. Only its message tells them apart. A server, database or
// role may set either timeout. A server that writes its messages in another language gives its own error instead.
const TIMEOUTS = new Map([
	["canceling statement due to statement timeout", "statement_timeout"],
	["canceling statement due to lock timeout", "lock_timeout"],
]);
const OPERATOR = "canceling statement due to user request";
const lift = (setting: string) => `Run migrate again with PGOPTIONS='-c ${setting}=0' to lift the timeout for that run only.`;

// Each step runs in a transaction of its own, so the steps before a cancelled one stay applied.
function run(url: string, step: string, sql: string): Result {
	const r = psql(url, `\\set VERBOSITY verbose\n${sql}`);
	if (r.status === 0) return r;
	if (/FATAL: {2}57P01: /.test(r.stderr)) throw new Stopped(`${step} was rolled back when the server ended its session, for an operator's pg_terminate_backend or a shutdown; the steps before it are applied. Run migrate again once the server is up.`);
	// Only the grantor, or a role with its privileges, may revoke a grant. For a superuser's grant that is a superuser,
	// which on Flexible Server only Microsoft is, so the message names the grant and where to see it, not a role to run as.
	const grantor = /ERROR: {2}42501: permission denied to revoke privileges granted by role "(.*)"/.exec(r.stderr)?.[1];
	const revoke = /CONTEXT: {2}SQL statement "(revoke .*)"/.exec(r.stderr)?.[1];
	if (grantor && revoke) throw new Stopped(`${step} cannot take back a grant that ${grantor} made: ${revoke}; Only ${grantor}, or a role with its privileges, may take it back. See its grants in pg_auth_members: select roleid::regrole, member::regrole, admin_option from pg_auth_members where grantor = (select oid from pg_roles where rolname = '${grantor}'); Migrate again once it is gone.`);
	const message = /ERROR: {2}(?:57014|55P03): (.*)/.exec(r.stderr)?.[1] ?? "";
	if (message === OPERATOR) throw new Stopped(`${step} was cancelled by an operator and rolled back; the steps before it are applied. Run migrate again when you are ready.`);
	const setting = TIMEOUTS.get(message);
	if (!setting) throw new Error(r.stderr.trim());
	const value = psql(url, `show ${setting};`).stdout.trim();
	const how = setting === "lock_timeout" ? `waited longer than lock_timeout (${value}) for a lock` : `ran longer than statement_timeout (${value})`;
	throw new Stopped(`${step} ${how} and was rolled back; the steps before it are applied. ${lift(setting)} Or run it once nothing holds the tables it changes.`);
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
	try {
		await lock.connect();
	} catch (e) {
		const code = (e as { code?: string }).code;
		if (code === "3D000") throw new Stopped("the server has no postgres database, where migrate takes its run lock. Create it: create database postgres;");
		if (code === "42501") throw new Stopped(`${lock.user} may not connect to the server's postgres database, where migrate takes its run lock. Grant it: grant connect on database postgres to ${lock.user};`);
		throw e;
	}
	try {
		await lock.query("set idle_session_timeout = 0");
		try {
			await lock.query("select pg_advisory_lock(hashtext('theoffice migrate'))");
		} catch (e) {
			const message = (e as Error).message;
			if (message === OPERATOR) throw new Stopped("was cancelled by an operator while it waited for another migrate run on this server, and applied nothing.");
			const setting = TIMEOUTS.get(message);
			if (!setting) throw e;
			const value = (await lock.query(`show ${setting}`)).rows[0][setting];
			throw new Stopped(`waited longer than ${setting} (${value}) for another migrate run on this server, and applied nothing. ${lift(setting)} Or run it once the other run ends.`);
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
	let done: string[];
	try {
		done = pending(url);
	} catch (e) {
		try {
			run(url, "the run's end", LEAVE);
		} catch (end) {
			// The run's own failure first, then the end's on a line of its own.
			const both = `${(e as Error).message}\nThe run's end failed too, so the migrating role may stay a member of office_owner until a later run ends: ${(end as Error).message}`;
			throw e instanceof Stopped ? new Stopped(both) : new Error(both, { cause: e });
		}
		throw e;
	}
	run(url, "the run's end", LEAVE);
	return done;
}

function pending(url: string): string[] {
	run(url, "schema_migration", "create table if not exists schema_migration (version text primary key, sha256 text not null, applied_at timestamptz not null default now());");
	const applied = new Map(run(url, "schema_migration", "select version, sha256 from schema_migration;").stdout.split("\n").filter(Boolean).map((l) => l.split("|") as [string, string]));
	const done: string[] = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
		const version = file.slice(0, -4);
		const sql = readFileSync(join(dir, file), "utf8");
		const sha = createHash("sha256").update(sql).digest("hex");
		const was = applied.get(version);
		const [then, now] = EARLIER[version] ?? [];
		if (was === sha || (was === then && sha === now)) continue;
		if (was) throw new Error(`${file} changed after it was applied`);
		run(url, file, `begin;\n${sql}\nreset role;\ninsert into schema_migration (version, sha256) values ('${version}', '${sha}');\ncommit;\n`);
		done.push(version);
	}
	const grants = run(url, "grants.sql", `begin;\n${readFileSync(join(dir, "../grants.sql"), "utf8")}\ncommit;\n`);
	for (const [, took] of grants.stderr.matchAll(/NOTICE: {2}00000: (took back .*)/g)) console.log(`migrate: ${took}`);
	return done;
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
