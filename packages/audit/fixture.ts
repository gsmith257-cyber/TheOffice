// A throwaway database and store for the audit job's database tests. DATABASE_URL names a superuser on a server that
// trusts local logins, as CI's postgres service and the builder's clusters do.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { newId } from "../core/ids.ts";
import { DEFAULT_URL, migrate } from "../db/migrate.ts";
import { fileStore, type Retention } from "./store.ts";

export const ADMIN = process.env.DATABASE_URL ?? DEFAULT_URL;
const urlFor = (db: string, user?: string) => {
	const u = new URL(ADMIN);
	u.pathname = `/${db}`;
	if (user) u.username = user;
	return u.toString();
};

export type Scratch = Awaited<ReturnType<typeof scratch>>;

export async function scratch(tag: string, retention: Retention = { accounting: 2557, general: 365, "insights-activity-logs": 365, runs: 30 }) {
	const name = `office_audit_${tag}_${process.pid}`;
	const root = new pg.Client({ connectionString: ADMIN });
	await root.connect();
	await root.query(`drop database if exists ${name} with (force)`);
	await root.query(`create database ${name}`);
	await root.end();
	await migrate(urlFor(name));
	const pools = { admin: new pg.Pool({ connectionString: urlFor(name), max: 4 }), audit: new pg.Pool({ connectionString: urlFor(name, "office_audit"), max: 4 }), control: new pg.Pool({ connectionString: urlFor(name, "office_control"), max: 4 }) };
	// The forced drop ends any session a pool still holds; that is the end of the test, not a failure.
	for (const p of Object.values(pools)) p.on("error", () => {});
	const dir = mkdtempSync(join(tmpdir(), `audit-${tag}-`));
	const clock = { now: new Date() };
	const store = fileStore(dir, retention, () => clock.now);
	const entity = newId("legal_entity");
	const role = newId("role");
	await pools.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await pools.admin.query("insert into policy_version values ($1, $2, 1, '{}', 'fixture')", [newId("policy_version"), entity]);
	await pools.admin.query("insert into role values ($1, null, 'owner')", [role]);
	return {
		...pools,
		store,
		clock,
		entity,
		role,
		ctx: { db: pools.audit, store, entity },
		// The scratch database's URL for `user`, for a pool a test builds itself.
		url: (user: string) => urlFor(name, user),
		// Append `n` events of `type` through control, each with a distinct payload.
		async events(n: number, type = "task.created"): Promise<void> {
			for (let i = 0; i < n; i++) await pools.control.query("select append_event($1, $2, $3, null, (select id from policy_version where entity = $3), $4)", [newId("event"), type, entity, JSON.stringify({ amount_cents: 1000 + i, digest: `d${i}` })]);
		},
		async drop() {
			await Promise.all(Object.values(pools).map((p) => p.end()));
			rmSync(dir, { recursive: true, force: true });
			const r = new pg.Client({ connectionString: ADMIN });
			await r.connect();
			await r.query(`drop database if exists ${name} with (force)`);
			await r.end();
		},
	};
}

// The SQLSTATE and message a statement was refused with.
export async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string }> {
	try {
		await p;
	} catch (e) {
		return { code: (e as { code: string }).code, message: (e as Error).message };
	}
	throw new Error("the statement was not refused");
}
