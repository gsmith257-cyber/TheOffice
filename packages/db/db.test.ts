// Database tests for schema v1 (gates G-21 and G-68). They need a Postgres 16 server:
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/db/db.test.ts
// The URL's user must be a superuser: the tests act as each role, and they create a role that stands in for
// Azure Database for PostgreSQL Flexible Server's admin, which is not one. Each run creates scratch databases and
// drops them. Each test fails after 30 s (db-test.ts).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, test } from "./db-test.ts";
import { append, chainFor, GENESIS, hashOf, type Event } from "../../spec/audit/chain.ts";
import { accountingTypes, inserterOf, matrix, parseGrant, PRIVILEGES, schemaColumns } from "./grants.ts";
import { DEFAULT_URL, migrate, psql, type Result } from "./migrate.ts";

const admin = process.env.DATABASE_URL ?? DEFAULT_URL;
const name = `office_test_${process.pid}`;
const at = (db: string) => Object.assign(new URL(admin), { pathname: `/${db}` }).toString();
const url = at(name);

const OWNER = "set role office_owner;";
const as = (role: string) => `set session authorization ${role};`;
const sql = (body: string, prefix = "") => psql(url, `\\set VERBOSITY verbose\n${prefix}\n${body}`);
const ok = (r: Result) => assert.equal(r.status, 0, r.stderr);
const refused = (r: Result, code: string, message: RegExp) => {
	assert.notEqual(r.status, 0, `expected ${code}, but it succeeded`);
	assert.match(r.stderr, new RegExp(`ERROR:  ${code}: `), r.stderr);
	assert.match(r.stderr, message, r.stderr);
};
const sqlAsync = (body: string, prefix = "") =>
	new Promise<Result>((resolve) => {
		const p = spawn("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", url]);
		let stdout = "";
		let stderr = "";
		p.stdout.on("data", (d) => (stdout += d));
		p.stderr.on("data", (d) => (stderr += d));
		p.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
		p.stdin.end(`\\set VERBOSITY verbose\n${prefix}\n${body}`);
	});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = <T>(r: Result): T => (ok(r), JSON.parse(r.stdout));
// Flexible Server's server admin has LOGIN, NOSUPERUSER, INHERIT, CREATEDB and CREATEROLE and is a member of
// azure_pg_admin, which owns each database's public schema (Microsoft Learn: "Manage users in Azure Database for
// PostgreSQL flexible server" and "Access management in Azure Database for PostgreSQL flexible server", read
// 2026-12-06). FLEX stands in for it. The admin that creates the office roles gets ADMIN OPTION on each, as PostgreSQL
// 16 gives a role's creator. They exist on this cluster already, so FLEX gets that grant from the superuser before each
// database it migrates: a superuser's migrate run takes it back, as it takes back every role's but its own.
const FLEX = `office_flex_${process.pid}`;
const flex = (db: string) => Object.assign(new URL(at(db)), { username: FLEX }).toString();
const flexDb = (db: string) => {
	ok(psql(admin, `grant office_owner, ${matrix.roles.join(", ")} to ${FLEX} with admin option, inherit false, set false;`));
	ok(psql(flex("postgres"), `create database ${db};`));
	ok(psql(at(db), "alter schema public owner to azure_pg_admin;"));
};
// A migrate run in its own process, as `node migrate.ts` runs it, from this package or from a copy of it.
const migrateProcess = (db: string, o: { user?: string; env?: Record<string, string>; from?: string } = {}) =>
	new Promise<Result>((resolve) => {
		const target = o.user ? Object.assign(new URL(at(db)), { username: o.user }).toString() : at(db);
		const p = spawn(process.execPath, [o.from ? join(o.from, "migrate.ts") : new URL("migrate.ts", import.meta.url).pathname], { env: { ...process.env, ...o.env, DATABASE_URL: target } });
		let stdout = "";
		let stderr = "";
		p.stdout.on("data", (d) => (stdout += d));
		p.stderr.on("data", (d) => (stderr += d));
		p.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
	});

const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, "0")}`;
const E = id("ent", 1), B = id("biz", 1), P = id("pol", 1), REQUESTER = id("role", 1), APPROVER = id("role", 2), REQ = id("req", 1);
const DIGEST = "a".repeat(64);
let next = 100;
const evt = () => id("evt", next++);
const appendSql = (type: string, extra = "", field = "chain", payload = '{"n": 1}') => `select (append_event('${evt()}', '${type}', '${E}', '${B}', '${P}', '${payload}'${extra})).${field};`;
const B2 = id("biz", 2), OTHER_REQ = id("req", 3);
const migrations = readdirSync(new URL("migrations", import.meta.url)).filter((f) => f.endsWith(".sql")).length;

before(async () => {
	ok(psql(admin, `create database ${name};`));
	await migrate(url);
	ok(psql(admin, `
		do $$ begin if not exists (select from pg_roles where rolname = 'azure_pg_admin') then create role azure_pg_admin nologin; end if; end $$;
		create role ${FLEX} login nosuperuser inherit createdb createrole noreplication nobypassrls in role azure_pg_admin;`));
});
after(() => {
	psql(admin, `drop database if exists ${name} with (force);`);
	psql(admin, `drop role if exists ${FLEX};`);
});

let seeded = false;
function seed() {
	if (seeded) return;
	ok(sql(`
		insert into entity values ('${E}', 'Launch LLC');
		insert into business (id, entity, name) values ('${B}', '${E}', 'A'), ('${B2}', '${E}', 'B');
		insert into policy_version values ('${P}', '${E}', 1, '{}', 'sig');
		insert into role values ('${REQUESTER}', '${B}', 'gm'), ('${APPROVER}', null, 'ceo'), ('${id("role", 3)}', '${B2}', 'gm');
		insert into task_type values ('${id("tty", 1)}', 'buy', 'manual');
		insert into task (id, business, task_type, owner_role, deadline) values ('${id("task", 1)}', '${B}', '${id("tty", 1)}', '${REQUESTER}', now()), ('${id("task", 2)}', '${B2}', '${id("tty", 1)}', '${REQUESTER}', now());
		insert into action_request (id, task, requester, digest, action) values ('${REQ}', '${id("task", 1)}', '${REQUESTER}', '${DIGEST}', '{"kind": "refund"}'), ('${id("req", 2)}', '${id("task", 1)}', '${REQUESTER}', '${DIGEST}', '{"kind": "mail.send"}'), ('${OTHER_REQ}', '${id("task", 2)}', '${id("role", 3)}', '${DIGEST}', '{"kind": "refund"}');
		insert into approval_hop values ('${REQ}', 1, '{ceo}', 'routed');
	`));
	seeded = true;
}

test("the migration gives an empty schema, and a rerun applies nothing", async () => {
	const r = sql(`select string_agg(relname || '=' || n, ',' order by relname) from (
		select relname, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I', relname), false, true, '')))[1]::text::int as n
		from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r') t where n > 0;`);
	ok(r);
	assert.equal(r.stdout.trim(), `account=16,action_kind=21,capability_operation=20,chain_head=2,event_type=${inserterOf.size},fan_out_limit=1,owner_capital_default=2,schema_migration=${migrations},tool_operation=34,write_freeze=1`);
	assert.deepEqual(await migrate(url), []);
	assert.equal(sql("select r.rolcanlogin from pg_tables t join pg_roles r on r.rolname = t.tableowner where t.tablename = 'event';").stdout.trim(), "f");
});

// Roles belong to the cluster, so two migrate runs on two of its databases update the same pg_authid rows. Runner A
// waits in 0001 on a table a test transaction holds, after its own alter role; runners B, on another new database,
// and C, on A's database, start then. Without a lock for the whole run, B's alter role waits for A and then fails
// with "tuple concurrently updated", and C applies 0001 a second time.
test("migrate runs started together on one cluster, on two databases and on one, all succeed, as Flexible Server's admin", async () => {
	const dbs = [`${name}_a`, `${name}_b`];
	for (const d of dbs) flexDb(d);
	const waiting = async (db: string, n: number) => {
		for (let i = 0; i < 300; i++) {
			if (Number(psql(admin, `select count(*) from pg_stat_activity where (datname = '${db}' or application_name = 'migrate ${db}') and wait_event_type = 'Lock';`).stdout) >= n) return;
			await wait(50);
		}
		assert.fail(`no migrate run waits on ${db}`);
	};
	const blocker = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", at(dbs[0] as string)]);
	const runs: Promise<Result>[] = [];
	const start = (db: string) => runs.push(migrateProcess(db, { user: FLEX }));
	try {
		blocker.stdin.write("begin;\ncreate table public.entity (id int);\n\\echo held\n");
		await new Promise((resolve) => blocker.stdout.once("data", resolve));
		start(dbs[0] as string);
		await waiting(dbs[0] as string, 1);
		start(dbs[1] as string);
		await waiting(dbs[1] as string, 1);
		start(dbs[0] as string);
		await waiting(dbs[0] as string, 2);
		blocker.stdin.end("rollback;\n");
		const results = await Promise.all(runs);
		for (const r of results) ok(r);
		for (const d of dbs) assert.equal(psql(at(d), "select count(*) from schema_migration;").stdout.trim(), String(migrations), d);
	} finally {
		blocker.kill();
		await Promise.all(runs);
		psql(admin, dbs.map((d) => `drop database if exists ${d} with (force);`).join("\n"));
	}
});

// The run's lock session sits idle while psql applies the migrations, longer than these timeouts.
test("a migrate run succeeds where sessions time out when idle, in a transaction or not", async () => {
	const db = `${name}_idle`;
	ok(psql(admin, `create database ${db};`));
	try {
		const r = await migrateProcess(db, { env: { PGOPTIONS: "-c idle_session_timeout=300ms -c idle_in_transaction_session_timeout=300ms" } });
		assert.equal(r.status, 0, r.stderr);
		assert.doesNotMatch(r.stderr, /session ended/, "the lock is held for the whole run");
		assert.equal(psql(at(db), "select count(*) from schema_migration;").stdout.trim(), String(migrations));
	} finally {
		psql(admin, `drop database if exists ${db} with (force);`);
	}
});

// Ending the lock's session only ends the lock early. The run waits in 0001 on a table a test transaction holds while
// the server ends that session, and goes on once the table is free.
test("a migrate run whose lock session the server ends still applies every migration and succeeds", async () => {
	const db = `${name}_ended`;
	ok(psql(admin, `create database ${db};`));
	const blocker = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", at(db)]);
	try {
		blocker.stdin.write("begin;\ncreate table public.entity (id int);\n\\echo held\n");
		await new Promise((resolve) => blocker.stdout.once("data", resolve));
		const run = migrateProcess(db);
		const lockHolder = `select pid from pg_locks l join pg_stat_activity a using (pid) where l.locktype = 'advisory' and l.granted and a.application_name = 'migrate ${db}'`;
		for (let i = 0; i < 300 && psql(admin, `select count(*) from pg_stat_activity where datname = '${db}' and wait_event_type = 'Lock';`).stdout.trim() === "0"; i++) await wait(50);
		assert.equal(psql(admin, `select count(pg_terminate_backend(pid)) from (${lockHolder}) l;`).stdout.trim(), "1");
		blocker.stdin.end("rollback;\n");
		const r = await run;
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stderr, /the lock's session ended/);
		assert.equal(psql(at(db), "select count(*) from schema_migration;").stdout.trim(), String(migrations));
	} finally {
		blocker.kill();
		psql(admin, `drop database if exists ${db} with (force);`);
	}
});

