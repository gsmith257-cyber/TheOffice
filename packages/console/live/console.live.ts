// Build plan PR-09, Live: Playwright drives the console in Chromium through sign-in, passkey enrollment with
// Chromium's virtual authenticator, approve, the weekly batch's owner minutes, each stop scope and its resume, a
// passkey-signed policy change, recovery from a lost passkey with the owner key, and the owner accepting a result on
// the Results page. It checks each step in the
// database and writes the screenshots in live/screenshots/. It runs on a throwaway database with the fake Entra
// tenant, so no real tenant or credential is involved.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/live/console.live.ts
// Playwright and its Chromium come from the machine, not the workspace: `npm install -g playwright` and
// `npx playwright install chromium` once, or a runner image that has them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { OWNER_DECISION_IDS } from "../../core/authority/owner-decisions.ts";
import { newId } from "../../core/ids.ts";
import { harness, type Vendor } from "../harness.ts";

type Locator = { click(): Promise<void>; fill(v: string): Promise<void>; first(): Locator; nth(i: number): Locator; locator(selector: string): Locator; textContent(): Promise<string | null>; waitFor(): Promise<void>; selectOption(v: string): Promise<unknown>; setInputFiles(path: string): Promise<void> };
type Cdp = { send(method: string, params?: object): Promise<Record<string, unknown>> };
type Page = {
	goto(url: string): Promise<unknown>;
	reload(): Promise<unknown>;
	screenshot(o: { path: string; fullPage: boolean }): Promise<unknown>;
	locator(selector: string): Locator;
	getByRole(role: string, o: { name: string | RegExp; exact?: boolean }): Locator;
	getByLabel(text: string): Locator;
	getByText(text: string | RegExp): Locator;
	waitForURL(url: RegExp): Promise<void>;
	inputValue(selector: string): Promise<string>;
	on(event: "pageerror", f: (e: Error) => void): void;
	evaluate(expression: string): Promise<unknown>;
	clock: { install(o?: object): Promise<void>; runFor(ms: number): Promise<void> };
	mouse: { move(x: number, y: number): Promise<void> };
};
type Context = { newPage(): Promise<Page>; newCDPSession(p: Page): Promise<Cdp>; addInitScript(script: string): Promise<void> };
type Browser = { newContext(o: object): Promise<Context>; close(): Promise<void>; version(): string };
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

