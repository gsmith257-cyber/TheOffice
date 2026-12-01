// Build plan PR-09, Live: Playwright drives the console in Chromium through sign-in, approve, stop and resume, and a
// policy change, checks each step in the database, and writes the screenshots in live/screenshots/. It runs on a
// throwaway database with the fake Entra tenant, so no real tenant or credential is involved.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/live/console.live.ts
// Playwright and its Chromium come from the machine, not the workspace: `npm install -g playwright` and
// `npx playwright install chromium` once, or a runner image that has them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { newId } from "../../core/ids.ts";
import { harness, type Vendor } from "../harness.ts";

type Locator = { click(): Promise<void>; fill(v: string): Promise<void>; first(): Locator; textContent(): Promise<string | null>; waitFor(): Promise<void> };
type Page = {
	goto(url: string): Promise<unknown>;
	screenshot(o: { path: string; fullPage: boolean }): Promise<unknown>;
	locator(selector: string): Locator;
	getByRole(role: string, o: { name: string | RegExp; exact?: boolean }): Locator;
	getByText(text: string): Locator;
	waitForURL(url: RegExp): Promise<void>;
	inputValue(selector: string): Promise<string>;
	on(event: "pageerror", f: (e: Error) => void): void;
};
type Browser = { newContext(o: object): Promise<{ newPage(): Promise<Page> }>; close(): Promise<void>; version(): string };
const require = createRequire(import.meta.url);
function playwright(): { chromium: { launch(): Promise<Browser> } } {
	try {
		return require("playwright");
	} catch {
		const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
		return createRequire(join(root, "noop.js"))("playwright");
	}
}

const shots = new URL("./screenshots/", import.meta.url).pathname;
mkdirSync(shots, { recursive: true });