// In the process that called it: a failed run must give its lock back, or every later run on the cluster waits.
test("a migrate run that fails releases the cluster lock, and the next run succeeds", async () => {
	const [bad, good] = [`${name}_bad`, `${name}_good`];
	ok(psql(admin, `create database ${bad};\ncreate database ${good};`));
	try {
		ok(psql(at(bad), "create table public.entity (id int);"));
		await assert.rejects(migrate(at(bad)), /relation "entity" already exists/);
		const held = psql(admin, `select count(*) from pg_locks l join pg_stat_activity a using (pid) where l.locktype = 'advisory' and a.application_name = 'migrate ${bad}';`);
		assert.equal(held.stdout.trim(), "0", "the failed run still holds its lock");
		assert.equal((await migrate(at(good))).length, migrations);
	} finally {
		psql(admin, `drop database if exists ${bad} with (force);\ndrop database if exists ${good} with (force);`);
	}
});

// What a migrate run leaves: owners, privileges, row policies and what each role may do in the database. The migrating
// role owns schema_migration, its own record.
const outcome = (db: string) => json<unknown>(psql(at(db), `select json_build_object(
	'tables', (select json_agg(relname || ' ' || pg_get_userbyid(relowner) || ' ' || coalesce(relacl::text, '') order by relname) from pg_class where relnamespace = 'public'::regnamespace and relname not like 'schema\\_migration%'),
	'columns', (select json_agg(c.relname || '.' || a.attname || ' ' || a.attacl::text order by c.relname, a.attname) from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'public'::regnamespace and a.attacl is not null),
	'functions', (select json_agg(oid::regprocedure::text || ' ' || pg_get_userbyid(proowner) || ' ' || coalesce(proacl::text, '') order by oid::regprocedure::text) from pg_proc where pronamespace = 'public'::regnamespace),
	'policies', (select json_agg(polname order by polname) from pg_policy),
	'roles', (select json_agg(r || ' ' || has_database_privilege(r, current_database(), 'temporary') || ' ' || has_schema_privilege(r, 'public', 'create') order by r) from unnest(array['public', 'office_owner', ${matrix.roles.map((r) => `'${r}'`).join(", ")}]) r),
	'migrations', (select json_agg(version order by version) from schema_migration));`));

// A test transaction that holds public.entity, so a migration that creates it waits until the transaction ends.
const holdEntity = async (db: string) => {
	const blocker = spawn("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", at(db)]);
	blocker.stdin.write("begin;\ncreate table public.entity (id int);\n\\echo held\n");
	await new Promise((resolve) => blocker.stdout.once("data", resolve));
	return blocker;
};
// The pid of a session that waits on a lock, once one does.
const waiter = async (where: string) => {
	for (let i = 0; i < 300; i++) {
		const pid = psql(admin, `select pid from pg_stat_activity where wait_event_type = 'Lock' and (${where}) limit 1;`).stdout.trim();
		if (pid) return pid;
		await wait(50);
	}
	return assert.fail(`no session waits where ${where}`);
};
const cleanFailure = (r: Result, message: RegExp) => {
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, message);
	assert.doesNotMatch(r.stderr, /\n\s+at /, "no stack trace");
};

test("every migration applies from empty as Flexible Server's admin, which is not a superuser, as it does for one, and a rerun applies nothing", async () => {
	const db = `${name}_flex`;
	flexDb(db);
	try {
		assert.equal((await migrate(flex(db))).length, migrations);
		assert.deepEqual(await migrate(flex(db)), []);
		assert.deepEqual(outcome(db), outcome(name));
		refused(psql(flex(db), "\\set VERBOSITY verbose\nset role office_owner;"), "42501", /permission denied to set role "office_owner"/);
	} finally {
		psql(admin, `drop database if exists ${db} with (force);`);
	}
});

// On a new server the admin creates office_owner and the process roles itself. They exist on this cluster, so the test
// renames them for the run and puts them back after.
test("on a cluster with no office roles, Flexible Server's admin creates them and leaves what a superuser's run leaves", async () => {
	const roles = ["office_owner", ...matrix.roles];
	const away = (r: string) => `${r}_${process.pid}`;
	const db = `${name}_fresh`;
	const expected = outcome(name);
	flexDb(db);
	ok(psql(admin, roles.map((r) => `alter role ${r} rename to ${away(r)};`).join("\n")));
	try {
		assert.equal((await migrate(flex(db))).length, migrations);
		assert.deepEqual(await migrate(flex(db)), []);
		assert.deepEqual(outcome(db), expected);
		refused(psql(flex(db), "\\set VERBOSITY verbose\nset role office_owner;"), "42501", /permission denied to set role "office_owner"/);
	} finally {
		psql(admin, `drop database if exists ${db} with (force);`);
		ok(psql(admin, roles.map((r) => `drop role if exists ${r};\nalter role ${away(r)} rename to ${r};`).join("\n")));
	}
});

