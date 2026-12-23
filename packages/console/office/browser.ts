// What the office's live script and perf check share: a signed-in page, a wait, and the event log.
import pg from "pg";
import type { Browser, BrowserContextOptions, Page } from "playwright-core";
import { type BusinessId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Harness } from "../harness.ts";

// Polls an expression in the page until it is true. The console's content security policy forbids eval, which
// Playwright's waitForFunction needs, while evaluate goes through the debugging protocol.
export async function until(page: Page, expression: string, ms = 5000): Promise<void> {
	for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(25)) if (await page.evaluate(expression)) return;
	throw new Error(`timed out after ${ms} ms waiting for ${expression}`);
}

// Script errors on any page, which the scripts check are none.
export const pageErrors: Error[] = [];

// A page signed in as the fixture owner through the fake tenant, on the office.
export async function officePage(browser: Browser, base: string, o: BrowserContextOptions): Promise<Page> {
	const page = await (await browser.newContext(o)).newPage();
	page.on("pageerror", (e) => pageErrors.push(e));
	await page.goto(`${base}/signin`);
	await page.goto(`${base}/office`);
	return page;
}

// The runner's own database role, which appends the events of a run.
export function runnerPool(w: Harness): pg.Pool {
	const url = new URL(w.s.url);
	url.username = "office_runner";
	return new pg.Pool({ connectionString: url.toString(), max: 2 });
}

// Appends one event as the process that owns its type, with the role on the envelope and the task as correlation.
export function appender(w: Harness, runner: pg.Pool) {
	let policy: string | null = null;
	return async (type: string, task: TaskId | null, role: RoleId | null, business: string | null, payload: object = {}) => {
		policy ??= (await w.s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id as string;
		const pool = type.startsWith("agent_run.") ? runner : w.s.control;
		return (await pool.query("select (append_event($1, $2, $3, $4, $5, $6, $7, $8)).seq", [newId("event"), type, w.entity, business, policy, { ...(task ? { task } : {}), ...payload }, role, task])).rows[0];
	};
}

// A morning at the office: a role at each kind of desk, and work already on the floors of both businesses.
export async function morning(w: Harness, append: ReturnType<typeof appender>) {
	const [ledger, quiet] = w.businesses as [BusinessId, BusinessId];
	const role = async (name: string, business: BusinessId | null) => {
		const id = newId("role") as RoleId;
		await w.s.admin.query("insert into role values ($1, $2, $3)", [id, business, name]);
		return id;
	};
	const r = { gm: w.role.gm, worker: w.role.worker, ceo: w.role.ceo, controller: w.role.controller, support: await role("support", ledger), gm2: await role("gm", quiet), designer: await role("designer", quiet), research: await role("research-lead", null), compliance: await role("compliance", null) };
	const task = async (type: string, owner: RoleId, business: BusinessId | null) => {
		const id = newId("task") as TaskId;
		const tty = (await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'manual') on conflict (name) do update set name = excluded.name returning id", [newId("task_type"), type])).rows[0].id;
		await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 hours')", [id, business, tty, owner]);
		await append("task.created", id, owner, business);
		return id;
	};
	const review = await task("venture.daily_review", r.gm, ledger);
	await append("task.claimed", review, r.gm, ledger);
	await append("agent_run.started", review, r.gm, ledger);
	const reply = await task("support.reply", r.support, ledger);
	await append("task.claimed", reply, r.support, ledger);
	await append("task.waiting", reply, r.support, ledger);
	const pricing = await task("pricing.experiment", r.gm2, quiet);
	await append("task.claimed", pricing, r.gm2, quiet);
	const landing = await task("design.landing_refresh", r.designer, quiet);
	await task("research.weekly_review", r.research, null);
	const close = await task("finance.monthly_close", r.controller, null);
	await append("task.claimed", close, r.controller, null);
	await append("agent_run.started", close, r.controller, null);
	await task("compliance.refund_policy", r.compliance, null);
	await task("capital.memo", r.ceo, null);
	return { ledger, quiet, r, task, review, reply, pricing, landing, close };
}