const w = await harness("live", { enrolled: false });
const browser = await playwright().chromium.launch();
const steps: string[] = [];
try {
	// A realistic week: six renewals wait on the owner, three owner exceptions, one of them older than 7 days, and
	// two reserved renewals.
	const vendors: Vendor[] = ["example-analytics", "example-search", "example-hosting", "example-backup", "example-storage", "example-analytics"];
	const requests = [];
	for (const v of vendors) requests.push(await w.submit(v));
	for (const v of ["example-hosting", "example-search"] as const) {
		const r = await w.submit(v);
		const now = new Date().toISOString() as never;
		assert.ok((await w.a.decide({ request: r.request, approver: w.role.owner, outcome: { outcome: "approved", expires_at: w.purchase().expires_at as never }, at: now })).ok);
		assert.ok((await w.a.reserve({ request: r.request, at: now })).ok);
	}
	const acts: [number, string, number][] = [
		[1, "Confirm the search renewal the CEO escalated", 0],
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
	// Each page notes the user verification it asks of the authenticator, so the run can check what the browser asked.
	await ctx.addInitScript(`{
		const get = navigator.credentials.get.bind(navigator.credentials);
		window.asked = [];
		navigator.credentials.get = (o) => (window.asked.push(o?.publicKey?.userVerification), get(o));
	}`);
	const page = await ctx.newPage();
	// Chromium's virtual authenticator stands in for the owner's device: it holds the passkey and verifies the user.
	const cdp = await ctx.newCDPSession(page);
	await cdp.send("WebAuthn.enable");
	const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
		options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
	});
	// The batch page's clock runs on Playwright's fake time, so minutes pass in a moment.
	await page.clock.install();
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.message));
	const shot = async (name: string, note: string) => {
		await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
		steps.push(`${name}: ${note}`);
	};
	const banner = async (text: RegExp) => assert.match((await page.locator(".banner.done").textContent()) ?? "", text);
	const count = async (sql: string, args: unknown[]) => (await w.s.admin.query(sql, args)).rows[0].n as number;

	await page.goto(`${w.base}/`);
	await shot("01-sign-in", "the console asks the owner to sign in with Microsoft");
	await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
	await page.waitForURL(/\/$/);
	assert.match((await page.locator('[data-field="freeCash"]').first().textContent()) ?? "", /^\$[\d,]+\.\d\d$/);
	await shot("02-cash", "signed in through the fake Entra tenant: free cash, the cash strip, envelopes, limits, businesses, stops");

	// Enrollment: the owner creates a passkey; the operator signs the record the page shows with the owner key, and the
	// owner pastes the signed record back.
	await page.goto(`${w.base}/passkey`);
	await page.getByRole("button", { name: "Create a passkey" }).click();
	await page.getByText("Passkey created.").waitFor();
	const record = JSON.parse((await page.locator("pre[data-passkey-record]").textContent()) ?? "");
	const enrolled = (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials as { credentialId: string }[];
	assert.equal(enrolled.length, 1);
	await shot("03-passkey", "the owner created a passkey in the authenticator; the page shows only its public record, for the operator to sign with the owner key");
	await page.locator("#document").fill(w.operatorSigns(record));
	await page.getByRole("button", { name: "Enroll" }).click();
	await banner(/^Enrolled\./);

	await page.goto(`${w.base}/approvals`);
	await shot("04-approvals", "six requests wait on the owner, soonest to expire first");
	const first = requests[0]?.request as string;
	await page.locator(`tr[id="${first}"] button[value="approved"]`).click();
	await banner(/^Approved/);
	assert.equal((await w.s.admin.query("select state from action_request where id = $1", [first])).rows[0].state, "approved");
	await shot("05-approved", "approved: control recorded the owner's decision, and the request left the inbox");

	// Owner minutes: twenty seconds on one item, then two and a half minutes of activity on another and ten idle
	// minutes, then a reload. Each item counts only its own open, active time.
	await page.goto(`${w.base}/batch`);
	const items = page.locator("li[data-exception]");
	const clock = async (i: number) => {
		const [m, s] = ((await items.nth(i).locator(".timer output").textContent()) ?? "").split(":").map(Number);
		return (m ?? 0) * 60 + (s ?? 0);
	};
	await items.nth(1).locator("summary").click();
	await page.mouse.move(120, 300);
	await page.clock.runFor(20_000);
	const glance = await clock(1);
	assert.ok(glance >= 19 && glance <= 25, `the glanced item counted ${glance} s`);
	await items.nth(0).locator("summary").click();
	for (let i = 0; i < 3; i++) {
		await page.mouse.move(200 + i * 40, 300);
		await page.clock.runFor(50_000);
	}
	await page.clock.runFor(600_000);
	const seconds = await clock(0);
	const counted = (await items.nth(0).locator(".timer output").textContent()) ?? "";
	assert.ok(seconds >= 150 && seconds <= 211, `counted ${counted}: the activity plus at most a minute of idle`);
	assert.equal(await clock(1), glance, "a closed item's clock stops");
	await shot("06-weekly-batch", `the weekly batch, oldest past 7 days first, then by blocked value; the open item's clock reads ${counted} after 2.5 active and 10 idle minutes`);
	await page.reload();
	assert.equal(await clock(0), seconds, "a reload keeps the count and adds nothing");
	// The session has lasted longer than the count, as it would have in real time.
	w.skew(15 * 60_000);
	const exception = (await w.s.admin.query("select id from owner_exception where act = $1", [acts[1]?.[1]])).rows[0].id;
	await items.nth(0).locator("summary").click();
	await page.getByRole("button", { name: `Done: ${acts[1]?.[1]}` }).click();
	await banner(/^Done\. \d owner minutes recorded\./);
	const minutes = (await w.s.admin.query("select payload ->> 'minutes' as m from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [exception])).rows[0].m;
	assert.equal(Number(minutes), Math.ceil(seconds / 60));
	await shot("07-batch-done", `Done recorded ${minutes} owner minutes for the item; the item glanced at keeps its own ${glance} seconds`);
	assert.equal(await clock(0), glance, "the next item keeps only its own count");

	// Each stop scope, then its resume.
	const scopes: [string, () => Promise<void>, string, string][] = [
		["business", () => page.getByRole("button", { name: `Stop ${w.names[1]}` }).click(), w.names[1] as string, "08-stop-business"],
		[
			"action_class",
			async () => {
				await page.locator(".stop-class select[name=business]").selectOption(w.businesses[0] as string);
				await page.locator(".stop-class select[name=kind]").selectOption("purchase");
				await page.getByRole("button", { name: "Stop this action class" }).click();
			},
			`purchase at ${w.names[0]}`,
			"09-stop-action-class",
		],
		["entity", () => page.getByRole("button", { name: "Stop the entity" }).click(), "the entity", "10-stop-entity"],
		["portfolio", () => page.getByRole("button", { name: "Stop the whole portfolio" }).click(), "the whole portfolio", "11-stop-portfolio"],
	];
	for (const [scope, act, label, name] of scopes) {
		await page.goto(`${w.base}/`);
		await act();
		await banner(/^Stopped\./);
		const hold = (await w.s.admin.query("select id from hold where class = 'stop' and scope = $1 and released_at is null", [scope])).rows[0]?.id;
		assert.ok(hold, `control placed the ${scope} stop`);
		assert.equal(await count("select count(*)::int as n from event where type = 'owner.stop' and payload ->> 'hold' = $1 and payload -> 'session' ->> 'oid' is not null", [hold]), 1);
		await page.getByText(`Stopped: ${label},`).waitFor();
		await shot(name, `${label} is stopped: owner.stop carries the owner's session, and a banner shows on every page`);
		await page.getByRole("button", { name: `Resume ${label}` }).first().click();
		await banner(/^Resumed\./);
		assert.equal(await count("select count(*)::int as n from event where type = 'owner.resume' and payload ->> 'hold' = $1", [hold]), 1);
	}
	await shot("12-resumed", "every stop resumed, and control recorded owner.resume for each");

	await page.goto(`${w.base}/policy`);
	const doc = JSON.parse(await page.inputValue("#document"));
	await page.locator("#document").fill(JSON.stringify({ ...doc, free_cash_shares_bps: { ...doc.free_cash_shares_bps, pilot: 4999 } }, null, 2));
	await page.getByRole("button", { name: "Preview" }).click();
	assert.match((await page.locator(".banner.refused").textContent()) ?? "", /free_cash_shares_bps must sum to 10000/);
	await shot("13-policy-refused", "a policy whose shares sum to 9,999 is refused before anything is signed");
	const next = { ...doc, reserve: { ...doc.reserve, floor_cents: 25_000 }, single_action_limits: { ...doc.single_action_limits, ceo: { share_of_free_cash_bps: 3000, max_cents: 40_000 } } };
	await page.locator("#document").fill(JSON.stringify(next, null, 2));
	await page.getByRole("button", { name: "Preview" }).click();
	await shot("14-policy-preview", "the proposal beside the current policy, each figure derive() over today's state, and the open reservations it would not approve");
	const before = await count("select max(version)::int as n from policy_version where entity = $1", [w.entity]);
	// With presence off, the authenticator waits for a touch that never comes, so the page holds its prompt. The owner
	// walks away and nothing is submitted. Then the owner previews again and confirms.
	await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: false });
	await page.getByRole("button", { name: "Sign with passkey" }).click();
	await page.getByText("Confirm with your passkey").waitFor();
	await shot("15-passkey-prompt", "Sign with passkey: the browser asks the authenticator to sign the SHA-256 of exactly this document");
	await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: true });
	await page.goto(`${w.base}/policy`);
	assert.equal(await count("select max(version)::int as n from policy_version where entity = $1", [w.entity]), before, "an unconfirmed prompt submits nothing");
	// The page asks for user verification as required: an authenticator that cannot verify the owner signs nothing.
	await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
	await page.locator("#document").fill(JSON.stringify(next, null, 2));
	await page.getByRole("button", { name: "Preview" }).click();
	await page.getByRole("button", { name: "Sign with passkey" }).click();
	await page.getByText(/The passkey did not sign: NotAllowedError/).waitFor();
	assert.deepEqual(await page.evaluate("window.asked"), ["required"], "the page asks the authenticator to verify the owner");
	await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
	await page.goto(`${w.base}/policy`);
	assert.equal(await count("select max(version)::int as n from policy_version where entity = $1", [w.entity]), before, "an unverified owner submits nothing");
	await page.locator("#document").fill(JSON.stringify(next, null, 2));
	await page.getByRole("button", { name: "Preview" }).click();
	await page.getByRole("button", { name: "Sign with passkey" }).click();
	await banner(/^Published\./);
	const after = await w.s.admin.query("select version, document, signature from policy_version where entity = $1 order by version desc limit 1", [w.entity]);
	assert.equal(after.rows[0].version, before + 1);
	assert.equal(after.rows[0].document.single_action_limits.ceo.max_cents, 40_000);
	assert.match(after.rows[0].signature, /^webauthn\./);
	await shot("16-policy-published", "the passkey signed it; control checked the assertion and published the new version");

	await page.goto(`${w.base}/standing`);
	await shot("17-standing", "the standing authorization editor");
	const signDecisions = async (version: number) => {
		await page.goto(`${w.base}/decisions`);
		await page.locator("#document").fill(JSON.stringify(Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }])), null, 2));
		await page.getByRole("button", { name: "Review and sign" }).click();
		await page.getByRole("button", { name: "Sign with passkey" }).click();
		await banner(new RegExp(`^Signed\\. The owner decision record is version ${version}\\.`));
	};
	await signDecisions(1);
	await shot("18-decisions", "the owner decision record, signed with the passkey like a policy");
	const today = new Date().toISOString().slice(0, 10) as never;
	assert.deepEqual(await w.a.startRefusals("production", today), []);

	// The owner loses the only passkey: the authenticator forgets it. The page shows its removal record, which the
	// operator signs with the owner key offline, and takes the signed removal back.
	await cdp.send("WebAuthn.clearCredentials", { authenticatorId });
	await page.goto(`${w.base}/passkey`);
	const removal = JSON.parse((await page.locator("pre[data-removal]").first().textContent()) ?? "");
	assert.equal(removal.credential_id, (await w.s.admin.query("select credential_id from owner_passkey where entity = $1", [w.entity])).rows[0].credential_id);
	await page.locator("#document").fill(w.operatorSigns(removal));
	await shot("21-passkey-lost", "the only passkey is lost: the page shows its removal record, and the operator's owner-key signature of it is pasted back");
	await page.getByRole("button", { name: "Remove with the owner key" }).click();
	await banner(/^Removed\./);
	assert.equal((await w.a.startRefusals("production", today)).length, OWNER_DECISION_IDS.length, "start refuses the record the lost passkey signed");
	await page.goto(`${w.base}/decisions`);
	await page.getByText(/Version 1 is not in force: its signature no longer verifies/).waitFor();
	await shot("22-decisions-not-in-force", "the decisions page says what start says: version 1's signer was removed, so it must be signed again");
	// A new passkey, enrolled the way the first was, then the record signed again with it.
	await page.goto(`${w.base}/passkey`);
	await page.getByRole("button", { name: "Create a passkey" }).click();
	await page.getByText("Passkey created.").waitFor();
	await page.locator("#document").fill(w.operatorSigns(JSON.parse((await page.locator("pre[data-passkey-record]").textContent()) ?? "")));
	await page.getByRole("button", { name: "Enroll" }).click();
	await banner(/^Enrolled\./);
	await signDecisions(2);
	assert.deepEqual(await w.a.startRefusals("production", today), [], "the record the new passkey signed is in force");
	await page.goto(`${w.base}/decisions`);
	await shot("23-passkey-recovered", "a new passkey, enrolled with the operator's owner-key signature, signed version 2, and production starts again");

	// A second passkey: the browser creates it, and the enrolled one signs its record, so it takes effect at once. The
	// record the first passkey signed stays in force, so production still starts.
	await page.goto(`${w.base}/passkey`);
	await page.getByRole("button", { name: "Add a passkey" }).click();
	await banner(/^Enrolled\./);
	assert.equal(((await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials as unknown[]).length, 2);
	assert.equal(await count("select count(*)::int as n from owner_passkey e where entity = $1 and act = 'enrolled' and not exists (select from owner_passkey r where r.entity = e.entity and r.credential_id = e.credential_id and r.act = 'removed')", [w.entity]), 2);
	assert.deepEqual(await w.a.startRefusals("production", today), [], "adding a passkey keeps the decision record in force");
	await shot("20-passkey-added", "a second passkey, signed by the first; each enrolled passkey has its own Remove");

	// A result the owner accepts: a mail.inbound run finished, and the owner accepts it on the Results page. Control
	// records a person's acceptance with the owner's session on task.judged. results.db.test.ts covers the contact
	// change that accepting can open.
	const mail = await w.tasks.open({ type: "mail.inbound", entity: w.entity, business: w.businesses[0] as string, owner: w.role.gm, creator: null, input: {}, deadline: new Date(Date.now() + 86_400_000).toISOString() });
	assert.ok(mail.ok);
	const run = newId("agent_run");
	await w.s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, mail.task, w.role.gm, w.entity]);
	const handled = JSON.stringify({ lead: "AAMkADM3NjQ1-change-of-address", requests: [], summary: "The customer asks to move receipts to a new address." });
	await w.s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'mail.handled', $3, $4)", [run, mail.task, handled, createHash("sha256").update(handled).digest("hex")]);
	await page.goto(`${w.base}/results`);
	await shot("24-result-waiting", "a mail.inbound result waits on the owner: its fields, the summary withheld by class, and what accepting runs");
	await page.locator(`li[data-task="${mail.task}"] button[value="accepted"]`).click();
	await banner(/^Accepted the mail\.inbound result/);
	assert.equal(await count("select count(*)::int as n from task_acceptance where task = $1 and via = 'person' and accepted", [mail.task]), 1);
	assert.equal(await count("select count(*)::int as n from event where type = 'task.judged' and correlation = $1 and payload->'session' ? 'oid'", [mail.task]), 1);
	await shot("25-result-accepted", "accepted: control recorded the owner's acceptance, with the owner's session, and the result left the page");

	// I24 (L99): the owner uploads one bank's daily CSV on the Statement page, and control imports it as the Controller.
	const csv = join(tmpdir(), `statement-${process.pid}.csv`);
	writeFileSync(csv, "Date,Description,Amount,Status\n2026-11-03,PAPER SUPPLY CO,-4.50,Posted\n2026-11-04,PENDING HOLD,-1.00,Pending\n2026-11-05,UNKNOWN CREDIT,2.00,Posted\n");
	const upload = async (p: Page) => {
		await p.locator('input[type="file"]').setInputFiles(csv);
		await p.getByRole("button", { name: "Upload statement" }).click();
		await p.locator(".statement-result").waitFor();
	};
	await page.goto(`${w.base}/statement`);
	await shot("26-statement", "the Statement page states the 256 KB limit and the 24-hour feed before the upload");
	// L135: the owner records a deposit before sending it.
	await page.getByLabel("Amount, dollars").fill("500");
	await page.getByLabel("Day you send it").fill(new Date().toISOString().slice(0, 10));
	await page.getByLabel("Sender's name, as your bank prints it").fill("Example Owner");
	await page.getByRole("button", { name: "Record deposit" }).click();
	await banner(/^Recorded: your \$500\.00 deposit\./);
	assert.equal(await count("select count(*)::int as n from event where type = 'financing.recorded' and entity = $1 and payload->'session' ? 'oid'", [w.entity]), 1);
	await shot("33-deposit-recorded", "the owner's deposit, recorded with their session and waiting for its bank line");
	await upload(page);
	assert.equal(await count("select count(*)::int as n from event where type = 'statement.imported' and entity = $1 and payload->'session' ? 'oid'", [w.entity]), 1);
	await shot("27-statement-imported", "imported as the Controller: each line's outcome, and each row not imported with its reason");

	// L132: the owner signs what each role may decide, every waiting role in one passkey signature.
	await page.goto(`${w.base}/permissions`);
	await shot("29-permissions", "what each role may decide: the harness signed spending for three roles, and the rest waits");
	await page.getByRole("button", { name: /^Review and sign all/ }).click();
	await shot("30-permissions-sign", "the document in one sentence per role, above the exact text the passkey signs");
	await page.getByRole("button", { name: "Sign with passkey" }).click();
	await banner(/^Signed\. The table below shows what each role may decide now\./);
	assert.equal(await count("select count(*)::int as n from delegation where signature like 'webauthn.%' and not revoked", []), await count("select count(*)::int as n from event where type = 'delegation.signed' and payload->'session' ? 'oid'", []));
	await shot("31-permissions-signed", "every role signed for, with one passkey signature");

	const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })).newPage();
	await phone.goto(`${w.base}/signin`);
	await phone.waitForURL(/\/$/);
	await phone.screenshot({ path: join(shots, "19-cash-phone.png"), fullPage: true });
	steps.push("19-cash-phone: the cash view and every stop at phone width");
	await phone.goto(`${w.base}/statement`);
	await upload(phone);
	await phone.screenshot({ path: join(shots, "28-statement-phone.png"), fullPage: true });
	await phone.goto(`${w.base}/permissions`);
	await phone.screenshot({ path: join(shots, "32-permissions-phone.png"), fullPage: true });
	steps.push("32-permissions-phone: each role as a card at phone width");
	steps.push("28-statement-phone: the same file uploaded again at phone width, each line already imported and nothing recorded");

	assert.deepEqual(errors, [], "no script errors in the pages");
	console.log(JSON.stringify({ chromium: browser.version(), screenshots: shots, steps }, null, 2));
} finally {
	await browser.close();
	await w.close();
}