// The server cancels a statement for statement_timeout or an operator's pg_cancel_backend, both 57014, or for
// lock_timeout, 55P03, and ends the session for pg_terminate_backend, 57P01. A migration waits here on a table a test
// transaction holds.
test("a migration the server cancels fails with a message that says why, names the migration and says what to do", async () => {
	const cases = [
		{ setting: "statement_timeout = '500ms'", message: /^migrate: 0001_schema\.sql ran longer than statement_timeout \(500ms\) and was rolled back.*PGOPTIONS='-c statement_timeout=0'/m },
		{ setting: "lock_timeout = '500ms'", message: /^migrate: 0001_schema\.sql waited longer than lock_timeout \(500ms\) for a lock and was rolled back.*PGOPTIONS='-c lock_timeout=0'/m },
		{ setting: "statement_timeout = '10min'", stop: "pg_cancel_backend", message: /^migrate: 0001_schema\.sql was cancelled by an operator and rolled back; the steps before it are applied\./m },
		{ setting: "statement_timeout = '10min'", stop: "pg_terminate_backend", message: /^migrate: 0001_schema\.sql was rolled back when the server ended its session, for an operator's pg_terminate_backend or a shutdown; the steps before it are applied\. Run migrate again once the server is up\./m },
	];
	for (const [i, c] of cases.entries()) {
		const db = `${name}_cancel_${i}`;
		ok(psql(admin, `create database ${db};\nalter database ${db} set ${c.setting};`));
		const blocker = await holdEntity(db);
		try {
			const run = migrateProcess(db);
			if (c.stop) assert.equal(psql(admin, `select ${c.stop}(${await waiter(`datname = '${db}'`)});`).stdout.trim(), "t");
			const r = await run;
			cleanFailure(r, c.message);
			if (c.stop) assert.doesNotMatch(r.stderr, /timeout/, "an operator's cancel is no timeout");
		} finally {
			blocker.stdin.end("rollback;\n");
			psql(admin, `drop database if exists ${db} with (force);`);
		}
	}
});

// Run A, a superuser's, holds the cluster lock while it waits on a table a test transaction holds. The runs that wait
// for it are the admin's, so the lock must not depend on who runs.
test("a migrate run that the server stops while it waits for another run says why, and applies nothing", async () => {
	const [first, second] = [`${name}_holds`, `${name}_waits`];
	ok(psql(admin, `create database ${first};`));
	flexDb(second);
	const blocker = await holdEntity(first);
	let holder: Promise<Result> | undefined;
	try {
		holder = migrateProcess(first);
		await waiter(`datname = '${first}'`);
		const waits = (env: Record<string, string>) => migrateProcess(second, { user: FLEX, env });
		cleanFailure(await waits({ PGOPTIONS: "-c statement_timeout=500" }), /^migrate: waited longer than statement_timeout \(500ms\) for another migrate run on this server, and applied nothing\..*PGOPTIONS='-c statement_timeout=0'/m);
		cleanFailure(await waits({ PGOPTIONS: "-c lock_timeout=500" }), /^migrate: waited longer than lock_timeout \(500ms\) for another migrate run on this server, and applied nothing\..*PGOPTIONS='-c lock_timeout=0'/m);
		const cancelled = waits({});
		assert.equal(psql(admin, `select pg_cancel_backend(${await waiter(`application_name = 'migrate ${second}'`)});`).stdout.trim(), "t");
		const r = await cancelled;
		cleanFailure(r, /^migrate: was cancelled by an operator while it waited for another migrate run on this server, and applied nothing\./m);
		assert.doesNotMatch(r.stderr, /timeout/);
		assert.equal(psql(at(second), "select to_regclass('schema_migration') is null;").stdout.trim(), "t");
	} finally {
		blocker.stdin.end("rollback;\n");
		if (holder) ok(await holder);
		psql(admin, `drop database if exists ${first} with (force);\ndrop database if exists ${second} with (force);`);
	}
});

// migrate takes its run lock in the server's postgres database.
test("a migrate run that cannot use the server's postgres database says what to create or grant", async () => {
	const db = `${name}_nopostgres`;
	const role = `office_noconnect_${process.pid}`;
	ok(psql(admin, `create database ${db};\ncreate role ${role} login;\nrevoke connect on database postgres from public;`));
	try {
		cleanFailure(await migrateProcess(db, { user: role }), new RegExp(`^migrate: ${role} may not connect to the server's postgres database, where migrate takes its run lock\\. Grant it: grant connect on database postgres to ${role};`, "m"));
		ok(psql(admin, "grant connect on database postgres to public;\nalter database postgres rename to postgres_away;"));
		cleanFailure(await migrateProcess(db), /^migrate: the server has no postgres database, where migrate takes its run lock\. Create it: create database postgres;/m);
	} finally {
		for (const s of ["alter database postgres_away rename to postgres;", "grant connect on database postgres to public;", `drop database if exists ${db} with (force);`, `drop role if exists ${role};`]) psql(admin, s);
	}
});

// The admin's membership in office_owner for the run is the run's to take back, also when the run fails. Each run here
// fails in 0001 on a table the test created. In the second the admin may no longer log in by then, so the run's end
// cannot connect.
test("a failed migrate run takes back the admin's membership, and one whose end fails too reports its own failure first", async () => {
	const [failed, db] = [`${name}_failed`, `${name}_leave`];
	flexDb(failed);
	flexDb(db);
	const blocker = await holdEntity(db);
	try {
		ok(psql(at(failed), "create table public.entity (id int);"));
		assert.equal((await migrateProcess(failed, { user: FLEX })).status, 1);
		assert.equal(psql(admin, `select pg_has_role('${FLEX}', 'office_owner', 'usage');`).stdout.trim(), "f", "the failed run took its membership back");
		const run = migrateProcess(db, { user: FLEX });
		await waiter(`datname = '${db}'`);
		ok(psql(admin, `alter role ${FLEX} nologin;`));
		blocker.stdin.end("commit;\n");
		const r = await run;
		assert.equal(r.status, 1, r.stderr);
		assert.match(r.stderr, /entity\b.* already exists[^]*\nThe run's end failed too, so the migrating role may stay a member of office_owner until a later run ends: .*not permitted to log in/);
	} finally {
		blocker.kill();
		for (const s of [`alter role ${FLEX} login;`, `revoke office_owner from ${FLEX} granted by ${FLEX};`, `drop database if exists ${db} with (force);`, `drop database if exists ${failed} with (force);`]) psql(admin, s);
	}
});

// A copy of this package whose migration `file` ends with `line`: a later edit to an applied migration.
const edited = (file: string, line: string) => {
	const copy = mkdtempSync(join(tmpdir(), "office-db-"));
	const here = new URL(".", import.meta.url).pathname;
	cpSync(here, copy, { recursive: true, filter: (f) => basename(f) !== "node_modules" });
	symlinkSync(join(here, "node_modules"), join(copy, "node_modules"));
	appendFileSync(join(copy, "migrations", file), `${line}\n`);
	return copy;
};

// 0001 and 0002 changed after main applied them (EARLIER in migrate.ts). A database migrated before carries their
// earlier checksums, which count only while the files stay as they are now: a third edit fails there as it does on a
// database this version built.
test("a database that recorded the earlier 0001 and 0002 migrates forward, and any other change to an applied migration fails, there as on one this version built", async () => {
	const [early, built] = [`${name}_earlier`, `${name}_built`];
	ok(psql(admin, `create database ${early};\ncreate database ${built};`));
	const copies: string[] = [];
	try {
		await migrate(at(early));
		await migrate(at(built));
		const record = (version: string, sha: string) => ok(psql(at(early), `update schema_migration set sha256 = '${sha}' where version = '${version}';`));
		const EARLIER = { "0001_schema": "d17cfffc338afb47d814accb8c7a3b2b1153f6d87cf35e534ceca0e3c5b3fc3d", "0002_grants": "7149dac0c587136aa54b6582ddbee2b0f4afb4482b28eb010f58fa902487b33b" };
		for (const [version, sha] of Object.entries(EARLIER)) record(version, sha);
		assert.deepEqual(await migrate(at(early)), []);
		assert.deepEqual(outcome(early), outcome(name));
		for (const file of ["0001_schema.sql", "0002_grants.sql"]) {
			for (const line of ["-- a third edit", "create table public.drift (x int);"]) {
				const from = edited(file, line);
				copies.push(from);
				for (const db of [early, built]) {
					const r = await migrateProcess(db, { from });
					assert.equal(r.status, 1, `${file} + ${line} on ${db}: ${r.stdout}`);
					assert.match(r.stderr, new RegExp(`${file.replace(".", "\\.")} changed after it was applied`));
					assert.equal(psql(at(db), "select to_regclass('public.drift') is null;").stdout.trim(), "t");
				}
			}
		}
		record("0002_grants", EARLIER["0001_schema"]);
		await assert.rejects(migrate(at(early)), /0002_grants\.sql changed after it was applied/, "an earlier checksum counts only for its own migration");
		record("0002_grants", EARLIER["0002_grants"]);
		record("0003_chain_lock_order", "0".repeat(64));
		await assert.rejects(migrate(at(early)), /0003_chain_lock_order\.sql changed after it was applied/);
	} finally {
		for (const c of copies) rmSync(c, { recursive: true, force: true });
		psql(admin, `drop database if exists ${early} with (force);\ndrop database if exists ${built} with (force);`);
	}
});

// grants.json grants no sequence. A privilege on owner_passkey's seq would let control setval a row in before the others.
test("no process role holds a privilege on a sequence, and a migrate run takes back one granted by hand", async () => {
	ok(sql("grant select, usage, update on sequence owner_passkey_seq_seq to office_control;"));
	assert.deepEqual(await migrate(url), []);
	const r = json<{ held: string[]; n: number }>(sql(`select json_build_object(
		'held', (select coalesce(json_agg(r || ' ' || c.relname || ' ' || p), '[]') from pg_class c, unnest(array['public', ${matrix.roles.map((r) => `'${r}'`).join(", ")}]) r, unnest(array['select', 'usage', 'update']) p
			where c.relkind = 'S' and c.relnamespace = 'public'::regnamespace and has_sequence_privilege(r, c.oid, p)),
		'n', (select count(*) from pg_class where relkind = 'S' and relnamespace = 'public'::regnamespace));`));
	assert.deepEqual(r.held, []);
	assert.ok(r.n > 0, "the schema has sequences");
	refused(sql("select setval('owner_passkey_seq_seq', 1);", as("office_control")), "42501", /permission denied for sequence owner_passkey_seq_seq/);
});

// On a new database 0001 and 0002 take these back, and on one with nothing pending grants.sql does.
test("migrating a cluster where a process role could reach the owner leaves no login role that can, on a new database and on one with nothing pending", async () => {
	const other = `${name}_roles`;
	ok(psql(admin, `create database ${other};`));
	try {
		for (const [db, pending] of [[other, migrations], [name, 0]] as const) {
			ok(psql(admin, `
				grant office_owner to office_runner with admin option;
				grant office_control to office_runner;
				grant pg_write_all_data to office_executor;
				alter role office_runner createrole bypassrls replication;
				${pending ? "alter role office_owner replication;" : ""}`));
			assert.equal((await migrate(at(db))).length, pending);
			const r = json<{ reach: string[]; members: string[]; attrs: string[] }>(psql(admin, `select json_build_object(
			'reach', (select coalesce(json_agg(rolname), '[]') from pg_roles where rolcanlogin and not rolsuper and (pg_has_role(oid, 'office_owner', 'member') or pg_has_role(oid, 'office_owner', 'usage'))),
			'members', (select coalesce(json_agg(a.rolname || '>' || b.rolname), '[]') from pg_auth_members x join pg_roles a on a.oid = x.roleid join pg_roles b on b.oid = x.member
				where (a.rolname = 'office_owner' or b.rolname = 'office_owner' or a.rolname = any(array[${matrix.roles.map((r) => `'${r}'`)}]) or b.rolname = any(array[${matrix.roles.map((r) => `'${r}'`)}]))),
			'attrs', (select coalesce(json_agg(rolname), '[]') from pg_roles where rolname = any(array['office_owner', ${matrix.roles.map((r) => `'${r}'`)}])
				and (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls or rolinherit or rolcanlogin = (rolname = 'office_owner'))));`));
			assert.deepEqual(r, { reach: [], members: [], attrs: [] }, db);
		}
	} finally {
		psql(admin, `drop database if exists ${other} with (force);`);
	}
});

// ADMIN OPTION alone on office_owner lets a role grant itself office_owner. A run takes back every one but the migrating
// role's, whoever granted it, and names each: the one PostgreSQL 16 gives a role's creator too, which it records as
// granted by the bootstrap superuser with no INHERIT and no SET. FLEX holds that grant.
const tookBack = (role: string, member: string, grantor: string) => new RegExp(`^migrate: took back ${role} from ${member}, granted by ${grantor}$`, "m");
test("a migrate run takes back every ADMIN OPTION on office_owner but the migrating role's, and names each", async () => {
	const [plain, other] = [`office_plain_${process.pid}`, `office_other_${process.pid}`];
	const superuser = new URL(admin).username;
	ok(psql(admin, `create role ${plain} login;\ncreate role ${other} login createrole;`));
	try {
		ok(psql(admin, `
			grant office_owner to ${FLEX} with admin option, inherit false, set false;
			grant office_owner to ${plain} with admin option, inherit false, set false;
			grant office_owner to office_runner with admin option, inherit false, set false;
			grant office_owner to ${other} with admin option, inherit false, set false granted by ${FLEX};`));
		const r = await migrateProcess(name);
		ok(r);
		for (const [member, grantor] of [[FLEX, superuser], [plain, superuser], ["office_runner", superuser], [other, FLEX]]) assert.match(r.stdout, tookBack("office_owner", member as string, grantor as string));
		assert.equal(psql(admin, "select count(*) from pg_auth_members where roleid = 'office_owner'::regrole;").stdout.trim(), "0");
		refused(psql(Object.assign(new URL(url), { username: plain }).toString(), `\\set VERBOSITY verbose\ngrant office_owner to ${plain};`), "42501", /permission denied to grant role "office_owner"/);
	} finally {
		psql(admin, `drop role if exists ${plain};\ndrop role if exists ${other};`);
	}
});

// A role with CREATEROLE that creates office roles before the first migration gets that grant on each, and could grant
// itself office_owner. The first run takes it back.
test("a migrate run takes back the ADMIN OPTION a role got by creating office roles before the first migration, and names it", async () => {
	const roles = ["office_owner", ...matrix.roles];
	const away = (r: string) => `${r}_${process.pid}`;
	const [db, creator] = [`${name}_precreated`, `office_creator_${process.pid}`];
	const superuser = new URL(admin).username;
	ok(psql(admin, `${roles.map((r) => `alter role ${r} rename to ${away(r)};`).join("\n")}\ncreate role ${creator} login createrole;\ncreate database ${db};`));
	try {
		ok(psql(Object.assign(new URL(at("postgres")), { username: creator }).toString(), "create role office_owner;\ncreate role office_runner;"));
		const r = await migrateProcess(db);
		ok(r);
		for (const role of ["office_owner", "office_runner"]) assert.match(r.stdout, tookBack(role, creator, superuser));
		assert.equal(psql(admin, `select count(*) from pg_auth_members where member = '${creator}'::regrole;`).stdout.trim(), "0");
	} finally {
		psql(admin, `drop database if exists ${db} with (force);`);
		ok(psql(admin, `${roles.map((r) => `drop role if exists ${r};\nalter role ${away(r)} rename to ${r};`).join("\n")}\ndrop role if exists ${creator};`));
	}
});

// Only the grantor, or a role with its privileges, may revoke a grant, so one a superuser made stops the admin's run. On
// Flexible Server only Microsoft is a superuser, so the message names the grant and where to look, not a role to run as.
test("an admin's migrate run that must take back a superuser's grant names the grant, where to find it, and who may take it back", async () => {
	const db = `${name}_grantor`;
	const superuser = new URL(admin).username;
	flexDb(db);
	try {
		assert.equal((await migrate(flex(db))).length, migrations);
		ok(psql(admin, "grant office_owner to office_runner with admin option, inherit false, set false;"));
		cleanFailure(
			await migrateProcess(db, { user: FLEX }),
			new RegExp(`^migrate: grants\\.sql cannot take back a grant that ${superuser} made: revoke office_owner from office_runner granted by ${superuser} cascade; Only ${superuser}, or a role with its privileges, may take it back\\. See its grants in pg_auth_members: select roleid::regrole, member::regrole, admin_option from pg_auth_members where grantor = \\(select oid from pg_roles where rolname = '${superuser}'\\); Migrate again once it is gone\\.$`, "m"),
		);
		assert.equal(psql(admin, `select pg_has_role('${FLEX}', 'office_owner', 'usage');`).stdout.trim(), "f", "the failed run took its membership back");
		ok(psql(admin, `revoke office_owner from office_runner granted by ${superuser} cascade;`));
		ok(await migrateProcess(db, { user: FLEX }));
	} finally {
		psql(admin, `revoke office_owner from office_runner;\ndrop database if exists ${db} with (force);`);
	}
});

test("G-21: every cell of the grant matrix is allowed or refused as grants.json says", () => {
	const cells = json<{ role: string; tbl: string; priv: string; col: string | null; allowed: boolean }[]>(sql(`
		create temp table cell (role text, tbl text, priv text, col text, allowed boolean);
		do $$
		declare r text; t text; k "char"; p text; col text; stmt text; allowed boolean;
		begin
			foreach r in array array[${matrix.roles.map((r) => `'${r}'`).join(",")}] loop
				for t, k in select relname, relkind from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'v') loop
					foreach p in array array[${PRIVILEGES.map((p) => `'${p}'`).join(",")}] loop
						for col in select attname from pg_attribute where attrelid = t::regclass and attnum > 0 and not attisdropped and (p in ('SELECT', 'INSERT', 'UPDATE') or attnum = 1) loop
							stmt := case p
								when 'SELECT' then format('select %I from %I limit 0', col, t)
								when 'INSERT' then format('insert into %I (%I) select null where false', t, col)
								when 'UPDATE' then format('update %I set %I = null where false', t, col)
								when 'DELETE' then format('delete from %I where false', t)
								else format('truncate %I', t) end;
							-- A write to a view fails as the view is rewritten, before any privilege check, so a view's
							-- write cells read its grants instead.
							if k = 'v' and p <> 'SELECT' then
								allowed := case when p in ('INSERT', 'UPDATE') then has_column_privilege(r, t, col, p) else has_table_privilege(r, t, p) end;
							else
								begin
									execute format('set local role %I', r);
									execute stmt;
									raise exception 'undo';
								exception
									when insufficient_privilege then allowed := false;
									when others then allowed := true;
								end;
							end if;
							insert into cell values (r, t, p, case when p in ('SELECT', 'INSERT', 'UPDATE') then col end, allowed);
						end loop;
					end loop;
				end loop;
			end loop;
		end $$;
		select json_agg(cell) from cell;`));
	assert.deepEqual([...new Set(cells.map((c) => c.tbl))].sort(), Object.keys(matrix.tables).sort(), "every table is in grants.json");
	const granted = (c: (typeof cells)[number]) => (matrix.tables[c.tbl]?.[c.role] ?? []).map(parseGrant).some((g) => g?.privilege === c.priv && (!g.columns || g.columns.includes(c.col ?? "")));
	assert.deepEqual(cells.filter((c) => c.allowed !== granted(c)), []);
	assert.ok(cells.some((c) => c.allowed) && cells.some((c) => !c.allowed));
});

test("every function in the schema pins its search_path to public, then pg_temp", () => {
	const r = json<{ unpinned: string[]; n: number }>(sql(`select json_build_object(
		'unpinned', coalesce(json_agg(proname) filter (where proconfig is null or not proconfig @> array['search_path=public, pg_temp']), '[]'),
		'n', count(*)) from pg_proc where pronamespace = 'public'::regnamespace;`));
	assert.deepEqual(r.unpinned, []);
	assert.ok(r.n >= 10, `${r.n} functions`);
});

test("no process role can create a temp table", () => {
	for (const role of matrix.roles) refused(sql("create temp table posting (entry text, amount_cents bigint);", as(role)), "42501", /permission denied to create temporary tables/);
});

test("a migrate run with nothing pending takes TEMP back from PUBLIC and every process role, as a restored dump needs", async () => {
	ok(sql(`do $$ begin execute format('grant temporary on database %I to public, office_runner', current_database()); end $$;`));
	assert.deepEqual(await migrate(url), []);
	const r = sql(`select string_agg(r, ' ') from unnest(array['public', ${matrix.roles.map((r) => `'${r}'`).join(", ")}]) r where has_database_privilege(r, current_database(), 'temporary');`);
	ok(r);
	assert.equal(r.stdout.trim(), "");
});

test("a migrate run with nothing pending takes back a function grant that grants.json does not give", async () => {
	ok(sql("grant execute on function restore_events to office_control;"));
	assert.deepEqual(await migrate(url), []);
	assert.equal(sql("select has_function_privilege('office_control', 'restore_events'::regproc, 'execute');").stdout.trim(), "f");
});

test("G-21: the columns grants.ts reads from the migrations are the columns of every table", () => {
	const actual = json<Record<string, string[]>>(
		sql(`select json_object_agg(table_name, cols) from (select table_name, json_agg(column_name::text order by ordinal_position) cols from information_schema.columns join information_schema.tables using (table_schema, table_name)
			where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'schema_migration' group by table_name) t;`),
	);
	assert.deepEqual(schemaColumns, actual);
});

test("G-21: office_executor reads each business's latest sender and its entity's latest postal address through mail_footer, and neither table behind it", () => {
	seed();
	const E3 = id("ent", 3), B3 = id("biz", 3);
	ok(sql(`insert into entity values ('${E3}', 'Other LLC'); insert into business (id, entity, name) values ('${B3}', '${E3}', 'C');`));
	ok(sql(`
		insert into entity_postal_address (entity, postal_address, recorded_at, recorded_by) values
			('${E}', '1 Old St, Provo, UT 84601', '2026-12-01', '${APPROVER}'), ('${E}', '2 New St, Provo, UT 84601', '2026-12-02', '${APPROVER}');
		insert into mail_identity (business, sender_email, sender_name, disclosure, set_at, set_by) values
			('${B}', 'old@a.example', 'A', 'Written with AI.', '2026-12-01', '${REQUESTER}'),
			('${B}', 'hello@a.example', 'A Support', E'Written with AI.\\nA person reviews it.', '2026-12-02', '${REQUESTER}'),
			('${B3}', 'hi@c.example', 'C', 'Written with AI.', '2026-12-02', '${REQUESTER}');`, as("office_control")));
	const footers = json<unknown[]>(sql(`select json_agg(f order by f.business collate "C") from mail_footer f;`, as("office_executor")));
	// B2 has no sender, so no row; B3's entity has no postal address, so its footer has none.
	assert.deepEqual(footers, [
		{ business: B, sender_email: "hello@a.example", sender_name: "A Support", disclosure: "Written with AI.\nA person reviews it.", postal_address: "2 New St, Provo, UT 84601" },
		{ business: B3, sender_email: "hi@c.example", sender_name: "C", disclosure: "Written with AI.", postal_address: null },
	]);
	for (const t of ["mail_identity", "entity_postal_address"]) refused(sql(`select from ${t};`, as("office_executor")), "42501", new RegExp(`permission denied for table ${t}`));
	// The name and address go into mail headers, and the postal address onto one footer line.
	const identity = (email: string, name: string) => sql(`insert into mail_identity (business, sender_email, sender_name, disclosure, set_at, set_by) values ('${B}', ${email}, ${name}, 'x', now(), '${REQUESTER}');`, as("office_control"));
	refused(identity("'a@a.example'", "E'A\\r\\nBcc: x@y.example'"), "23514", /mail_identity_sender_name_check/);
	refused(identity("E'a@a.example\\nBcc: x@y.example'", "'A'"), "23514", /mail_identity_sender_email_check/);
	refused(identity("'A@a.example'", "'A'"), "23514", /mail_identity_sender_email_check/);
	refused(sql(`insert into entity_postal_address (entity, postal_address, recorded_at, recorded_by) values ('${E}', E'1 St\\n2 St', now(), '${APPROVER}');`, as("office_control")), "23514", /entity_postal_address_postal_address_check/);
});

test("A dispute is a processor event, and a sale's payer is the processor's customer id or a keyed hash, never an address (G-25)", () => {
	seed();
	const CON = id("con", 7);
	ok(sql(`insert into connector (id, business, provider, state) values ('${CON}', '${B}', 'stripe', 'live');`));
	const charge = (n: number, type: string, cols = "", vals = "") =>
		sql(`insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at${cols}) values ('${CON}', 'evt_b6${n}', '${E}', '${B}', '${type}', 'ch_b6${n}', 2900, now()${vals});`, as("office_executor"));
	ok(charge(1, "charge.succeeded", ", offer, customer, payer", `, '${DIGEST}', '${id("cust", 1)}', 'cus_NffrFeUfNV2Hib'`));
	ok(charge(2, "charge.succeeded", ", payer", `, '${"b".repeat(64)}'`));
	ok(charge(3, "charge.dispute.created"));
	refused(charge(4, "charge.succeeded", ", payer", ", 'buyer@example.com'"), "23514", /processor_event_payer_check/);
	refused(charge(5, "charge.succeeded", ", customer", ", 'cus_1'"), "23514", /processor_event_customer_check/);
	refused(charge(6, "charge.dispute.closed"), "23514", /processor_event_type_check/);
	refused(
		sql(`insert into processor_event (connector, id, entity, business, type, payout, amount_cents, occurred_at, arrival_on, items, customer) values ('${CON}', 'evt_b6p', '${E}', '${B}', 'payout.paid', 'po_b6', 2900, now(), current_date, '[]', '${id("cust", 1)}');`, as("office_executor")),
		"23514",
		/processor_event_buyer/,
	);
});

test("a temp table named posting does not shadow the balance check, even for a role granted TEMP", () => {
	seed();
	const source = sql(appendSql("task.created", "", "id"), as("office_control")).stdout.trim();
	const J = id("jnl", 9);
	refused(sql(`
		do $$ begin execute format('grant temporary on database %I to office_control', current_database()); end $$;
		set local session authorization office_control;
		create temp table posting (entry text, amount_cents bigint);
		insert into pg_temp.posting values ('${J}', 1), ('${J}', -1);
		insert into journal_entry values ('${J}', '${E}', '2026-11-30', '2026-11', '${source}', '${P}', 'shadow');
		insert into public.posting (entry, line, account, amount_cents) values ('${J}', 1, '1000', 500);
		set constraints all immediate;`, "begin;"), "23514", /has 1 postings, and needs at least two/);
	assert.equal(sql(`select has_database_privilege('office_control', current_database(), 'temporary');`).stdout.trim(), "f");
});

test("as office_runner, a run starts and finishes once, and a finished run cannot change", () => {
	seed();
	const RUN = id("run", 1);
	refused(sql(`insert into agent_run (id, role, started_at) values ('${id("run", 2)}', '${REQUESTER}', now() - interval '1 day');`, as("office_runner")), "42501", /permission denied for table agent_run/);
	ok(sql(`insert into agent_run (id, task, role) values ('${RUN}', '${id("task", 1)}', '${REQUESTER}');`, as("office_runner")));
	const finish = (h: string) => `update agent_run set finished_at = now(), transcript_sha256 = '${h.repeat(64)}' where id = '${RUN}';`;
	ok(sql(finish("a"), as("office_runner")));
	refused(sql(finish("b"), as("office_runner")), "55000", /a finished run cannot change/);
});

test("G-21: each event type is inserted by its one role, and refused for every other", () => {
	seed();
	for (const role of matrix.roles) {
		const r = sql(`
			do $$
			declare t text; mine text[] := '{}';
			begin
				for t in select type from event_type order by type collate "C" loop
					begin
						perform append_event('${id("evt", 1)}', t, '${E}', '${B}', '${P}', '{"action_request": "${id("req", 2)}"}');
						raise exception 'undo';
					exception
						when insufficient_privilege then null;
						when others then if sqlerrm = 'undo' then mine := mine || t; else raise; end if;
					end;
				end loop;
				raise notice 'allowed=%', array_to_string(mine, ' ');
			end $$;`, as(role));
		ok(r);
		const allowed = (/allowed=(.*)/.exec(r.stderr)?.[1] ?? "").split(" ").filter(Boolean);
		assert.deepEqual(allowed, [...inserterOf].filter(([, who]) => who === role).map(([t]) => t).sort(), role);
	}
});

test("G-21: office_executor reads only suspense events, the backfill.truncated and backup.finished rows it appends, and its releases and rollbacks, and every other reader of event reads every row", () => {
	seed();
	for (const type of ["suspense.opened", "suspense.cleared", "vendor.recorded", "owner.exception_opened", "task.created", "release.checked", "synthetic.checked"]) ok(sql(appendSql(type), as("office_control")));
	ok(sql(appendSql("provider.called", "", "chain", `{"action_request": "${REQ}"}`), as("office_executor")));
	for (const type of ["backfill.truncated", "backup.finished", "release.previewed", "ci.read", "fix.read"]) ok(sql(appendSql(type), as("office_executor")));
	// PR-12e: a rollback reads the release.deployed and release.rolled_back rows, and no other release.* row.
	for (const type of ["release.deployed", "release.rolled_back"]) ok(sql(appendSql(type, "", "chain", `{"action_request": "${REQ}"}`), as("office_executor")));
	// L147: the executor finds its own archives of repositories by their business.
	ok(sql(appendSql("repository.archived", "", "chain", `{"project": 7}`), as("office_executor")));
	const seen = (role: string, columns = "type") =>
		json<{ types: string[]; rows: number }>(sql(`select json_build_object('types', coalesce(json_agg(distinct type order by type), '[]'), 'rows', count(*)) from (select ${columns} from event) e;`, role ? as(role) : ""));
	const all = seen("");
	assert.ok(all.types.length > 2, "the log holds more than suspense events");
	// The readers come from grants.json, so a role granted SELECT on event without a select policy fails here instead
	// of reading no rows.
	const readers = matrix.tables.event ?? {};
	for (const role of matrix.roles.filter((r) => r !== "office_executor"))
		if (readers[role]) assert.deepEqual(seen(role), all, `${role} has SELECT on event in grants.json, and needs a select policy on event that reads every row`);
		else refused(sql("select from event;", as(role)), "42501", /permission denied for table event/);
	const readable = all.types.filter((t) => t.startsWith("suspense.") || ["backfill.truncated", "backup.finished", "release.deployed", "release.rolled_back", "repository.archived"].includes(t));
	assert.deepEqual(readable.filter((t) => t.startsWith("release.")), ["release.deployed", "release.rolled_back"]);
	const rows = json<number>(sql("select count(*) from event where type in ('suspense.opened', 'suspense.cleared', 'backfill.truncated', 'backup.finished', 'release.deployed', 'release.rolled_back', 'repository.archived');"));
	assert.deepEqual(seen("office_executor", "seq, type, entity, business, payload"), { types: readable, rows });
});

test("G-21: as office_runner, inserting an approval.decided event fails, and office_control succeeds", () => {
	seed();
	refused(sql(appendSql("approval.decided"), as("office_runner")), "42501", /office_runner may not insert approval\.decided/);
	refused(sql(`insert into event (id) values ('${evt()}');`, as("office_runner")), "42501", /permission denied for table event/);
	ok(sql(appendSql("approval.decided", "", "chain", `{"action_request": "${REQ}"}`), as("office_control")));
});

test("append_event picks the chain as chainFor does for every event type, and assigns seq, prev_hash, hash, at and actor", () => {
	seed();
	const types = json<{ type: string; inserter: string }[]>(sql("select json_agg(t order by type) from event_type t;"));
	assert.equal(types.length, inserterOf.size);
	const payloads: { payload: string; rail: boolean | "none" | "missing" }[] = [
		{ payload: '{"n": 1}', rail: "none" },
		{ payload: `{"action_request": "${REQ}"}`, rail: true },
		{ payload: `{"action_request": "${id("req", 2)}"}`, rail: false },
		{ payload: `{"action_request": "${id("req", 9)}"}`, rail: "missing" },
	];
	// A provider.called row with no action request needs a connector and an operation the rule can classify.
	const expected = (type: string, rail: (typeof payloads)[number]["rail"]) =>
		rail === "missing" || (rail === "none" && (matrix.action_request_types.includes(type) || type === "provider.called")) ? "22023" : chainFor(type, rail === true, accountingTypes);
	for (const role of matrix.roles) {
		const mine = types.filter((t) => t.inserter === role).map((t) => t.type).sort();
		if (!mine.length) continue;
		const base = next;
		next += mine.length * payloads.length;
		const r = sql(`
			do $$
			declare t text; p jsonb; n int := 0; c text; out text[] := '{}';
			begin
				for t in select type from event_type where inserter = '${role}' order by type collate "C" loop
					foreach p in array array[${payloads.map((x) => `'${x.payload}'`).join(", ")}]::jsonb[] loop
						begin
							c := (append_event('evt_' || lpad((${base} + n)::text, 26, '0'), t, '${E}', '${B}', '${P}', p, p_role_id => '${REQUESTER}')).chain;
						exception when sqlstate '22023' then c := sqlstate;
						end;
						n := n + 1;
						out := out || c;
					end loop;
				end loop;
				raise notice 'chains=%', array_to_string(out, ' ');
			end $$;`, as(role));
		ok(r);
		assert.deepEqual(/chains=(.*)/.exec(r.stderr)?.[1]?.split(" "), mine.flatMap((type) => payloads.map(({ rail }) => expected(type, rail))), role);
	}
	refused(sql(appendSql("task.created", ", p_role_id => 'gm'"), as("office_control")), "22023", /gm is not a role id/);
	ok(sql(appendSql("provider.called", "", "chain", `{"action_request": "${REQ}"}`), as("office_executor")));
	ok(sql(appendSql("backfill.truncated"), as("office_executor")));
	const rows = json<(Event & { fresh: boolean })[]>(sql(`select json_agg(event_json(e) || jsonb_build_object('fresh', e.at > now() - interval '5 minutes') order by chain, seq) from event e;`));
	for (const chain of ["accounting", "general"]) {
		const log = rows.filter((e) => e.chain === chain);
		assert.ok(log.length > 1, chain);
		log.forEach((e, i) => {
			const { hash, fresh, ...unsigned } = e;
			assert.equal(e.seq, i + 1, `${chain} seq is gapless`);
			assert.equal(e.prev_hash, i ? log[i - 1]?.hash : GENESIS, `${chain} ${e.seq} links to the event before`);
			assert.equal(hash, hashOf(unsigned), `${chain} ${e.seq} hash matches spec/audit/chain.ts`);
			assert.ok(fresh, "at is the append time");
		});
	}
	assert.ok(rows.some((e) => e.type === "provider.called" && e.actor === "office_executor"));
	assert.ok(rows.some((e) => e.actor === `${REQUESTER}@office_control`));
});

test("append_events appends many events as append_event does each, after and before append_event in one transaction, and refuses what append_event refuses", () => {
	seed();
	const control = [...inserterOf].filter(([t, role]) => role === "office_control" && !matrix.action_request_types.includes(t)).map(([t]) => t);
	const money = control.find((t) => accountingTypes.includes(t));
	assert.ok(money);
	const types = ["task.created", money, "watchdog.alert", money, "task.done"];
	const batch = (ts: readonly string[], ids = ts.map(evt)) =>
		`select count(*) from append_events('${E}', '${P}', array[${ids.map((x) => `'${x}'`).join(", ")}]::text[], array[${ts.map((t) => `'${t}'`).join(", ")}]::text[], array[${ts.map((_, i) => (i % 2 ? "null" : `'${B}'`)).join(", ")}]::text[], array[${ts.map((_, i) => `'{"n": ${i}}'`).join(", ")}]::jsonb[]);`;
	const before = json<number>(sql("select count(*) from event;"));
	const ids = types.map(evt);
	const r = sql(`begin; ${appendSql("task.created")} ${batch(types, ids)} ${appendSql(money)} ${batch([])} commit;`, as("office_control"));
	ok(r);
	assert.deepEqual(r.stdout.trim().split("\n").slice(1, 2), [String(types.length)]);
	const rows = json<Event[]>(sql(`select json_agg(event_json(e) order by chain, seq) from event e;`));
	assert.equal(rows.length, before + types.length + 2);
	for (const chain of ["accounting", "general"]) {
		const log = rows.filter((e) => e.chain === chain);
		log.forEach((e, i) => {
			const { hash, ...unsigned } = e;
			assert.equal(e.seq, i + 1, `${chain} seq is gapless`);
			assert.equal(e.prev_hash, i ? log[i - 1]?.hash : GENESIS, `${chain} ${e.seq} links to the event before`);
			assert.equal(hash, hashOf(unsigned), `${chain} ${e.seq} hash matches spec/audit/chain.ts`);
		});
		assert.deepEqual(json(sql(`select json_build_object('seq', seq, 'hash', hash) from chain_head where chain = '${chain}';`)), { seq: log.at(-1)?.seq, hash: log.at(-1)?.hash }, `the ${chain} head is its last event`);
	}
	// In the order given, each on the chain append_event picks for it, with the actor and business it was given.
	const mine = ids.map((x) => rows.find((e) => e.id === x));
	assert.deepEqual(mine.map((e) => [e?.type, e?.chain, e?.actor, e?.business]), types.map((t, i) => [t, chainFor(t, false, accountingTypes), "office_control", i % 2 ? null : B]));
	for (const chain of ["accounting", "general"]) {
		const seqs = mine.filter((e) => e?.chain === chain).map((e) => e?.seq ?? 0);
		assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), `${chain} keeps the given order`);
	}
	refused(sql(batch(["task.created", "provider.called"]), as("office_control")), "42501", /office_control may not insert provider\.called/);
	refused(sql(batch(["task.unknown"]), as("office_control")), "22023", /unknown event type task\.unknown/);
	refused(sql(`select append_events('${E}', '${P}', array['${evt()}'], array['task.created', 'task.done'], array[null, null]::text[], array['{}', '{}']::jsonb[]);`, as("office_control")), "22023", /the arrays differ in length/);
	for (const role of matrix.roles.filter((x) => x !== "office_control")) refused(sql(batch(["task.created"]), as(role)), "42501", /permission denied for function append_events/);
	assert.equal(json<number>(sql("select count(*) from event;")), rows.length, "a refused call appends nothing");
});

