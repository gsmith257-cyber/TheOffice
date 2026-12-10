// What the office's live script and perf check need of Playwright, which comes from the machine, not the workspace
// (`npm install -g playwright` and `npx playwright install chromium`), and of the event log.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Harness } from "../harness.ts";

export type Locator = { focus(): Promise<void>; screenshot(o: { path: string }): Promise<unknown>; count(): Promise<number> };
export type Route = { abort(code: string): Promise<void>; fulfill(o: { status: number; contentType: string; body: string }): Promise<void> };
export type Page = {
	goto(url: string): Promise<unknown>;
	route(url: string, f: (r: Route) => Promise<void>): Promise<void>;
	unroute(url: string): Promise<void>;
	close(): Promise<void>;
	screenshot(o: { path: string; fullPage: boolean }): Promise<unknown>;
	locator(selector: string): Locator;
	evaluate<T>(expression: string): Promise<T>;
	waitForTimeout(ms: number): Promise<void>;
	keyboard: { press(key: string): Promise<void> };
	on(event: "pageerror", f: (e: Error) => void): void;
	on(event: "request", f: (r: { url(): string }) => void): void;
};
export type Browser = { newContext(o: object): Promise<{ newPage(): Promise<Page> }>; close(): Promise<void> };

const require = createRequire(import.meta.url);
export function chromium(): { launch(): Promise<Browser> } {
	try {
		return require("playwright").chromium;
	} catch {
		const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
		return createRequire(join(root, "noop.js"))("playwright").chromium;
	}
}

// Polls an expression in the page until it is true. The console's content security policy forbids eval, which
// Playwright's waitForFunction needs, while evaluate goes through the debugging protocol.
export async function until(page: Page, expression: string, ms = 5000): Promise<void> {
	for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(25)) if (await page.evaluate<boolean>(expression)) return;
	throw new Error(`timed out after ${ms} ms waiting for ${expression}`);
}

// Script errors on any page, which the scripts check are none.
export const pageErrors: Error[] = [];

// A page signed in as the fixture owner through the fake tenant, on the office.
export async function officePage(browser: Browser, base: string, o: object): Promise<Page> {
	const page = await (await browser.newContext(o)).newPage();
	page.on("pageerror", (e) => pageErrors.push(e));
	await page.goto(`${base}/signin`);
	await page.goto(`${base}/office`);
	return page;
}

// Appends one event as the process that owns its type, with the role on the envelope and the task as correlation.
export function appender(w: Harness, runner: { query(sql: string, v: unknown[]): Promise<{ rows: { seq: string }[] }> }) {
	let policy: string | null = null;
	return async (type: string, task: TaskId | null, role: RoleId | null, business: string | null, payload: object = {}) => {
		policy ??= (await w.s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id as string;
		const pool = type.startsWith("agent_run.") ? runner : w.s.control;
		return (await pool.query("select (append_event($1, $2, $3, $4, $5, $6, $7, $8)).seq", [newId("event"), type, w.entity, business, policy, { ...(task ? { task } : {}), ...payload }, role, task])).rows[0];
	};
}
