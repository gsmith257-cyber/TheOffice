// Throwaway databases and fixture rows for the treasury's database tests and scripts. DATABASE_URL must name a
// superuser on a server that trusts local logins, as CI's postgres service and the builder's clusters do.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { newId, type ActionRequestId, type BusinessId, type ExperimentId, type LegalEntityId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { DEFAULT_URL, migrate } from "../../db/migrate.ts";
import { openTreasury, treasury, type Treasury } from "./treasury.ts";

export const ADMIN = process.env.DATABASE_URL ?? DEFAULT_URL;
const urlFor = (base: string, db: string, user?: string) => {
	const u = new URL(base);
	u.pathname = `/${db}`;
	if (user) u.username = user;
	return u.toString();
};

export type Scratch = { url: string; admin: pg.Pool; control: pg.Pool; drop(): Promise<void> };

// pool.end() resolves once it has asked each idle client to close, before the server has closed them. Wait for
// each client's "remove", or the forced drop terminates a backend that is still open and its client throws 57P01.
export async function close(pool: pg.Pool): Promise<void> {
	let open = pool.totalCount;
	const closed = new Promise<void>((resolve) => (open ? pool.on("remove", () => --open || resolve()) : resolve()));
	await pool.end();
	await closed;
}

// A new database migrated from packages/db/migrations, and pools for the superuser and for office_control.
export async function scratch(tag: string): Promise<Scratch> {
	const name = `office_treasury_${tag}_${process.pid}`;
	const root = new pg.Client({ connectionString: ADMIN });
	await root.connect();
	await root.query(`drop database if exists ${name} with (force)`);
	await root.query(`create database ${name}`);
	await root.end();
	const url = urlFor(ADMIN, name);
	await migrate(url);
	const admin = new pg.Pool({ connectionString: url, max: 4 });
	const control = new pg.Pool({ connectionString: urlFor(ADMIN, name, "office_control"), max: 40 });
	return {
		url,
		admin,
		control,
		async drop() {
			await Promise.all([close(admin), close(control)]);
			const r = new pg.Client({ connectionString: ADMIN });
			await r.connect();
			await r.query(`drop database if exists ${name} with (force)`);
			await r.end();
		},
	};
}

// Sessions on a scratch database as `user`, at most `max` at once.
export const poolAs = (s: Pick<Scratch, "url">, user: string, max: number) => new pg.Pool({ connectionString: urlFor(s.url, new URL(s.url).pathname.slice(1), user), max });

// `max` sessions as `user`, for a test that races a call on them against a stall. `race` returns the call's answer, or
// "stalled" once `ms` pass first, and then ends the pool's sessions: a stalled call's transaction sits idle while it
// holds the chain heads, and every later test of the file would wait on them. The stalled call keeps its client, so
// close the pool only when nothing stalled.
export function stallPool(s: Pick<Scratch, "url" | "admin">, user: string, max: number, options?: string) {
	const name = `stall_${randomBytes(6).toString("hex")}`;
	const u = new URL(urlFor(s.url, new URL(s.url).pathname.slice(1), user));
	u.searchParams.set("application_name", name);
	const pool = new pg.Pool({ connectionString: u.toString(), max, options });
	// An ended session's client has no query to fail, so it emits the error, which with no listener stops the test file.
	pool.on("connect", (c) => c.on("error", () => {}));
	pool.on("error", () => {});
	return {
		pool,
		async race<T>(call: Promise<T>, ms = 10_000): Promise<T | "stalled"> {
			const r = await Promise.race([call, new Promise<"stalled">((done) => setTimeout(() => done("stalled"), ms).unref())]);
			if (r === "stalled") await s.admin.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1", [name]);
			return r;
		},
	};
}

// `pool`, whose clients run each statement through `query`, given the client it would run on: a test fails a
// transaction's commit this way.
export const through = (pool: pg.Pool, query: (c: pg.PoolClient, sql: string, p?: unknown[]) => Promise<unknown>) =>
	({
		query: (sql: string, p?: unknown[]) => pool.query(sql, p),
		connect: async () => {
			const c = await pool.connect();
			return new Proxy(c, { get: (t, k) => (k === "query" ? (sql: string, p?: unknown[]) => query(t, sql, p) : typeof (t as never)[k] === "function" ? ((t as never)[k] as (...a: unknown[]) => unknown).bind(t) : (t as never)[k]) });
		},
	}) as unknown as pg.Pool;
// A pool whose transactions fail at their commit.
export const failingCommit = (pool: pg.Pool) => through(pool, (c, sql, p) => (sql === "commit" ? Promise.reject(new Error("fixture: the commit failed")) : c.query(sql, p)));

// The treasury vectors' policy, which is the launch policy.
export const vectors = JSON.parse(readFileSync(new URL("../../../spec/treasury/vectors.json", import.meta.url), "utf8")) as { policy: unknown; scenarios: { scenario: string; steps: unknown[] }[] };

export const at = (iso: string) => iso as Instant;
export const hoursAfter = (t: Instant, h: number) => new Date(Date.parse(t) + h * 3_600_000).toISOString() as Instant;

// An entity with a signed policy and an open treasury, and helpers that insert the rows a purchase hangs off.
export async function world(s: Scratch, policy: unknown = vectors.policy) {
	const entity = newId("legal_entity") as LegalEntityId;
	const role = newId("role") as RoleId;
	const taskType = newId("task_type");
	const policyId = newId("policy_version");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [policyId, entity, policy]);
	await s.admin.query("insert into role values ($1, null, 'gm')", [role]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [taskType]);
	await openTreasury(s.control, entity);
	const tasks = new Map<string, string>();
	return {
		entity,
		role,
		policyId,
		t: treasury(s.control, entity) as Treasury,
		async business(): Promise<BusinessId> {
			const id = newId("business") as BusinessId;
			await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [id, entity]);
			const task = newId("task");
			await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, id, taskType, role]);
			tasks.set(id, task);
			return id;
		},
		// Null: a request of company hosting, whose task names no business (docs/spec/05-treasury.md#approval-limits).
		async actionRequest(business: BusinessId | null): Promise<ActionRequestId> {
			if (business === null && !tasks.has("company")) {
				const task = newId("task");
				await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, null, $2, $3, now() + interval '1 day')", [task, taskType, role]);
				tasks.set("company", task);
			}
			const id = newId("action_request") as ActionRequestId;
			await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, '{}', 'approved')", [id, tasks.get(business ?? "company"), role, randomBytes(32).toString("hex")]);
			return id;
		},
		async experiment(business: BusinessId): Promise<ExperimentId> {
			const id = newId("experiment") as ExperimentId;
			await s.admin.query("insert into experiment values ($1, $2, 'fixture')", [id, business]);
			return id;
		},
	};
}
export type World = Awaited<ReturnType<typeof world>>;

// Sync the bank feed, deposit cents and review, all at one instant, as the opening-funding vector does.
export async function fund(w: World, cents: number, t: Instant, review = true): Promise<void> {
	const events = [
		{ type: "feed.synced", id: `${w.entity}/feed`, at: t },
		{ type: "deposit.cleared", id: `${w.entity}/deposit`, amount: cents, at: t },
		...(review ? [{ type: "treasury.reviewed", id: `${w.entity}/review`, at: t }] : []),
	];
	for (const e of events) {
		const o = await w.t.post(e as never);
		if (o.kind !== "applied") throw new Error(`funding ${w.entity}: ${e.type} was ${JSON.stringify(o)}`);
	}
}