// 0036 builds every row before it inserts any, and inserts them in one statement. One psql session appends a list with
// append_events, rolls back to a savepoint, and appends the same list with append_event one call at a time, so both
// start from the same chain heads. Each reads the clock for an event's at, to the second: when a second ends between
// the two, their at and hashes differ, and the test tries again.
test("append_events writes the events and chain heads append_event writes one at a time for the same list, on both chains, and both refuse while writes are frozen", () => {
	seed();
	const control = [...inserterOf].filter(([t, role]) => role === "office_control" && !matrix.action_request_types.includes(t)).map(([t]) => t);
	const money = control.find((t) => accountingTypes.includes(t));
	assert.ok(money);
	const list = [money, "task.created", "watchdog.alert", money, money, "task.done", "watchdog.alert", money].map((type, i) => ({
		id: evt(),
		type,
		business: i % 3 ? B : null,
		payload: JSON.stringify({ n: i, b: [i, "x", null, true, { z: 1, a: "é\n\"" }], a: {} }),
	}));
	const text = (xs: readonly (string | null)[]) => `array[${xs.map((x) => (x === null ? "null" : `'${x}'`)).join(", ")}]::text[]`;
	const batch = `select coalesce(json_agg(event_json(e)), '[]') from append_events('${E}', '${P}', ${text(list.map((e) => e.id))}, ${text(list.map((e) => e.type))}, ${text(list.map((e) => e.business))}, array[${list.map((e) => `'${e.payload}'`).join(", ")}]::jsonb[]) e;`;
	const single = (e: (typeof list)[number]) => `select event_json(append_event('${e.id}', '${e.type}', '${E}', ${e.business ? `'${e.business}'` : "null"}, '${P}', '${e.payload}'));`;
	// Only the table's owner and the append functions read chain_head.
	const heads = "reset session authorization; select json_agg(json_build_object('chain', chain, 'seq', seq, 'hash', hash) order by chain) from chain_head; set session authorization office_control;";
	const stored = json<number>(sql("select count(*) from event;"));
	let compared = false;
	for (let attempt = 0; attempt < 5 && !compared; attempt++) {
		const r = sql(`begin; savepoint s; ${batch} ${heads} rollback to savepoint s; ${list.map(single).join(" ")} ${heads} rollback;`, as("office_control"));
		ok(r);
		const lines = r.stdout.trim().split("\n");
		assert.equal(lines.length, list.length + 3, r.stdout);
		const batched = JSON.parse(lines[0] ?? "") as Event[];
		const each = lines.slice(2, 2 + list.length).map((l) => JSON.parse(l) as Event);
		if (batched.some((e, i) => e.at !== each[i]?.at)) continue;
		compared = true;
		assert.deepEqual(batched, each, "the same events, field for field, in the given order");
		assert.deepEqual(JSON.parse(lines[1] ?? ""), JSON.parse(lines.at(-1) ?? ""), "the same chain heads");
		for (const chain of ["accounting", "general"]) {
			const log = batched.filter((e) => e.chain === chain);
			assert.ok(log.length >= 3, `${chain} gets several of the list's events`);
			for (let i = 1; i < log.length; i++) assert.equal(log[i]?.prev_hash, log[i - 1]?.hash, `${chain} ${log[i]?.seq} links to the list's event before`);
		}
	}
	assert.ok(compared, "no attempt ran both within one second");
	const freeze = (on: boolean) => ok(sql(`update write_freeze set frozen = ${on};`, as("office_audit")));
	freeze(true);
	try {
		refused(sql(batch, as("office_control")), "55000", /append_events: writes are frozen/);
		refused(sql(single(list[0]!), as("office_control")), "55000", /append_event: writes are frozen/);
	} finally {
		freeze(false);
	}
	assert.equal(json<number>(sql("select count(*) from event;")), stored, "every append rolled back or was refused");
});