const w = await harness("live");
const browser = await playwright().chromium.launch();
const steps: string[] = [];
try {
	// A realistic week: six renewals wait on the owner, three owner exceptions, one of them older than 7 days, and
	// two reserved renewals.
	const vendors: Vendor[] = ["example-analytics", "example-search", "example-hosting", "example-backup", "example-storage", "example-analytics"];
	const requests = [];
	for (const v of vendors) requests.push(await w.submit(v));
	// Two renewals the owner approved last week are reserved, so some cash is committed.
	for (const v of ["example-hosting", "example-search"] as const) {
		const r = await w.submit(v);
		const now = new Date().toISOString() as never;
		assert.ok((await w.a.decide({ request: r.request, approver: w.role.owner, outcome: { outcome: "approved", expires_at: w.purchase().expires_at as never }, at: now })).ok);
		assert.ok((await w.a.reserve({ request: r.request, at: now })).ok);
	}
	const acts: [number, string, number][] = [
		[0, "Confirm the analytics renewal the CEO escalated", 0],
		[3, "Open the backup vendor account: packet attached", 9],
		[4, "Confirm the storage plan change made in the provider portal", 1],
	];
	for (const [i, act, daysAgo] of acts)
		await w.s.admin.query("insert into owner_exception (id, business, deadline, act, action_request, opened_at) values ($1, $2, now() + interval '7 days', $3, $4, now() - make_interval(days => $5))", [
			newId("owner_exception"),
			w.businesses[0],
			act,
			requests[i]?.request,
			daysAgo,
		]);

	const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
	const page = await ctx.newPage();
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.message));
	const shot = async (name: string, note: string) => {
		await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
		steps.push(`${name}: ${note}`);
	};

	await page.goto(`${w.base}/`);
	await shot("01-sign-in", "the console asks the owner to sign in with Microsoft");
	await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
	await page.waitForURL(/\/$/);
	assert.match((await page.locator('[data-field="freeCash"]').first().textContent()) ?? "", /^\$[\d,]+\.\d\d$/);
	await shot("02-cash", "signed in through the fake Entra tenant: free cash, the cash strip, envelopes, limits, businesses");

	await page.goto(`${w.base}/key`);
	await page.locator('textarea[name="pkcs8"]').fill(w.owner.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"));
	await page.getByRole("button", { name: "Store in this browser" }).click();
	await page.getByText("A signing key is stored in this browser.").waitFor();
	await shot("03-signing-key", "the owner key is stored in the browser as a non-extractable WebCrypto key");

	await page.goto(`${w.base}/approvals`);
	await shot("04-approvals", "six requests wait on the owner, soonest to expire first");
	const first = requests[0]?.request as string;
	await page.locator(`tr[id="${first}"] button[value="approved"]`).click();
	await page.waitForURL(/\/approvals\?done=/);
	assert.equal((await w.s.admin.query("select state from action_request where id = $1", [first])).rows[0].state, "approved");
	await shot("05-approved", "approved: control recorded the owner's decision, and the request left the inbox");

	await page.goto(`${w.base}/batch`);
	await shot("06-weekly-batch", "the weekly batch: the item older than 7 days first, then by blocked value, with the owner-minute timer");

	await page.goto(`${w.base}/`);
	await page.getByRole("button", { name: `Stop ${w.names[1]}` }).click();
	await page.waitForURL(/\/\?done=/);
	const hold = (await w.s.admin.query("select id from hold where class = 'stop' and scope_ref = $1 and released_at is null", [w.businesses[1]])).rows[0]?.id;
	assert.ok(hold, "control placed the stop");
	await shot("07-stopped", `${w.names[1]} is stopped: a banner on every page, the stop listed with its time`);
	await page.getByRole("button", { name: `Resume ${w.names[1]}` }).first().click();
	await page.waitForURL(/\/\?done=/);
	assert.equal((await w.s.admin.query("select count(*)::int as n from event where type = 'owner.resume' and payload ->> 'hold' = $1", [hold])).rows[0].n, 1);
	await shot("08-resumed", `${w.names[1]} runs again, and control recorded owner.resume`);

	await page.goto(`${w.base}/policy`);
	const doc = JSON.parse(await page.inputValue("#document"));
	await page.locator("#document").fill(JSON.stringify({ ...doc, free_cash_shares_bps: { ...doc.free_cash_shares_bps, pilot: 4999 } }, null, 2));
	await page.getByRole("button", { name: "Preview" }).click();
	assert.match((await page.locator(".banner.refused").textContent()) ?? "", /free_cash_shares_bps must sum to 10000/);
	await shot("09-policy-refused", "a policy whose shares sum to 9,999 is refused before anything is signed");
	const next = { ...doc, reserve: { ...doc.reserve, floor_cents: 25_000 }, single_action_limits: { ...doc.single_action_limits, ceo: { share_of_free_cash_bps: 3000, max_cents: 40_000 } } };
	await page.locator("#document").fill(JSON.stringify(next, null, 2));
	await page.getByRole("button", { name: "Preview" }).click();
	await shot("10-policy-preview", "the proposal side by side with the current policy: each figure is derive() over today's state");
	const before = (await w.s.admin.query("select max(version)::int as v from policy_version where entity = $1", [w.entity])).rows[0].v;
	await page.getByRole("button", { name: "Sign and submit" }).click();
	await page.waitForURL(/\/policy\?done=/);
	const after = await w.s.admin.query("select version, document from policy_version where entity = $1 order by version desc limit 1", [w.entity]);
	assert.equal(after.rows[0].version, before + 1);
	assert.equal(after.rows[0].document.single_action_limits.ceo.max_cents, 40_000);
	await shot("11-policy-published", "signed in the browser with the owner key; control verified it and published the new version");

	await page.goto(`${w.base}/standing`);
	await shot("12-standing", "the standing authorization editor");

	const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })).newPage();
	await phone.goto(`${w.base}/signin`);
	await phone.waitForURL(/\/$/);
	await phone.screenshot({ path: join(shots, "13-cash-phone.png"), fullPage: true });
	steps.push("13-cash-phone: the cash view and the stop buttons at phone width");

	assert.deepEqual(errors, [], "no script errors in the pages");
	console.log(JSON.stringify({ chromium: browser.version(), screenshots: shots, steps }, null, 2));
} finally {
	await browser.close();
	await w.close();
}