// 0048's append_events asks event_chain once per type for the events that name no action request. An event that names
// one is still asked about alone, so one type's events land on both chains, and an event of a type that needs a
// request is refused without one, wherever it comes in the list.
test("append_events picks each event's chain from its own action request, so one type's events land on both chains", () => {
	seed();
	const batch = (list: readonly [string, string][]) =>
		`select string_agg(x.chain, ' ' order by x.o) from append_events('${E}', '${P}', array[${list.map(() => `'${evt()}'`).join(", ")}]::text[], array[${list.map(([t]) => `'${t}'`).join(", ")}]::text[], array[${list.map(() => `'${B}'`).join(", ")}]::text[], array[${list.map(([, p]) => `'${p}'`).join(", ")}]::jsonb[]) with ordinality x(id, chain, seq, type, at, entity, business, actor, correlation, causation, policy_version, external_ref, payload, prev_hash, hash, o);`;
	const named = (req: string) => `{"action_request": "${req}"}`;
	const r = sql(`begin; ${batch([["task.created", "{}"], ["task.created", named(REQ)], ["task.created", '{"n": 2}'], ["action.requested", named(id("req", 2))], ["action.requested", named(REQ)]])} rollback;`, as("office_control"));
	ok(r);
	assert.equal(r.stdout.trim(), "general accounting general general accounting", "a refund's request puts its event on the accounting chain, and a mail's on the general one");
	refused(sql(batch([["action.requested", named(id("req", 2))], ["action.requested", "{}"]]), as("office_control")), "22023", /action\.requested needs an action_request in its payload/);
});

test("the rail-dependent types are the ones chainFor can move, and each needs an action_request that names a request of the same business, as does a provider.called that uses a capability", () => {
	seed();
	const needs = json<string[]>(sql("select json_agg(type order by type) filter (where needs_action_request) from event_type;"));
	assert.deepEqual(needs, [...matrix.action_request_types].sort());
	for (const type of inserterOf.keys()) if (needs.includes(type)) assert.notEqual(chainFor(type, true, accountingTypes), chainFor(type, false, accountingTypes), type);
	refused(sql(appendSql("action.executed", "", "chain", `{"request": "${REQ}"}`), as("office_executor")), "22023", /action\.executed needs an action_request in its payload/);
	refused(sql(appendSql("agent_run.started", "", "chain", `{"action_request": "${OTHER_REQ}"}`), as("office_runner")), "22023", /belongs to business biz_0+2 of entity ent_0+1, not business biz_0+1/);
	refused(sql(`select append_event('${evt()}', 'agent_run.started', '${id("ent", 2)}', '${B}', '${P}', '{"action_request": "${REQ}"}');`, as("office_runner")), "22023", /not business biz_0+1 of entity ent_0+2/);
	refused(sql(appendSql("action.requested", "", "chain", `{"action_request": "${id("req", 9)}"}`), as("office_control")), "22023", /action request req_0+9 does not exist/);
	assert.equal(sql(appendSql("agent_run.started", "", "chain", `{"action_request": "${REQ}"}`), as("office_runner")).stdout.trim(), "accounting");
	// 17-audit: a provider call that uses a capability, or that only a capability may make, belongs to its action
	// request, so a refund's lands in the accounting chain. A read, which no capability covers, records without one.
	const CON = id("con", 1);
	ok(sql(`insert into connector (id, business, provider, state) values ('${CON}', '${B}', 'stripe', 'live') on conflict do nothing;`));
	const called = (payload: object) => sql(appendSql("provider.called", "", "chain", JSON.stringify({ connector: CON, request_sha256: "0".repeat(64), ...payload })), as("office_executor"));
	for (const payload of [{ operation: "refund" }, { operation: "pause" }, { operation: "balance_transactions", capability: id("cap", 1) }, { operation: "balance_transactions", nonce: "n".repeat(32) }])
		refused(called(payload), "22023", /provider\.called needs an action_request in its payload/);
	// A row the rule cannot classify needs one too: another spelling of an operation, one that is not a string, and a
	// connector that is missing or unknown.
	for (const payload of [{ operation: "Refund" }, { operation: "refund " }, { operation: ["refund"] }, { operation: undefined }, { operation: "balance_transactions", connector: undefined }, { operation: "balance_transactions", connector: id("con", 9) }])
		refused(called(payload), "22023", /provider\.called needs an action_request in its payload/);
	assert.equal(called({ operation: "balance_transactions" }).stdout.trim(), "general");
	assert.equal(called({ operation: "checkout" }).stdout.trim(), "general");
	assert.equal(called({ operation: "refund", action_request: REQ, capability: id("cap", 1), nonce: "n".repeat(32) }).stdout.trim(), "accounting");
});

test("the database's hash function reproduces the two golden hashes of spec/audit/check.ts", () => {
	const types = ["action.requested", "approval.decided", "reservation.requested", "capability.issued", "provider.called", "action.executed", "agent.tool_called", "reservation.settled", "agent_run.finished", "audit.segment_written"];
	let log: Event[] = [];
	for (let i = 0; i < 20; i++)
		log = append(log, {
			chain: "accounting",
			id: `evt_${String(i).padStart(4, "0")}`,
			type: types[i % types.length] ?? "",
			at: `2026-11-29T10:${String(i).padStart(2, "0")}:00Z`,
			entity: "ent_launch",
			business: "biz_a",
			actor: i % 2 ? "gm@biz_a" : "executor",
			correlation: `task_${String(i >> 2).padStart(4, "0")}`,
			causation: i === 0 ? null : `evt_${String(i - 1).padStart(4, "0")}`,
			policy_version: "pol_0001",
			external_ref: i % 5 === 4 ? `ch_${i}` : null,
			payload: { amount_cents: 1000 + i, digest: `d${i}` },
		});
	const r = sql(`
		create temp table fx (like event);
		insert into fx select * from jsonb_populate_recordset(null::fx, '${JSON.stringify(log)}');
		do $$
		declare s bigint; prev text := repeat('0', 64);
		begin
			for s in select seq from fx order by seq loop
				update fx set prev_hash = prev where seq = s;
				update fx set hash = event_hash(row(fx.*)::event) where seq = s returning hash into prev;
			end loop;
		end $$;
		select string_agg(hash, ' ' order by seq) from fx;`);
	ok(r);
	const hashes = r.stdout.trim().split(" ");
	assert.equal(hashes[0], "7efd5f9c69af3077a67648da97ccec339eab2588a546b185fa19199fbcce5bac");
	assert.equal(hashes[19], "42835bc8d0e6ac054c04124d9f6b46bba5a6a78532efb327e9772d2171b58e2c");
	assert.deepEqual(hashes, log.map((e) => e.hash));
});

test("the database sorts keys by code point as chain.ts does, so a key outside the BMP hashes the same", () => {
	assert.match(readFileSync(new URL("../../docs/spec/17-audit-and-transcripts.md", import.meta.url), "utf8"), /Canonical JSON sorts object keys by code point,/);
	const [e] = append([], {
		chain: "general",
		id: "evt_0001",
		type: "task.created",
		at: "2026-11-29T10:00:00Z",
		entity: "ent_launch",
		business: null,
		actor: "control",
		correlation: null,
		causation: null,
		policy_version: "pol_0001",
		external_ref: null,
		payload: { "😀": 1, "！": 2, nested: { "😀": [3], "！": null } },
	});
	const r = sql(`
		create temp table fx (like event);
		insert into fx select * from jsonb_populate_recordset(null::fx, '${JSON.stringify([e])}');
		select canonical_json(payload) || ' ' || event_hash(row(fx.*)::event) from fx;`);
	ok(r);
	assert.equal(r.stdout.trim(), `{"nested":{"！":null,"😀":[3]},"！":2,"😀":1} ${e?.hash}`);
});

// 0036 renders an object's or array's scalar members in place instead of calling canonical_json for each. 0001's body,
// read from its migration, is the oracle: the same text for every code point in a key and in a string, for numbers and
// for nested values, and the same refusal, with the same message, for each number that is not a safe integer.
test("canonical_json gives the text 0001's canonical_json gives, for every code point and nested values, and refuses the same numbers", () => {
	const body = readFileSync(new URL("migrations/0001_schema.sql", import.meta.url), "utf8").match(/^create function canonical_json\(v jsonb\)[\s\S]*?^end \$\$;$/m)?.[0];
	assert.ok(body);
	const oracle = body.replace("create function canonical_json(", "create function pg_temp.canonical_0001(").replaceAll("public.canonical_json(", "pg_temp.canonical_0001(");
	assert.equal(oracle.match(/pg_temp\.canonical_0001\(/g)?.length, 3, "the oracle calls itself, not canonical_json");
	const nested = Array.from({ length: 300 }, (_, i) => ({ [`k${i}`]: [i, -i, `s${i}\t"\\`, { b: i % 2 === 0, a: null, [`é${i}`]: [[], {}, [{ x: [i] }]] }], "": i, "😀": "！" }));
	const bad = ["1.5", "-0.5", "9007199254740992", "-9007199254740992", "1e300", '{"a": 1, "b": [2, 2.5]}', '[1, {"z": 1.25, "a": 3.5}]', '{"b": 1.5, "a": 2.5}'];
	const corpus = sql(`${oracle}
		create function pg_temp.refusal(f text, v jsonb) returns text language plpgsql as $f$
		begin
			execute format('select %s($1)', f) using v;
			return 'none';
		exception when others then
			return sqlstate || ' ' || sqlerrm;
		end $f$;
		create temp table v as
		select jsonb_build_object(s, s, 'k', jsonb_build_array(s, c, -c, c * 1.0, true, false, null, '{}'::jsonb, '[]'::jsonb), 'n', -c * 1.00, 'm', c, 't', c % 2 = 0, 'z', null) as v
		from (select p / 128 as c, string_agg(chr(p), '' order by p) as s from generate_series(1, 1114111) p where p not between 55296 and 57343 group by p / 128) x
		union all select v from jsonb_array_elements('${JSON.stringify(nested)}') v
		union all select v::jsonb from unnest(array['0', '-0', '1.0', '1e2', '-7', '9007199254740991', '-9007199254740991', '"x"', 'true', 'null', '[]', '{}']) v;
		select json_build_object('n', count(*), 'differ', count(*) filter (where canonical_json(v) is distinct from pg_temp.canonical_0001(v))) from v;
		select json_agg(json_build_array(pg_temp.refusal('canonical_json', v::jsonb), pg_temp.refusal('pg_temp.canonical_0001', v::jsonb)) order by i) from unnest(array[${bad.map((b) => `'${b}'`).join(", ")}]) with ordinality b(v, i);`);
	ok(corpus);
	const [counts, refusals] = corpus.stdout.trim().split("\n");
	const runs = new Set<number>();
	for (let p = 1; p <= 0x10ffff; p++) if (p < 0xd800 || p > 0xdfff) runs.add(p >> 7);
	assert.deepEqual(JSON.parse(counts ?? ""), { n: runs.size + nested.length + 12, differ: 0 });
	const pairs = JSON.parse(refusals ?? "") as [string, string][];
	assert.equal(pairs.length, bad.length);
	for (const [now, then] of pairs) {
		assert.match(now, /^22023 canonical_json: \S+ is not a safe integer$/);
		assert.equal(now, then);
	}
});

// 0048 writes an event's members in place instead of building event_json() and canonicalizing it. 0001's event_json
// and event_hash, read from its migration, are the oracle: the same hash for every stored event, for every code point
// in every text member, for a null in each member, for nested payloads and for any at and seq, and the same refusal,
// with the same message, for each seq that is not a safe integer.
test("event_hash gives the hash 0001's event_hash gives, for every member, code point and null, and refuses the same seqs", () => {
	seed();
	ok(sql(appendSql("task.created"), as("office_control")));
	const src = readFileSync(new URL("migrations/0001_schema.sql", import.meta.url), "utf8");
	const body = (fn: string) => src.match(new RegExp(`^create function ${fn}\\(e event\\)[\\s\\S]*?;$`, "m"))?.[0] ?? "";
	const oracle = `${body("event_json")}\n${body("event_hash")}`
		.replace("create function event_json(", "create function pg_temp.event_json_0001(")
		.replace("create function event_hash(", "create function pg_temp.event_hash_0001(")
		.replace("canonical_json(event_json(e)", "canonical_json(pg_temp.event_json_0001(e)");
	assert.equal(oracle.match(/pg_temp\.event_json_0001\(/g)?.length, 2, "the oracle hashes with 0001's event_json, not event_json");
	const text = ["id", "chain", "type", "entity", "business", "actor", "correlation", "causation", "policy_version", "external_ref", "prev_hash"];
	const columns = json<string[]>(sql("select json_agg(attname order by attnum) from pg_attribute where attrelid = 'event'::regclass and attnum > 0 and not attisdropped;"));
	assert.deepEqual(columns.filter((c) => !text.includes(c)).sort(), ["at", "hash", "payload", "seq"], "every text member is in the corpus");
	const corpus = sql(`${oracle}
		create function pg_temp.refusal(f text, e event) returns text language plpgsql as $f$
		begin
			execute format('select %s($1)', f) using e;
			return 'none';
		exception when others then
			return sqlstate || ' ' || sqlerrm;
		end $f$;
		create temp table base as select row('evt_x', 'general', 7, 'task.created', '2026-11-29 10:00:00+00', 'ent_x', 'biz_x', 'office_control', 'task_x', 'evt_y', 'pol_x', 'ref', '{"n": 1}', repeat('0', 64), repeat('f', 64))::event as e;
		create temp table ev as
		select e from event e
		union all select jsonb_populate_record(b.e, (select jsonb_object_agg(c, s) from unnest(array[${text.map((c) => `'${c}'`).join(", ")}]) c)) from base b,
			(select string_agg(chr(p), '' order by p) as s from generate_series(1, 1114111) p where p not between 55296 and 57343 group by p / 128) x
		union all select jsonb_populate_record(b.e, jsonb_build_object(c, null)) from base b, unnest(array[${columns.map((c) => `'${c}'`).join(", ")}]) c
		union all select jsonb_populate_record(b.e, jsonb_build_object('payload', v)) from base b, (select jsonb_build_object('k', jsonb_build_array(1, -1, 'é\t"\\', true, null, '{}'::jsonb, '[]'::jsonb), 'z', jsonb_build_object('😀', '！', '', i)) as v from generate_series(1, 50) i) p
		union all select jsonb_populate_record(b.e, jsonb_build_object('at', a)) from base b, unnest(array['0044-03-15 12:00:00+00 BC', '1970-01-01 00:00:00+00', '2026-03-08 09:30:00-07', '9999-12-31 23:59:59+00']) a
		union all select jsonb_populate_record(b.e, jsonb_build_object('seq', s)) from base b, unnest(array[0, 1, -1, 9007199254740991, -9007199254740991]::bigint[]) s;
		select json_build_object('n', count(*), 'stored', count(*) filter (where (e).hash is not null and (e).hash = pg_temp.event_hash_0001(e)), 'differ', count(*) filter (where event_hash(e) is distinct from pg_temp.event_hash_0001(e))) from ev;
		select json_agg(json_build_array(pg_temp.refusal('event_hash', r), pg_temp.refusal('pg_temp.event_hash_0001', r)) order by s)
		from base b, unnest(array[9007199254740992, -9007199254740992, 9223372036854775807, -9223372036854775808]::bigint[]) s, jsonb_populate_record(b.e, jsonb_build_object('seq', s)) r;`);
	ok(corpus);
	const [counts, refusals] = corpus.stdout.trim().split("\n");
	const runs = new Set<number>();
	for (let p = 1; p <= 0x10ffff; p++) if (p < 0xd800 || p > 0xdfff) runs.add(p >> 7);
	const stored = json<number>(sql("select count(*) from event;"));
	assert.ok(stored > 0);
	assert.deepEqual(JSON.parse(counts ?? ""), { n: stored + runs.size + columns.length + 50 + 4 + 5, stored, differ: 0 }, "every stored event's hash is 0001's, and no event hashes differently");
	const pairs = JSON.parse(refusals ?? "") as [string, string][];
	assert.equal(pairs.length, 4);
	for (const [now, then] of pairs) {
		assert.match(now, /^22023 canonical_json: \S+ is not a safe integer$/);
		assert.equal(now, then);
	}
});

// 0048 checks an event's hash and prev_hash with a length and a character class instead of 0001's
// '^[0-9a-f]{64}$'. That regex is the oracle: a row stores exactly when it matches, for every code point in a
// 64-character value and for the lengths around 64, and a refused row names the column's check.
test("event stores a hash and a prev_hash exactly when 0001's '^[0-9a-f]{64}$' matches it", () => {
	seed();
	const r = sql(`begin;
		create temp table v as
		select v from unnest(array['', repeat('0', 63), repeat('a', 65), repeat('f', 128), repeat('0', 64) || E'\\n', E'\\n' || repeat('0', 64), repeat('é', 32), repeat('é', 64)]) v
		union all select repeat(chr(p), 64) from generate_series(1, 1114111) p where p not between 55296 and 57343 and (p < 256 or p % 997 = 0)
		union all select repeat('0', 63) || chr(p) from generate_series(1, 1114111) p where p not between 55296 and 57343 and p <> 48 and (p < 256 or p % 991 = 0);
		do $$
		declare x text; i int := 0; c text; stored int := 0; differ int := 0; wrong int := 0;
		begin
			for x in select v from v loop
				foreach c in array array['hash', 'prev_hash'] loop
					i := i + 1;
					begin
						insert into event (id, chain, seq, type, at, entity, business, actor, policy_version, payload, prev_hash, hash)
						values ('evt_' || lpad(i::text, 26, '9'), 'general', 900000000 + i, 'task.created', now(), '${E}', '${B}', 'test', '${P}', '{}',
							case when c = 'prev_hash' then x else repeat('0', 64) end, case when c = 'hash' then x else md5(i::text) || md5(i::text) end);
						stored := stored + 1;
						if not x ~ '^[0-9a-f]{64}$' then differ := differ + 1; end if;
					exception when check_violation then
						if x ~ '^[0-9a-f]{64}$' then differ := differ + 1; end if;
						declare k text; begin get stacked diagnostics k = constraint_name; if k <> 'event_' || c || '_check' then wrong := wrong + 1; end if; end;
					end;
				end loop;
			end loop;
			raise notice 'checked=% stored=% differ=% wrong=%', i, stored, differ, wrong;
		end $$;
		rollback;`);
	ok(r);
	const [, checked, stored, differ, wrong] = (/checked=(\d+) stored=(\d+) differ=(\d+) wrong=(\d+)/.exec(r.stderr) ?? []).map(Number);
	assert.ok(checked && checked > 5000, r.stderr);
	// The 16 values of one hex digit 64 times and the 15 of 63 zeros and another hex digit, each in both columns.
	assert.deepEqual({ stored, differ, wrong }, { stored: 2 * (16 + 15), differ: 0, wrong: 0 }, "a row stores only with 64 of 0 to 9 and a to f, and a refusal names its column's check");
});

test("G-68: UPDATE, DELETE and TRUNCATE on event fail for every role, by privilege and by trigger", () => {
	seed();
	ok(sql(appendSql("task.created"), as("office_control")));
	const statements = [`update event set payload = '{}'`, "delete from event", "truncate event cascade"];
	for (const role of matrix.roles)
		for (const s of statements) refused(sql(`${s};`, as(role)), "42501", /permission denied for table event/);
	for (const prefix of [OWNER, ""])
		for (const s of statements) refused(sql(`${s};`, prefix), "55000", /event is append-only/);
	assert.notEqual(sql("select count(*) from event;").stdout.trim(), "0");
});

test("G-21: no role can update a signed record, or an action request's digest or action", () => {
	const statements = [
		"update policy_version set document = '{}', signature = 'x'",
		"update delegation set limits = '{}', signature = 'x'",
		"update standing_authorization set caps = '{}', expires_at = now(), signature = 'x'",
		"update decision set outcome = 'rejected'",
		`update action_request set digest = '${"b".repeat(64)}'`,
		"update action_request set action = '{}'",
	];
	for (const role of matrix.roles) for (const s of statements) refused(sql(`${s} where false;`, as(role)), "42501", /permission denied for table/);
});

test("as office_runner, inserting into reservation fails, and office_control succeeds", () => {
	seed();
	const insert = (n: number) => `insert into reservation (id, action_request, amount_cents, business, vendor, category, approver, ceilings, requested_at) values ('${id("res", n)}', '${n === 1 ? REQ : id("req", 2)}', 4500, '${B}', 'vendor', 'tools', 'owner', '{}', now());`;
	refused(sql(insert(1), as("office_runner")), "42501", /permission denied for table reservation/);
	ok(sql(insert(2), as("office_control")));
});

test("restore_events refuses every caller but office_audit, and refuses while writes are open", () => {
	seed();
	ok(sql(appendSql("task.created"), as("office_control")));
	const last = json<Event>(sql(`select event_json(e) from event e where chain = 'general' order by seq desc limit 1;`));
	const { seq, prev_hash, hash, ...body } = last;
	const [, restored] = append([last], { ...body, id: evt(), type: "task.done", actor: `${REQUESTER}@office_control` });
	assert.ok(restored);
	const restoreOf = (rows: Event[]) => `select restore_events('${JSON.stringify(rows)}');`;
	const restore = restoreOf([restored]);
	const forged = (patch: Partial<Event>): Event => {
		const { hash, ...rest } = { ...restored, ...patch };
		return { ...rest, hash: patch.hash ?? hashOf(rest) };
	};
	const freeze = (on: boolean) => ok(sql(`update write_freeze set frozen = ${on};`, as("office_audit")));

	refused(sql(restore, as("office_audit")), "55000", /writes are open/);
	freeze(true);
	try {
		for (const role of matrix.roles.filter((r) => r !== "office_audit")) refused(sql(restore, as(role)), "42501", /permission denied for function restore_events/);
		for (const prefix of [OWNER, ""]) refused(sql(restore, prefix), "42501", /postgres may not restore events/);
		refused(sql(appendSql("task.created"), as("office_control")), "55000", /writes are frozen/);
		refused(sql(`select append_events('${E}', '${P}', array['${evt()}'], array['task.created'], array[null]::text[], array['{}']::jsonb[]);`, as("office_control")), "55000", /writes are frozen/);
		const bad: [Partial<Event>, RegExp][] = [
			[{ hash: "f".repeat(64) }, /the hash of evt_\w+ is not the hash of its fields/],
			[{ seq: restored.seq + 1 }, /has seq \d+, and the general chain is at seq \d+/],
			[{ prev_hash: "b".repeat(64) }, /does not link to the general chain head/],
			[{ type: "task.unknown" }, /unknown event type task\.unknown/],
			[{ type: "action.settled" }, /is on the general chain, and its type and payload put it on the other/],
			[{ payload: { action_request: REQ } }, /is on the general chain, and its type and payload put it on the other/],
			[{ actor: "forged@office_runner" }, /has actor forged@office_runner, and task\.done is inserted by office_control/],
			[{ actor: "office_runner" }, /has actor office_runner, and task\.done is inserted by office_control/],
			[{ actor: `${REQUESTER}@office_control@office_control` }, /has actor/],
			[{ at: "2099-01-01T00:00:00Z" }, /which is in the future or before the general chain head/],
			[{ at: "2020-01-01T00:00:00Z" }, /which is in the future or before the general chain head/],
		];
		for (const [patch, message] of bad) refused(sql(restoreOf([forged(patch)]), as("office_audit")), "22023", message);
		const r = sql(restore, as("office_audit"));
		ok(r);
		assert.equal(r.stdout.trim(), "1");
		refused(sql(`
			alter table event disable trigger event_append_only;
			update event set payload = '{"forged": true}' where chain = 'general' and seq = 1;
			alter table event enable trigger event_append_only;
			set session authorization office_audit;
			update write_freeze set frozen = false;`, "begin;"), "XX001", /the general chain breaks at seq 1/);
	} finally {
		freeze(false);
	}
	assert.equal(sql(`select event_hash(e) = hash and hash = '${restored?.hash}' from event e where id = '${restored?.id}';`).stdout.trim(), "t");
	ok(sql(appendSql("task.created"), as("office_control")));
});

test("a freeze waits for an append in flight, and an append in flight during a freeze fails", async () => {
	seed();
	try {
		const append = sqlAsync(`begin; ${appendSql("task.created")} select pg_sleep(1); commit;`, as("office_control"));
		await wait(300);
		refused(sql("set lock_timeout = '300ms'; update write_freeze set frozen = true;", as("office_audit")), "55P03", /lock timeout/);
		ok(await append);
		const freeze = sqlAsync("begin; update write_freeze set frozen = true; select pg_sleep(1); commit;", as("office_audit"));
		await wait(300);
		refused(sql(appendSql("task.created"), as("office_control")), "55000", /writes are frozen/);
		ok(await freeze);
	} finally {
		ok(sql("update write_freeze set frozen = false;", as("office_audit")));
	}
});

test("two concurrent appends to one chain commit in order under read committed, and the second gets 40001 under repeatable read", async () => {
	seed();
	const pair = (isolation: string) =>
		Promise.all([
			sqlAsync(`begin isolation level ${isolation}; select from event_type limit 1; ${appendSql("task.created", "", "seq")} select pg_sleep(1); commit;`, as("office_control")),
			sqlAsync(`begin isolation level ${isolation}; select from event_type limit 1; select pg_sleep(0.4); ${appendSql("task.created", "", "seq")} commit;`, as("office_control")),
		]);
	const [a, b] = await pair("read committed");
	ok(a);
	ok(b);
	assert.equal(Number(b.stdout.trim()), Number(a.stdout.trim()) + 1);
	const [c, d] = await pair("repeatable read");
	ok(c);
	refused(d, "40001", /could not serialize access/);
});

test("two transactions that append to both chains in opposite orders both commit, with no deadlock", async () => {
	seed();
	const [a, b] = await Promise.all([
		sqlAsync(`begin; ${appendSql("task.created")} select pg_sleep(0.5); ${appendSql("reservation.settled")} commit;`, as("office_control")),
		sqlAsync(`begin; ${appendSql("reservation.settled")} select pg_sleep(0.5); ${appendSql("task.created")} commit;`, as("office_control")),
	]);
	ok(a);
	ok(b);
	assert.deepEqual(`${a.stdout}\n${b.stdout}`.split("\n").filter(Boolean).sort(), ["accounting", "accounting", "general", "general"]);
});

test("an unbalanced journal entry or one with no postings fails at commit, and a balanced one commits", () => {
	seed();
	const source = sql("select id from event where chain = 'accounting' limit 1;").stdout.trim();
	const entry = (n: number, amounts: number[]) => `
		begin;
		insert into journal_entry values ('${id("jnl", n)}', '${E}', '2026-11-30', '2026-11', '${source}', '${P}', 'test');
		insert into posting (entry, line, account, amount_cents) values ${amounts.map((a, i) => `('${id("jnl", n)}', ${i + 1}, '1000', ${a})`).join(", ")};
		select 'inserted';
		commit;`;
	const bad = sql(entry(1, [4500, -4000]), as("office_control"));
	assert.match(bad.stdout, /inserted/, "the postings insert, and the check waits for commit");
	refused(bad, "23514", /does not balance: its postings sum to 500 cents/);
	ok(sql(entry(2, [4500, -4000, -500]), as("office_control")));
	assert.equal(sql(`select count(*) from posting where entry = '${id("jnl", 2)}';`).stdout.trim(), "3");
	assert.equal(sql(`select count(*) from journal_entry where id = '${id("jnl", 1)}';`).stdout.trim(), "0");
	refused(sql(`begin; insert into journal_entry values ('${id("jnl", 3)}', '${E}', '2026-11-30', '2026-11', '${source}', '${P}', 'empty'); commit;`, as("office_control")), "23514", /has 0 postings, and needs at least two/);
});

// PR-12b (S4, rv1 plant R13): 0027 gives the mail tasks already open their class, as its trigger gives new ones. The
// database is migrated from a copy of this package without 0027 and the grants.sql lines for its table, then mail tasks
// are added, then the real package migrates it.
test("0027 gives the mail tasks opened before it their class: inbound mail P0, a left draft P1, any other none", async () => {
	const db = `${name}_mail`;
	const copy = mkdtempSync(join(tmpdir(), "office-db-"));
	const here = new URL(".", import.meta.url).pathname;
	cpSync(here, copy, { recursive: true, filter: (f) => basename(f) !== "node_modules" && basename(f) !== "0027_scheduler.sql" });
	symlinkSync(join(here, "node_modules"), join(copy, "node_modules"));
	const grants = readFileSync(join(here, "grants.sql"), "utf8");
	writeFileSync(join(copy, "grants.sql"), grants.replace(/^grant [^\n]* fan_out_limit [^\n]*\n/gm, "").replace(/^insert into fan_out_limit [^;]*;\n/m, ""));
	ok(psql(admin, `create database ${db};`));
	try {
		const early = await migrateProcess(db, { from: copy });
		assert.equal(early.status, 0, early.stderr);
		const tasks = ["mail.inbound", "mail.draft_left", "support.note"].map((type, i) => `('${id("task", 900 + i)}', '${id("biz", 900)}', (select id from task_type where name = '${type}'), '${id("role", 900)}', now())`);
		ok(psql(at(db), `insert into entity values ('${id("ent", 900)}', 'Mail LLC');
			insert into business (id, entity, name) values ('${id("biz", 900)}', '${id("ent", 900)}', 'Mail Shop');
			insert into role values ('${id("role", 900)}', '${id("biz", 900)}', 'gm');
			insert into task_type (id, name, automation_level) values ('${id("tty", 900)}', 'mail.inbound', 'manual'), ('${id("tty", 901)}', 'mail.draft_left', 'manual'), ('${id("tty", 902)}', 'support.note', 'manual');
			insert into task (id, business, task_type, owner_role, deadline) values ${tasks.join(", ")};`));
		assert.deepEqual(await migrate(at(db)), ["0027_scheduler"]);
		assert.equal(psql(at(db), `select string_agg(y.name || '=' || coalesce(t.priority, 'none'), ',' order by t.id) from task t join task_type y on y.id = t.task_type;`).stdout.trim(), "mail.inbound=P0,mail.draft_left=P1,support.note=none");
	} finally {
		psql(admin, `drop database if exists ${db} with (force);`);
		rmSync(copy, { recursive: true, force: true });
	}
});

test("a decision whose approver is its requester fails by check constraint", () => {
	seed();
	const decide = (n: number, approver: string) => `insert into decision (id, action_request, requester, digest, approver, outcome, expires_at, policy_version) values ('${id("dec", n)}', '${REQ}', '${REQUESTER}', '${DIGEST}', '${approver}', 'approved', now() + interval '1 day', '${P}');`;
	refused(sql(decide(1, REQUESTER), as("office_control")), "23514", /approver_is_not_requester/);
	ok(sql(decide(2, APPROVER), as("office_control")));
});
